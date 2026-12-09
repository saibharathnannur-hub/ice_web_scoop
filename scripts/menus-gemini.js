// Flavour menus for Indian and Asian brands that the structured crawl (brandsites-asia) left with few flavours:
// reads the brand's own site politely (robots.txt, no login pages) and has Gemini extract flavour, format, size and
// price, then stores them like a live scan (source "live-scan", licence proprietary: shown on the site, never in the
// open export). One Gemini request per brand (more only when a model is overloaded and the next one is tried).
//
//   node scripts/menus-gemini.js [--max=25] [--min-flavours=3] [--countries=India,Japan] [--dry-run]
//
// Spend: every Gemini request goes through src/quota.js (GEMINI_DAILY_CAP, default 200/day); the run stops at the
// cap or at --max brands, whichever comes first, and prints the day's usage. A brand read in the last 30 days is
// skipped (fetch_cache "menus-gemini"), so re-running never pays twice for the same site.
import "../src/env.js";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { crawlSiteForFlavors } from "../src/fetchSite.js";
import { extractFlavorsWithGemini } from "../src/gemini.js";
import { saveScan } from "../src/db/live.js";
import { QuotaError, usage } from "../src/quota.js";
import { ASIA_COUNTRIES } from "../src/crawler/adapters/brandsites.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const max = Number(args.max ?? 25);
const minFlavours = Number(args["min-flavours"] ?? 3);
const countries = args.countries ? String(args.countries).split(",").map((s) => s.trim()) : ASIA_COUNTRIES;
const dryRun = Boolean(args["dry-run"]);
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
  if (dryRun) {
    for (const b of brands.slice(0, max)) console.log(`  would read ${b.name} [${b.country}] ${b.website} (${b.flavours} flavours now)`);
  } else if (!process.env.GEMINI_API_KEY) {
    console.log("GEMINI_API_KEY is not set: nothing read (see NEEDS SAI in PROGRESS.md).");
  } else {
    let read = 0;
    let stored = 0;
    let busy = 0;
    for (const b of brands.slice(0, max)) {
      const note = (payload) =>
        db.execute(sql`INSERT INTO fetch_cache (source, key, payload, fetched_at) VALUES ('menus-gemini', ${String(b.id)}, ${JSON.stringify(payload)}::jsonb, now())
                       ON CONFLICT (source, key) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now()`);
      try {
        const crawl = await crawlSiteForFlavors(b.website, { maxLinkedPages: PAGES_PER_SITE });
        if (!crawl.pages.length) {
          console.log(`  ${b.name}: no readable pages`);
          await note({ pages: 0 });
          continue;
        }
        const result = await extractFlavorsWithGemini(b.website, crawl.pages);
        read++;
        // File everything under the stored brand, whatever spelling the model used.
        const saved = await saveScan(db, { ...result, brand: b.name }, { sites: [b.website], brand: b.name });
        stored += saved;
        await note({ pages: crawl.pages.length, products: result.products?.length || 0, saved, model: result._model });
        console.log(`  ${b.name}: ${result.products?.length || 0} products from ${crawl.pages.length} pages (${result._model})`);
      } catch (err) {
        if (err instanceof QuotaError) {
          console.log(`Stopping: ${err.message}`);
          break;
        }
        console.log(`  ${b.name}: ${String(err.message).split("\n")[0].slice(0, 140)}`);
        // Models busy (Google free tier) or a network blip: not the site's fault, so it is not marked as read; stop after 3 in a row.
        if (/busy or unreachable|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ENOTFOUND|timed out|fetch failed/i.test(err.message)) {
          if (++busy >= 3) {
            console.log("Stopping: Gemini busy three times in a row; the rest run next time.");
            break;
          }
          continue;
        }
        await note({ error: String(err.message).slice(0, 200) });
      }
      busy = 0;
    }
    console.log(`Read ${read} sites with Gemini; stored ${saved(stored)} product rows.`);
  }
  const days = await usage("gemini", { days: 7 });
  console.log(`Gemini calls by day: ${days.map((d) => `${d.period} ${d.calls}`).join(", ") || "none yet"}`);
} finally {
  await handle.close();
}

function saved(n) {
  return n.toLocaleString("en");
}
