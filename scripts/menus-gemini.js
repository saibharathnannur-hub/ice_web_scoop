// Flavour menus for Indian and Asian brands that the structured crawl (brandsites-asia) left with few flavours:
// reads the brand's own site politely (robots.txt, no login pages), then
//   1. tries non-LLM extraction first (src/menuExtract.js: Shopify catalogue, JSON-LD products, menu tables and price
//      lines, product-page headings); a site that gives --enough (3) flavours this way never reaches Gemini;
//   2. sends only the rest to Gemini, cheapest model first (EXTRACT_MODELS in src/gemini.js: flash-lite), merged
//      with whatever step 1 found.
// Results are stored like a live scan (source "live-scan", licence proprietary: shown on the site, never in the open
// export). When Gemini is busy or its daily cap is reached, the run carries on with non-LLM reads only.
//
//   node scripts/menus-gemini.js [--max=25] [--min-flavours=3] [--enough=3] [--countries=India,Japan] [--no-llm] [--dry-run]
//
// Spend: every Gemini request goes through src/quota.js (GEMINI_DAILY_CAP, default 200/day); the run stops at the
// cap or at --max brands, whichever comes first, and prints the day's usage. A brand read in the last 30 days is
// skipped (fetch_cache "menus-gemini"), so re-running never pays twice for the same site.
import "../src/env.js";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { crawlSiteForFlavors } from "../src/fetchSite.js";
import { extractFlavorsWithGemini, EXTRACT_MODELS } from "../src/gemini.js";
import { extractMenuWithoutLLM, mergeProducts, COUNTRY_CURRENCY } from "../src/menuExtract.js";
import { saveScan } from "../src/db/live.js";
import { QuotaError, usage, capsFor } from "../src/quota.js";
import { ASIA_COUNTRIES } from "../src/crawler/adapters/brandsites.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const max = Number(args.max ?? 25);
const minFlavours = Number(args["min-flavours"] ?? 3);
const countries = args.countries ? String(args.countries).split(",").map((s) => s.trim()) : ASIA_COUNTRIES;
const dryRun = Boolean(args["dry-run"]);
const enough = Number(args.enough ?? 3);
let geminiOff = Boolean(args["no-llm"]) || !process.env.GEMINI_API_KEY;
const RECENT_DAYS = 30;
const PAGES_PER_SITE = 8;

