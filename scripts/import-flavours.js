// Imports hand-entered flavours (brand, flavour, format, size, price, source_url) into the database.
//
//   npm run db:import-flavours -- --file=review/india_seed_flavours.csv [--dry-run]
//
// Rows with only a brand are skipped; rows with a problem are listed and not imported (the rest are).
// Re-importing after an edit updates the same product (same brand + name + size).
import { readFileSync } from "node:fs";
import { openDb, dbMode } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { parseCsv } from "../src/db/maintenance.js";
import { manualRecords } from "../src/crawler/manual-flavours.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const file = String(args.file && args.file !== true ? args.file : "review/india_seed_flavours.csv");
const dryRun = Boolean(args["dry-run"]);

const { records, problems, skipped } = manualRecords(parseCsv(readFileSync(file, "utf8")));
for (const p of problems) console.log(`problem: ${p}`);
for (const r of records) {
  const p = r.product;
  console.log(`${dryRun ? "would import" : "importing"}: ${r.brand.name} | ${r.flavour.name}${p.format ? ` | ${p.format}` : ""}${p.size ? ` | ${p.size}` : ""}${p.price != null ? ` | ₹${p.price}` : ""}`);
}
console.log(`${records.length} rows to import, ${problems.length} with problems, ${skipped} without a flavour yet.`);

if (!dryRun && records.length) {
  const handle = await openDb({ mode: dbMode() });
  try {
    await migrateDb(handle);
    const store = new Store(handle.db);
    for (const r of records) await ingest(store, r);
    console.log(`Imported into ${dbMode() === "neon" ? "Neon" : "local PGlite"}: ${store.stats.new} new rows, ${store.stats.updated} updated.`);
  } finally {
    await handle.close();
  }
}
