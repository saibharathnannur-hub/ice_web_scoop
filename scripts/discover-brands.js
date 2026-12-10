// Brand discovery for India and Asia: search queries (Tavily) -> brand names, city and segment (Gemini reads the
// result titles and snippets) -> deduplicated against the database -> website checked (scripts/verify-sites.js) ->
// review/discovered_brands[_india|_asia].csv, and with --apply stored as brands (source "discovery", licence proprietary: shown
// on the site, never in the open export).
//
//   node scripts/discover-brands.js [--only=india|asia] [--max-queries=40] [--apply] [--dry-run]
//
// Spend: Tavily searches and Gemini requests go through src/quota.js (TAVILY_DAILY_CAP 60, TAVILY_MONTHLY_CAP 900,
// GEMINI_DAILY_CAP 200). Each query's results are cached for 30 days (fetch_cache "discovery"), so re-running the
// script only pays for queries it hasn't run yet; it resumes where the budget stopped it. --dry-run lists queries.
import "../src/env.js";
import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { generateWithFallback } from "../src/gemini.js";
import { spend, usage, QuotaError } from "../src/quota.js";
import { normalizeEntityName } from "../src/db/normalize.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { verifyCandidate } from "./verify-sites.js";

export const INDIA_CITIES = ["Mumbai", "Delhi NCR", "Bengaluru", "Hyderabad", "Chennai", "Pune", "Kolkata", "Ahmedabad", "Kochi", "Chandigarh", "Jaipur", "Lucknow"];
export const ASIA = ["Japan", "South Korea", "China", "Singapore", "Thailand", "Indonesia", "Malaysia", "Philippines", "Vietnam", "United Arab Emirates", "Saudi Arabia"];
const SEGMENTS = ["mass", "premium", "artisanal", "kulfi", "d2c"];
const CACHE_DAYS = 30;
const QUERIES_PER_GEMINI = 5;

/** Every discovery query: [{ query, country, city }]. India first (per city and category), then Asia. */
export function discoveryQueries({ only = null } = {}) {
  const q = [];
  if (only !== "asia") {
    for (const city of INDIA_CITIES) {
      for (const t of ["ice cream brands in", "artisanal gelato", "kulfi brand", "ice cream parlour chain"]) {
        q.push({ query: `${t} ${city}`, country: "India", city });
      }
    }
    q.push({ query: "D2C ice cream brand India", country: "India", city: null });
    q.push({ query: "new homegrown ice cream brands India 2026", country: "India", city: null });
  }
  if (only !== "india") {
    for (const country of ASIA) {
      q.push({ query: `popular local ice cream brands in ${country}`, country, city: null });
      q.push({ query: `homegrown artisanal gelato ice cream brand ${country}`, country, city: null });
    }
  }
  return q;
}

async function tavily(query) {
  await spend("tavily");
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.TAVILY_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, search_depth: "basic", max_results: 10 }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = await res.json();
  return (data.results || []).map((r) => ({ url: r.url, title: r.title, snippet: String(r.content || "").slice(0, 300) }));
}

/** Gemini reads several queries' results at once: [{ brand, city, country, segment, website, evidence }]. */
export async function extractBrands(batch) {
  const blocks = batch
    .map((b, i) => `### QUERY ${i + 1}: "${b.query}" (country: ${b.country}${b.city ? `, city: ${b.city}` : ""})\n` +
      b.results.map((r, j) => `${j + 1}. ${r.title} | ${r.url} | ${r.snippet}`).join("\n"))
    .join("\n\n");
  const prompt = `You read web search results about ice cream in India and Asia and list the ice cream, gelato, kulfi and
frozen dessert BRANDS they name: companies or parlour chains that sell under their own name.

${blocks}

Reply with ONLY JSON: {"brands": [{"brand": string, "query": number, "city": string|null, "country": string,
"segment": "mass"|"premium"|"artisanal"|"kulfi"|"d2c"|null, "website": string|null, "evidence": string}]}
- brand: the brand's own name as it trades ("Naturals", "Huber & Holly"), not a list title, a dish, a flavour, a mall,
  a delivery app, a supermarket or a generic cafe or restaurant that only serves ice cream among other food.
- city: where the result places it (one of the query's cities when it fits); null if unclear.
- segment: mass = national/regional packaged brand; premium = premium packaged or parlour chain; artisanal = small-batch
  gelato or creamery; kulfi = kulfi specialist; d2c = online-first / quick-commerce brand. null if unclear.
- website: ONLY a URL from the results that is clearly the brand's OWN site (not a listing, article or social page), else null.
- evidence: the result URL that names the brand.
- Never invent a brand that is not named in the results. List each brand once per query.`;
  const { response } = await generateWithFallback({ contents: prompt, config: { responseMimeType: "application/json", temperature: 0 } });
  const data = JSON.parse(response.text);
  return (data.brands || [])
    .filter((b) => b && typeof b.brand === "string" && b.brand.trim().length >= 2 && Number.isInteger(b.query) && batch[b.query - 1])
    .map((b) => {
      const q = batch[b.query - 1];
      return {
        queryIndex: b.query - 1,
        brand: b.brand.trim(),
        country: q.country,
        city: b.city || q.city || null,
        segment: SEGMENTS.includes(b.segment) ? b.segment : null,
        website: typeof b.website === "string" && /^https?:\/\//.test(b.website) ? b.website : null,
        evidence: typeof b.evidence === "string" && /^https?:\/\//.test(b.evidence) ? b.evidence : q.results[0]?.url || null,
      };
    });
}

