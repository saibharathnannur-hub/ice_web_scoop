// Brand names from news feeds (India and Asia): Google News RSS headlines about launches, new parlours, funding and
// expansion -> Gemini lists the ice cream brands they name (same prompt as scripts/discover-brands.js) -> deduplicated
// against stored brands and aliases -> review/news_brands.csv. Review only: nothing is stored.
//
//   node scripts/news-brands.js [--only=india|asia] [--days=90] [--dry-run]
//
// Feeds are free; Gemini requests go through src/quota.js (GEMINI_DAILY_CAP). Each feed's items and the brands found in
// them are cached for 7 days (fetch_cache "news-brands"), so re-running only pays for new feeds.
import "../src/env.js";
import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { usage, QuotaError } from "../src/quota.js";
import { normalizeEntityName } from "../src/db/normalize.js";
import { googleNewsUrl } from "../src/news/sources.js";
import { fetchSource } from "../src/news/feeds.js";
import { extractBrands, mergeCandidates, ASIA } from "./discover-brands.js";

const CACHE_DAYS = 7;
const FEEDS_PER_GEMINI = 4;
const ITEMS_PER_FEED = 25;
const ICE = '("ice cream" OR gelato OR kulfi OR "frozen dessert")';

/** Every news query: [{ query, country, city, edition }]. */
export function newsQueries({ only = null } = {}) {
  const q = [];
  if (only !== "asia") {
    for (const t of [
      "launches new ice cream brand",
      "(opens OR launches) ice cream parlour",
      "ice cream brand (funding OR raises OR investment)",
      "ice cream brand (expands OR expansion OR new outlet)",
      "kulfi brand",
      "gelato brand India",
      "D2C ice cream brand",
      "homegrown ice cream brand",
    ]) q.push({ query: `${t} ${t.includes("India") ? "" : "India"}`.trim(), country: "India", city: null, edition: "IN" });
  }
  if (only !== "india") {
    for (const country of ASIA) {
      q.push({ query: `${ICE} brand ${country} (launch OR opens OR new)`, country, city: null, edition: "US" });
    }
  }
  return q;
}

const csvCell = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
  const days = Number(args.days ?? 90);
  const queries = newsQueries({ only: args.only || null });
  if (args["dry-run"]) {
    console.log(`${queries.length} feeds:`);
    for (const q of queries) console.log(`  ${q.query}`);
    return;
  }
  if (!process.env.GEMINI_API_KEY) {
    console.log("GEMINI_API_KEY is needed to read brand names from headlines: nothing done.");
    return;
  }
  const handle = await openDb();
  await migrateDb(handle);
  const { db } = handle;
  try {
    // 1. Feeds (cached per query).
    const withItems = [];
    for (const q of queries) {
      const [hit] = rowsOf(await db.execute(sql`SELECT payload FROM fetch_cache WHERE source = 'news-brands' AND key = ${q.query}
        AND fetched_at > now() - make_interval(days => ${CACHE_DAYS})`));
      if (hit) {
        withItems.push({ ...q, results: hit.payload.results, brands: hit.payload.brands ?? null });
        continue;
      }
      const { items, status } = await fetchSource({ name: q.query, url: googleNewsUrl(q.query, q.edition, days), via: "google_news", edition: q.edition });
      if (status !== "ok") {
        console.log(`  "${q.query}": ${status}`);
        continue;
      }
      const results = items.slice(0, ITEMS_PER_FEED).map((a) => ({ url: a.url || a.link, title: a.title, snippet: String(a.summary || "").slice(0, 200) }));
      await db.execute(sql`INSERT INTO fetch_cache (source, key, payload, fetched_at) VALUES ('news-brands', ${q.query}, ${JSON.stringify({ results })}::jsonb, now())
        ON CONFLICT (source, key) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now()`);
      withItems.push({ ...q, results, brands: null });
      await new Promise((r) => setTimeout(r, 1500)); // polite to the feed host
    }
    console.log(`${withItems.length}/${queries.length} feeds read, ${withItems.reduce((n, q) => n + q.results.length, 0)} headlines.`);

    // 2. Brand names (Gemini; cached with the feed).
    const todo = withItems.filter((q) => !q.brands && q.results.length);
    for (let i = 0; i < todo.length; i += FEEDS_PER_GEMINI) {
      const batch = todo.slice(i, i + FEEDS_PER_GEMINI);
      try {
        const found = await extractBrands(batch);
        for (const [idx, q] of batch.entries()) {
          q.brands = found.filter((f) => f.queryIndex === idx).map(({ queryIndex, ...rest }) => rest);
          await db.execute(sql`UPDATE fetch_cache SET payload = jsonb_set(payload, '{brands}', ${JSON.stringify(q.brands)}::jsonb) WHERE source = 'news-brands' AND key = ${q.query}`);
        }
      } catch (err) {
        if (err instanceof QuotaError) {
          console.log(`Gemini budget reached (${err.message}); the rest run next time.`);
          break;
        }
        console.log(`  brand extraction failed: ${String(err.message).slice(0, 120)}`);
      }
    }

    // 3. Merge and mark brands already stored.
    const candidates = mergeCandidates(withItems.flatMap((q) => q.brands || []));
    let fresh = 0;
    for (const c of candidates) {
      const key = normalizeEntityName(c.brand);
      const [known] = rowsOf(await db.execute(sql`SELECT id, name FROM brands WHERE normalized_name = ${key}
        UNION SELECT b.id, b.name FROM aliases a JOIN brands b ON b.id = a.entity_id WHERE a.entity_type = 'brand' AND a.alias = ${key} LIMIT 1`));
      c.known = known ? `#${known.id} ${known.name}` : "";
      if (!known) fresh++;
    }
    const rows = [["brand", "country", "cities", "segment", "website_suggested", "already_stored", "mentions", "evidence"]]
      .concat(candidates.map((c) => [c.brand, c.country, c.cities.join("|"), c.segment, c.website || "", c.known, c.mentions, c.evidence]));
    writeFileSync("review/news_brands.csv", rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
    console.log(`${candidates.length} brands named in the news, ${fresh} not stored yet -> review/news_brands.csv`);
    console.log(`gemini calls by day: ${(await usage("gemini", { days: 7 })).map((d) => `${d.period} ${d.calls}`).join(", ") || "none"}`);
  } finally {
    await handle.close();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/news-brands.js")) await main();
