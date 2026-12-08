// Where a company is from, read only from Wikidata or from the company's own website (schema.org address).
// Used to refill countries that were guesses (see refillGuessedCountries in src/db/maintenance.js).
import * as cheerio from "cheerio";
import { politeFetch } from "./http.js";
import { ENDPOINT } from "./adapters/wikidata.js";
import { normalizeCountry } from "../db/normalize.js";

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

/** "US", "United States", { name: "France" } -> a country name, or null. */
export function countryName(value) {
  const v = typeof value === "object" && value ? value.name ?? value["@id"] ?? null : value;
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^[A-Za-z]{2}$/.test(s)) {
    try {
      const name = regionNames.of(s.toUpperCase());
      return name && name !== s.toUpperCase() ? normalizeCountry(name) : null;
    } catch {
      return null;
    }
  }
  return normalizeCountry(s);
}

const ORG_TYPES = /^(Organization|Corporation|LocalBusiness|FoodEstablishment|IceCreamShop|Store|OnlineStore|Brand)$/;

/** The country in a page's schema.org Organization address, when the page names exactly one. */
export function countryFromJsonLd(html) {
  const $ = cheerio.load(html);
  const countries = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    const types = [].concat(node["@type"] || []);
    if (types.some((t) => ORG_TYPES.test(t))) {
      for (const address of [].concat(node.address || [])) {
        const c = countryName(address?.addressCountry);
        if (c) countries.add(c);
      }
    }
    if (node["@graph"]) visit(node["@graph"]);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      visit(JSON.parse($(el).contents().text()));
    } catch {
      /* a broken block names nothing */
    }
  });
  return countries.size === 1 ? [...countries][0] : null;
}

const PREFIXES = `PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>`;

async function sparql(query) {
  const url = `${ENDPOINT}?query=${encodeURIComponent(query)}`;
  const data = await politeFetch(url, { as: "json", accept: "application/sparql-results+json" });
  return data?.results?.bindings ?? [];
}

/**
 * One country for a Wikidata item: its country (P17) when it has exactly one, else its headquarters' country
 * (P159 -> P17), else its country of origin (P495). Null when none of these is a single country.
 */
export function pickWikidataCountry(bindings) {
  const by = { p17: new Set(), hq: new Set(), origin: new Set() };
  for (const b of bindings) by[b.how?.value]?.add(b.countryLabel?.value);
  for (const how of ["p17", "hq", "origin"]) if (by[how].size === 1) return normalizeCountry([...by[how]][0]);
  return null;
}

export async function wikidataCountry(qid) {
  const rows = await sparql(`${PREFIXES}
SELECT ?how ?countryLabel WHERE {
  { wd:${qid} wdt:P17 ?c . BIND("p17" AS ?how) } UNION { wd:${qid} wdt:P159/wdt:P17 ?c . BIND("hq" AS ?how) }
  UNION { wd:${qid} wdt:P495 ?c . BIND("origin" AS ?how) }
  ?c rdfs:label ?countryLabel . FILTER(LANG(?countryLabel) = "en")
}`);
  return pickWikidataCountry(rows);
}

const LEGAL_TAIL = /[,\s]+(inc|llc|ltd|limited|corp|corporation|co|company|plc|gmbh|s\.?a|b\.?v)\.?$/i;
const plainName = (name) => name.replace(LEGAL_TAIL, "").replace(/^the\s+/i, "").trim(); // "The Kroger Co." -> "Kroger"

/** The one business on Wikidata labelled exactly like the company (with or without its legal form), if exactly one. */
export async function wikidataBusinessByName(name) {
  const labels = [...new Set([name, name.replace(LEGAL_TAIL, "").trim(), plainName(name)])].filter(Boolean);
  const values = labels.map((l) => JSON.stringify(l) + "@en").join(" ");
  const rows = await sparql(`${PREFIXES}
SELECT DISTINCT ?item WHERE {
  VALUES ?label { ${values} }
  ?item rdfs:label ?label ; wdt:P31/wdt:P279* wd:Q4830453 .
} LIMIT 5`);
  const ids = [...new Set(rows.map((r) => String(r.item?.value).split("/").pop()))];
  return ids.length === 1 ? ids[0] : null;
}

/**
 * The lookup refillGuessedCountries needs: Wikidata (by the stored id, else by exact name), then the company's
 * own site. A match found by name alone can be a namesake (an "Oberweis" pâtisserie in Luxembourg for the
 * Illinois dairy), so it counts only when the company's products are sold in the country it gives.
 */
export async function lookupCompanyCountry(company) {
  const byName = !company.wikidata_id;
  const qid = company.wikidata_id || (await wikidataBusinessByName(company.name));
  if (qid) {
    const country = await wikidataCountry(qid);
    const plausible = !byName || (company.sold_in || []).includes(country);
    if (country && plausible) return { country, wikidataId: qid, url: `https://www.wikidata.org/wiki/${qid}`, sourceName: "wikidata" };
  }
  if (company.website) {
    const url = new URL(company.website).origin + "/";
    const country = countryFromJsonLd(await politeFetch(url));
    if (country) return { country, url, sourceName: "company-site" };
  }
  return null;
}