/** Folds per-query sightings into one candidate per brand (cities merged, first segment / website kept). */
export function mergeCandidates(found) {
  const byKey = new Map();
  for (const f of found) {
    const key = `${normalizeEntityName(f.brand)}|${f.country}`;
    if (!normalizeEntityName(f.brand)) continue;
    const c = byKey.get(key) || { brand: f.brand, country: f.country, cities: new Set(), segment: null, website: null, evidence: f.evidence, mentions: 0 };
    if (f.city) c.cities.add(f.city);
    c.segment ??= f.segment;
    c.website ??= f.website;
    c.mentions++;
    byKey.set(key, c);
  }
  return [...byKey.values()].map((c) => ({ ...c, cities: [...c.cities].sort() })).sort((a, b) => b.mentions - a.mentions || a.brand.localeCompare(b.brand));
}

/** Folds name variants of one brand ("Snowberry" / "Snowberry Artisanal Desserts", "Casa De Gelato" / "Casa Di
 *  Gelatos" is left alone) into the shortest name: same country, and the longer key starts with the shorter one. */
// Words that name nothing on their own: "Famous Ice Cream" and "Famous Bombay Kulfi" are different shops.
const GENERIC_BASE = new Set(["famous", "royal", "new", "cool", "chill", "kings", "king", "softy", "soft", "frozen", "sweet", "fresh", "daily", "creamy", "scoop", "scoops", "indian", "bombay", "delhi", "shree", "shri", "sri"]);
export function collapseVariants(candidates) {
  const sorted = [...candidates].sort((a, b) => normalizeEntityName(a.brand).length - normalizeEntityName(b.brand).length);
  const kept = [];
  for (const c of sorted) {
    const key = normalizeEntityName(c.brand);
    const base = kept.find((k) => k.country === c.country && normalizeEntityName(k.brand).length >= 4 &&
      !GENERIC_BASE.has(normalizeEntityName(k.brand)) && key.startsWith(normalizeEntityName(k.brand)));
    if (!base) {
      kept.push({ ...c, cities: [...c.cities], variants: [] });
      continue;
    }
    base.mentions += c.mentions;
    base.cities = [...new Set([...base.cities, ...c.cities])].sort();
    base.segment ??= c.segment;
    base.website ??= c.website;
    base.variants.push(c.brand);
  }
  return kept.sort((a, b) => b.mentions - a.mentions || a.brand.localeCompare(b.brand));
}

