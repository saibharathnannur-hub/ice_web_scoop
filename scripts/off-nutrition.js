// Nutrition-only pass over a local copy of the Open Food Facts JSONL export (scripts/fetch-off-export.sh): reads
// every frozen dessert's per-100 g / ml label (nutritionFrom: nutriments{} or, in 2026 exports, nutrition.input_sets)
// and upserts it for the stored product with that barcode, 500 at a time. Much faster than a full backfill pass
// (one statement per batch instead of several round trips per product) when only nutrition changed.
// USDA (and brand-site) nutrition is never replaced (same rank rule as Store.nutrition).
//
//   node scripts/off-nutrition.js [--file=.data/off/openfoodfacts-products-YYYY-MM-DD.jsonl.gz] [--dry-run]
import "../src/env.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import readline from "node:readline";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { recordFromProduct, nutritionFrom, isIceCream } from "../src/crawler/adapters/openfoodfacts.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const dryRun = Boolean(args["dry-run"]);
const dir = process.env.OFF_DIR || path.join(".data", "off");
const file = args.file || path.join(dir, fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl.gz")).sort().pop() || "");
if (!fs.existsSync(file)) {
  console.error(`No export at ${file}: download it first with scripts/fetch-off-export.sh.`);
  process.exit(1);
}
const BATCH = 500;
const COLS = ["energyKcal", "fat", "saturatedFat", "carbohydrates", "sugars", "fiber", "proteins", "salt"];
const FROZEN = /ice-cream|frozen-dessert|sorbet|gelato|kulfi|frozen-yog|ice-pop|popsicle/;

const handle = await openDb();
await migrateDb(handle);
const { db } = handle;
const totals = { rows: 0, frozen: 0, withNutrition: 0, stored: 0, inserted: 0, updated: 0, keptHigherRank: 0 };

async function flush(batch) {
  const byCode = new Map(batch.map((b) => [b.code, b])); // one row per barcode per statement
  const list = [...byCode.values()];
  if (!list.length) return;
  const values = sql.join(
    list.map((b) => sql`(${b.code}::text, ${b.n.per === "100ml" ? "100ml" : "100g"}::text, ${sql.join(COLS.map((c) => sql`${b.n[c] ?? null}::real`), sql`, `)})`),
    sql`, `
  );
  const rank = (col) => sql`(CASE ${col} WHEN 'usda' THEN 2 WHEN 'brandsites' THEN 2 WHEN 'openfoodfacts' THEN 1 ELSE 0 END)`;
  if (dryRun) {
    const [r] = rowsOf(await db.execute(sql`
      SELECT count(p.id)::int AS stored,
             count(p.id) FILTER (WHERE n.product_id IS NULL)::int AS inserted,
             count(p.id) FILTER (WHERE n.product_id IS NOT NULL AND ${rank(sql`'openfoodfacts'`)} >= ${rank(sql`n.source_name`)})::int AS updated,
             count(p.id) FILTER (WHERE n.product_id IS NOT NULL AND ${rank(sql`'openfoodfacts'`)} < ${rank(sql`n.source_name`)})::int AS kept
      FROM (VALUES ${values}) AS v(code, per, energy_kcal, fat, saturated_fat, carbohydrates, sugars, fiber, proteins, salt)
      JOIN products p ON p.barcode = v.code LEFT JOIN nutrition n ON n.product_id = p.id`));
    totals.stored += r.stored;
    totals.inserted += r.inserted;
    totals.updated += r.updated;
    totals.keptHigherRank += r.kept;
    return;
  }
  const rows = rowsOf(await db.execute(sql`
    INSERT INTO nutrition (product_id, per, energy_kcal, fat, saturated_fat, carbohydrates, sugars, fiber, proteins, salt, source_name)
    SELECT p.id, v.per, v.energy_kcal, v.fat, v.saturated_fat, v.carbohydrates, v.sugars, v.fiber, v.proteins, v.salt, 'openfoodfacts'
    FROM (VALUES ${values}) AS v(code, per, energy_kcal, fat, saturated_fat, carbohydrates, sugars, fiber, proteins, salt)
    JOIN products p ON p.barcode = v.code
    ON CONFLICT (product_id) DO UPDATE SET per = EXCLUDED.per, energy_kcal = EXCLUDED.energy_kcal, fat = EXCLUDED.fat,
      saturated_fat = EXCLUDED.saturated_fat, carbohydrates = EXCLUDED.carbohydrates, sugars = EXCLUDED.sugars,
      fiber = EXCLUDED.fiber, proteins = EXCLUDED.proteins, salt = EXCLUDED.salt, source_name = EXCLUDED.source_name, updated_at = now()
      WHERE ${rank(sql`EXCLUDED.source_name`)} >= ${rank(sql`nutrition.source_name`)}
    RETURNING (xmax = 0) AS inserted`));
  totals.stored += rows.length;
  totals.inserted += rows.filter((r) => r.inserted).length;
  totals.updated += rows.filter((r) => !r.inserted).length;
}

try {
  console.log(`${dryRun ? "Previewing" : "Writing"} nutrition from ${file}`);
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let batch = [];
  for await (const line of rl) {
    totals.rows++;
    if (totals.rows % 500000 === 0) console.log(`  ${totals.rows.toLocaleString("en")} rows read, ${totals.withNutrition.toLocaleString("en")} frozen desserts with nutrition`);
    if (!FROZEN.test(line)) continue;
    let p;
    try {
      p = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isIceCream(p.categories_tags) || !recordFromProduct(p)?.product) continue;
    totals.frozen++;
    const n = nutritionFrom(p);
    const code = String(p.code || "").trim();
    if (!n || !code) continue;
    totals.withNutrition++;
    batch.push({ code, n });
    if (batch.length >= BATCH) {
      await flush(batch);
      batch = [];
    }
  }
  await flush(batch);
  console.log(
    `${totals.rows.toLocaleString("en")} rows · ${totals.frozen.toLocaleString("en")} frozen desserts · ${totals.withNutrition.toLocaleString("en")} with a nutrition label · ` +
      `${totals.stored.toLocaleString("en")} stored products matched: ${dryRun ? "would insert" : "inserted"} ${totals.inserted.toLocaleString("en")}, ` +
      `${dryRun ? "would update" : "updated"} ${totals.updated.toLocaleString("en")}${dryRun ? `, kept (USDA / brand site) ${totals.keptHigherRank.toLocaleString("en")}` : ""}`
  );
} finally {
  await handle.close();
}