const handle = await openDb();
await migrateDb(handle);
const { db } = handle;
try {
  const brands = rowsOf(
    await db.execute(sql`
      SELECT b.id, b.name, b.website, b.country, count(DISTINCT p.flavour_id)::int AS flavours
      FROM brands b LEFT JOIN products p ON p.brand_id = b.id
      WHERE b.website IS NOT NULL AND b.country IN ${countries}
        AND NOT EXISTS (SELECT 1 FROM fetch_cache c WHERE c.source = 'menus-gemini' AND c.key = b.id::text
                        AND c.fetched_at > now() - make_interval(days => ${RECENT_DAYS}))
      GROUP BY b.id
      HAVING count(DISTINCT p.flavour_id) < ${minFlavours}
      ORDER BY (b.country = 'India') DESC, count(DISTINCT p.flavour_id), b.id`)
  );
  console.log(`${brands.length} brands with a website and under ${minFlavours} flavours; reading up to ${max}.`);
  // Gemini's day cap already used up: every queued site has had its non-LLM read already (a site that passes it is
  // marked as read), so crawling them again now would only load their servers. Wait for the next day.
  const today = new Date().toISOString().slice(0, 10);
  const usedToday = (await usage("gemini", { days: 1 })).find((d) => d.period === today)?.calls ?? 0;
  const capReached = !geminiOff && usedToday >= capsFor("gemini").day;
  if (capReached && !dryRun) {
    console.log(`Gemini day cap reached (${usedToday}/${capsFor("gemini").day}); nothing crawled, the queue runs after 00:00 UTC.`);
  } else if (dryRun) {
    for (const b of brands.slice(0, max)) console.log(`  would read ${b.name} [${b.country}] ${b.website} (${b.flavours} flavours now)`);
  } else {
    const count = { noLlm: 0, gemini: 0, waiting: 0, stored: 0 };
    let busy = 0;
    for (const b of brands.slice(0, max)) {
      const note = (payload) =>
        db.execute(sql`INSERT INTO fetch_cache (source, key, payload, fetched_at) VALUES ('menus-gemini', ${String(b.id)}, ${JSON.stringify(payload)}::jsonb, now())
                       ON CONFLICT (source, key) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now()`);
      // File everything under the stored brand, whatever spelling the model or the page used.
      // Model output is grounded against the pages read (src/grounding.js); non-LLM output is the page's own data.
      const save = (products, extraction) =>
        saveScan(db, { brand: b.name, products }, { sites: [b.website], brand: b.name, pages: crawl.pages, extraction });
      let crawl;
      try {
        crawl = await crawlSiteForFlavors(b.website, { maxLinkedPages: PAGES_PER_SITE });
      } catch (err) {
        console.log(`  ${b.name}: ${String(err.message).split("\n")[0].slice(0, 140)}`);
        // A network blip is not the site's fault: not marked as read, so it is tried again next run.
        if (!/EAI_AGAIN|ETIMEDOUT|ECONNRESET|timed out|fetch failed/i.test(err.message)) await note({ error: String(err.message).slice(0, 200) });
        continue;
      }
      if (!crawl.pages.length) {
        console.log(`  ${b.name}: no readable pages`);
        await note({ pages: 0 });
        continue;
      }

      // 1. Without an LLM.
      const plain = extractMenuWithoutLLM(crawl.pages, { brand: b.name, currencyHint: COUNTRY_CURRENCY[b.country] || null });
      const how = Object.entries(plain.methods).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ") || "nothing";
      if (plain.products.length >= enough) {
        const saved = await save(plain.products, "structured");
        count.noLlm++;
        count.stored += saved;
        await note({ pages: crawl.pages.length, products: plain.products.length, saved, model: "no-llm", methods: plain.methods });
        console.log(`  ${b.name}: ${plain.products.length} products without an LLM (${how}) from ${crawl.pages.length} pages`);
        continue;
      }

      // 2. Gemini for the rest (unless it is off for this run).
      if (geminiOff) {
        count.waiting++;
        console.log(`  ${b.name}: ${plain.products.length} products without an LLM (${how}); waiting for Gemini`);
        continue;
      }
      try {
        const result = await extractFlavorsWithGemini(b.website, crawl.pages, { models: EXTRACT_MODELS });
        const products = mergeProducts([...(result.products || []), ...plain.products]);
        const saved = await save(products, "llm");
        count.gemini++;
        count.stored += saved;
        busy = 0;
        await note({ pages: crawl.pages.length, products: products.length, saved, model: result._model, methods: plain.methods });
        console.log(`  ${b.name}: ${products.length} products from ${crawl.pages.length} pages (${result._model}; ${plain.products.length} without an LLM)`);
      } catch (err) {
        console.log(`  ${b.name}: ${String(err.message).split("\n")[0].slice(0, 140)}`);
        if (err instanceof QuotaError || /busy or unreachable|EAI_AGAIN|ETIMEDOUT|ECONNRESET|timed out|fetch failed/i.test(err.message)) {
          // Not the site's fault: not marked as read. Past the cap, or busy 3 times in a row, Gemini is off for
          // the rest of this run and only non-LLM reads go on.
          count.waiting++;
          if (err instanceof QuotaError || ++busy >= 3) {
            geminiOff = true;
            console.log(`  (Gemini off for the rest of this run: ${err instanceof QuotaError ? err.message : "busy three times in a row"})`);
          }
          continue;
        }
        await note({ error: String(err.message).slice(0, 200) });
      }
    }
    console.log(`Read ${count.noLlm} sites without an LLM and ${count.gemini} with Gemini; ${count.waiting} wait for Gemini; stored ${saved(count.stored)} product rows.`);
  }
  const days = await usage("gemini", { days: 7 });
  console.log(`Gemini calls by day: ${days.map((d) => `${d.period} ${d.calls}`).join(", ") || "none yet"}`);
} finally {
  await handle.close();
}

function saved(n) {
  return n.toLocaleString("en");
}