const csvCell = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
  const queries = discoveryQueries({ only: args.only || null });
  const maxQueries = Number(args["max-queries"] ?? 40);
  if (args["dry-run"]) {
    console.log(`${queries.length} queries:`);
    for (const q of queries) console.log(`  ${q.query}`);
    return;
  }
  if (!process.env.TAVILY_API_KEY || !process.env.GEMINI_API_KEY) {
    console.log("TAVILY_API_KEY and GEMINI_API_KEY are both needed: nothing searched (see NEEDS SAI in PROGRESS.md).");
    return;
  }
  const handle = await openDb();
  await migrateDb(handle);
  const { db } = handle;
  try {
    // 1. Search (cached per query).
    const withResults = [];
    let searched = 0;
    for (const q of queries) {
      const [hit] = rowsOf(await db.execute(sql`SELECT payload FROM fetch_cache WHERE source = 'discovery' AND key = ${q.query}
        AND fetched_at > now() - make_interval(days => ${CACHE_DAYS})`));
      if (hit) {
        withResults.push({ ...q, results: hit.payload.results, brands: hit.payload.brands ?? null });
        continue;
      }
      if (searched >= maxQueries) continue;
      try {
        const results = await tavily(q.query);
        searched++;
        await db.execute(sql`INSERT INTO fetch_cache (source, key, payload, fetched_at) VALUES ('discovery', ${q.query}, ${JSON.stringify({ results })}::jsonb, now())
          ON CONFLICT (source, key) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now()`);
        withResults.push({ ...q, results, brands: null });
      } catch (err) {
        if (err instanceof QuotaError) {
          console.log(`Search budget reached (${err.message}); the rest run next time.`);
          break;
        }
        console.log(`  "${q.query}": ${err.message}`);
      }
    }
    console.log(`${searched} new searches; ${withResults.length}/${queries.length} queries have results.`);

    // 2. Brand names (Gemini, a few queries per request; the answer is cached with the query).
    const todo = withResults.filter((q) => !q.brands && q.results.length);
    for (let i = 0; i < todo.length; i += QUERIES_PER_GEMINI) {
      const batch = todo.slice(i, i + QUERIES_PER_GEMINI);
      try {
        const found = await extractBrands(batch);
        for (const [idx, q] of batch.entries()) {
          q.brands = found.filter((f) => f.queryIndex === idx).map(({ queryIndex, ...rest }) => rest);
          await db.execute(sql`UPDATE fetch_cache SET payload = jsonb_set(payload, '{brands}', ${JSON.stringify(q.brands)}::jsonb) WHERE source = 'discovery' AND key = ${q.query}`);
        }
      } catch (err) {
        if (err instanceof QuotaError) {
          console.log(`Gemini budget reached (${err.message}).`);
          break;
        }
        console.log(`  brand extraction failed: ${String(err.message).slice(0, 120)}`);
      }
    }

    // 3. Merge, drop brands already stored, check websites.
    const candidates = collapseVariants(mergeCandidates(withResults.flatMap((q) => q.brands || [])));
    const fresh = [];
    for (const c of candidates) {
      const key = normalizeEntityName(c.brand);
      // Stored already: same key or alias, or a stored name of the same country that this one extends ("Dodla Dairy").
      const [known] = rowsOf(await db.execute(sql`SELECT id, name FROM brands WHERE normalized_name = ${key}
        UNION SELECT b.id, b.name FROM aliases a JOIN brands b ON b.id = a.entity_id WHERE a.entity_type = 'brand' AND a.alias = ${key}
        UNION (SELECT id, name FROM brands WHERE country = ${c.country} AND length(normalized_name) >= 5
          AND (${key} LIKE normalized_name || '%' OR normalized_name LIKE ${key} || '%') ORDER BY length(normalized_name) LIMIT 1)
        LIMIT 1`));
      c.known = known ? `#${known.id} ${known.name}` : "";
      if (!known) fresh.push(c);
    }
    for (const c of fresh) {
      const v = await verifyCandidate({ brand: c.brand, sites: c.website ? [c.website] : [] });
      c.verifiedWebsite = v.verified ? v.website : "";
    }
    // Only brands with a checked website AND seen in at least --min-mentions results are stored (data trust rule); the rest stay for review.
    const minMentions = Number(args["min-mentions"] ?? 2);
    for (const c of fresh) c.store = !!c.verifiedWebsite && c.mentions >= minMentions;
    const rows = [["brand", "country", "cities", "segment", "website_checked", "website_suggested", "already_stored", "mentions", "would_store", "variants", "evidence"]]
      .concat(candidates.map((c) => [c.brand, c.country, c.cities.join("|"), c.segment, c.verifiedWebsite || "", c.website || "", c.known, c.mentions,
        c.known ? "" : c.store ? "yes" : "no", (c.variants || []).join("|"), c.evidence]));
    const csvPath = `review/discovered_brands${args.only ? `_${args.only}` : ""}.csv`;
    writeFileSync(csvPath, rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
    const toStore = fresh.filter((c) => c.store);
    console.log(`${candidates.length} brands found, ${fresh.length} not stored yet, ${toStore.length} pass the store rule (checked site and ${minMentions}+ mentions) -> ${csvPath}`);
    for (const c of toStore) console.log(`  + ${c.brand} (${c.country}${c.cities.length ? `, ${c.cities.join("/")}` : ""}; ${c.segment || "?"}; ${c.mentions} mentions${c.verifiedWebsite ? `; ${c.verifiedWebsite}` : ""})`);

    // 4. Store (only with --apply).
    if (args.apply) {
      const store = new Store(db);
      for (const c of toStore) {
        await ingest(store, {
          sourceName: "discovery",
          url: c.evidence,
          raw: { brand: c.brand, cities: c.cities, segment: c.segment, website: c.verifiedWebsite || null, mentions: c.mentions },
          brand: { name: c.brand, country: c.country, website: c.verifiedWebsite || null, segment: c.segment, cities: c.cities },
        });
      }
      console.log(`stored ${toStore.length} new brands (source "discovery").`);
    }
    for (const s of ["tavily", "gemini"]) {
      console.log(`${s} calls by day: ${(await usage(s, { days: 7 })).map((d) => `${d.period} ${d.calls}`).join(", ") || "none"}`);
    }
  } finally {
    await handle.close();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/discover-brands.js")) await main();
