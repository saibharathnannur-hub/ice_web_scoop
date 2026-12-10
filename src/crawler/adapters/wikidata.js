// Wikidata (CC0): ice cream brands, parlour chains and companies that make ice cream or frozen desserts, with
// country, website, owner / parent company, founding year and a description.
//
// query.wikidata.org's robots.txt disallows /sparql, so the query runs on QLever (qlever.dev, University of
// Freiburg), a public SPARQL engine over the same Wikidata data that publishes no robots.txt restrictions.
import { politeFetch } from "../http.js";
import { normalizeCountry } from "../../db/normalize.js";

export const ENDPOINT = "https://qlever.dev/api/wikidata";

// Q124804323 ice cream brand · Q76220181 ice cream parlor chain · Q13233 ice cream · Q866153 frozen dessert
// Q4833769 dairy cooperative · Q637776 dairy (business) · Q13554450 dairy industry · Q185217 dairy product
// P1056 product produced · P452 industry · P17 country · P856 website · P127 owned by · P749 parent org · P571 inception
// Counted on 2026-12-08: 36 ice cream brands, 166 ice cream makers, 191 frozen dessert makers, ~800 dairies.
export const QUERY = `
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX schema: <http://schema.org/>
SELECT ?item ?label ?kind ?countryLabel ?website ?owner ?ownerLabel ?inception ?desc WHERE {
  { ?item wdt:P31/wdt:P279* wd:Q124804323 . BIND("brand" AS ?kind) }
  UNION { ?item wdt:P31/wdt:P279* wd:Q76220181 . BIND("chain" AS ?kind) }
  UNION { ?item wdt:P1056/wdt:P279* wd:Q13233 . BIND("company" AS ?kind) }
  UNION { ?item wdt:P1056/wdt:P279* wd:Q866153 . BIND("company" AS ?kind) }
  UNION { ?item wdt:P31/wdt:P279* wd:Q4833769 . BIND("dairy" AS ?kind) }
  UNION { ?item wdt:P31 wd:Q637776 . ?item wdt:P31/wdt:P279* wd:Q4830453 . BIND("dairy" AS ?kind) }
  UNION { ?item wdt:P452 wd:Q13554450 . ?item wdt:P31/wdt:P279* wd:Q43229 . BIND("dairy" AS ?kind) }
  UNION { ?item wdt:P1056/wdt:P279* wd:Q185217 . ?item wdt:P31/wdt:P279* wd:Q43229 . BIND("dairy" AS ?kind) }
  ?item rdfs:label ?label . FILTER(LANG(?label) = "en")
  OPTIONAL { ?item wdt:P17 ?country . ?country rdfs:label ?countryLabel . FILTER(LANG(?countryLabel) = "en") }
  OPTIONAL { ?item wdt:P856 ?website }
  OPTIONAL {
    ?item wdt:P127|wdt:P749 ?owner . ?owner rdfs:label ?ownerLabel . FILTER(LANG(?ownerLabel) = "en")
    FILTER NOT EXISTS { ?owner wdt:P31 wd:Q5 }
  }
  OPTIONAL { ?item wdt:P571 ?inception }
  OPTIONAL { ?item schema:description ?desc . FILTER(LANG(?desc) = "en") }
}`;

const qid = (uri) => (uri ? String(uri).split("/").pop() : null);

/** SPARQL rows (several per item when it has several owners/websites) -> one crawl record per item. */
export function recordsFromBindings(bindings) {
  const items = new Map();
  for (const b of bindings) {
    const v = (k) => b[k]?.value ?? null;
    const id = qid(v("item"));
    if (!id || !v("label") || /\brecipe\b/i.test(v("desc") || "")) continue;
    const it = items.get(id) || { id, label: v("label"), kinds: new Set(), countries: new Set(), websites: new Set(), owners: new Map() };
    it.kinds.add(v("kind"));
    if (v("countryLabel")) it.countries.add(v("countryLabel"));
    if (v("website")) it.websites.add(v("website"));
    if (v("owner") && v("ownerLabel")) it.owners.set(qid(v("owner")), v("ownerLabel"));
    const year = Number(String(v("inception") || "").slice(0, 4));
    if (year > 1000 && (!it.year || year < it.year)) it.year = year;
    it.desc = it.desc || v("desc");
    items.set(id, it);
  }

  return [...items.values()].map((it) => {
    const country = it.countries.size === 1 ? normalizeCountry([...it.countries][0]) : null;
    const website = [...it.websites].sort((a, b) => a.length - b.length)[0] || null;
    const [ownerId, ownerName] = [...it.owners.entries()][0] || [];
    const owner = ownerId && ownerId !== it.id ? { name: ownerName, wikidataId: ownerId } : null;
    const url = `https://www.wikidata.org/wiki/${it.id}`;
    const raw = { id: it.id, label: it.label, kinds: [...it.kinds], countries: [...it.countries], websites: [...it.websites], owners: Object.fromEntries(it.owners), inception: it.year || null, description: it.desc };
    const isCompany = it.kinds.has("company") || it.kinds.has("chain") || it.kinds.has("dairy");
    // A dairy that isn't known to make ice cream is kept as a company only: it gets a brand when a product source
    // (Open Food Facts, USDA) sells an ice cream under its name, not before.
    const brandless = it.kinds.size === 1 && it.kinds.has("dairy");
    // Wikidata files some historic dairy buildings as dairies ("dairy in Attu Manor", "cheese dairy building").
    if (brandless && (/^\p{Ll}/u.test(it.label) || /\b(?:building|house|manor|mansion|castle|farmhouse|street|road)\b|^dairy in\b/i.test(it.label))) return null;
    // A maker or parlour chain is a company that sells under its own name; a plain brand belongs to its owner.
    return {
      sourceName: "wikidata",
      url,
      raw,
      owner,
      company: isCompany
        ? { name: it.label, wikidataId: it.id, country, website, foundedYear: it.year || null, description: it.desc }
        : null,
      brand: brandless ? null : { name: it.label, wikidataId: isCompany ? null : it.id, country, website },
    };
  }).filter(Boolean);
}

export default {
  name: "wikidata",
  description: "Wikidata via QLever: ice cream brands, parlour chains, frozen dessert makers and dairies, with owners, countries, websites",
  async run(ctx) {
    const data = await politeFetch(`${ENDPOINT}?query=${encodeURIComponent(QUERY)}`, {
      as: "json",
      accept: "application/sparql-results+json",
    });
    const records = recordsFromBindings(data?.results?.bindings || []);
    ctx.log(`${records.length} items from Wikidata.`);
    // One query returns everything, so the checkpoint is just "where in this list the last run stopped".
    const start = ctx.checkpoint?.index ?? 0;
    for (let i = start; i < records.length; i++) {
      if (!(await ctx.emit(records[i]))) {
        await ctx.saveCheckpoint({ index: i + 1 });
        return true;
      }
    }
    await ctx.saveCheckpoint({ index: 0 });
    return false;
  },
};
