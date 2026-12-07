// Data cleanup against the database in DATABASE_URL (or local PGlite). Each step can be previewed first.
//
//   npm run db:cleanup -- --step=dupes [--dry-run]      merge names that match once accents, spaces, punctuation,
//                                                       hyphens and word-final "s" are removed; write the merges
//                                                       to review/auto_merged.csv and the held-back near-misses
//                                                       to review/near_dupes.csv
//   npm run db:cleanup -- --step=countries [--dry-run]  clear guessed company countries and refill them only from
//                                                       Wikidata or the company's own site (review/country_changes.csv)
//   npm run db:cleanup -- --step=junk [--dry-run]       re-verify flavours, then delete unverified flavours no
//                                                       product uses (count + examples printed first)
import { mkdirSync, writeFileSync } from "node:fs";
import { openDb, dbMode } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import {
  mergeSquashedDuplicates, nearDuplicatesForReview, refillGuessedCountries, reverifyFlavours, junkFlavours,
  deleteJunkFlavours, toCsv,
} from "../src/db/maintenance.js";
import { lookupCompanyCountry } from "../src/crawler/company-country.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const dryRun = Boolean(args["dry-run"]);
const step = String(args.step || "");
if (!["dupes", "countries", "junk"].includes(step)) {
  console.error("Use --step=dupes, --step=countries or --step=junk (add --dry-run to preview).");
  process.exit(1);
}

const write = (file, rows, columns) => {
  mkdirSync("review", { recursive: true });
  writeFileSync(`review/${file}`, toCsv(rows, columns));
  console.log(`wrote review/${file} (${rows.length} rows)`);
};

const mode = dbMode();
const handle = await openDb({ mode });
const { db } = handle;
try {
  await migrateDb(handle);
  console.log(`${dryRun ? "Previewing" : "Running"} "${step}" on ${mode === "neon" ? "Neon" : "local PGlite"}.`);

  if (step === "dupes") {
    const merged = await mergeSquashedDuplicates(db, { dryRun });
    const rows = merged.map(({ type, keeper, loser }) => ({
      type, keptId: keeper.id, kept: keeper.name, mergedId: loser.id, merged: loser.name, keptCountry: keeper.country ?? "", mergedCountry: loser.country ?? "",
    }));
    write(dryRun ? "auto_merged.preview.csv" : "auto_merged.csv", rows, [
      ["type", "type"], ["kept", "kept name"], ["merged", "merged name (now an alias)"], ["keptCountry", "kept country"],
      ["mergedCountry", "merged country"], ["keptId", "kept id"], ["mergedId", "merged id"],
    ]);
    const byType = rows.reduce((m, r) => ((m[r.type] = (m[r.type] || 0) + 1), m), {});
    console.log(`${dryRun ? "would merge" : "merged"}:`, byType);
    write("near_dupes.csv", await nearDuplicatesForReview(db), [
      ["type", "type"], ["nameA", "name A"], ["nameB", "name B"], ["score", "score"], ["countriesA", "countries A"],
      ["countriesB", "countries B"], ["idA", "id A"], ["idB", "id B"],
    ]);
  }

  if (step === "countries") {
    const changes = await refillGuessedCountries(db, lookupCompanyCountry, { dryRun });
    write(dryRun ? "country_changes.preview.csv" : "country_changes.csv", changes, [
      ["name", "company"], ["before", "guessed country"], ["after", "country now"], ["via", "source"], ["id", "id"],
    ]);
    const kept = changes.filter((c) => c.after === c.before).length;
    const changed = changes.filter((c) => c.after && c.after !== c.before).length;
    console.log(`${changes.length} guessed countries: ${kept} confirmed, ${changed} corrected, ${changes.length - kept - changed} cleared.`);
  }

  if (step === "junk") {
    if (!dryRun) console.log(`db:reverify: ${await reverifyFlavours(db)} flavours newly verified.`);
    const junk = await junkFlavours(db);
    console.log(`${junk.length} unverified flavours with no products${dryRun ? " (before re-verifying)" : ""}. Examples:`);
    const step = Math.max(1, Math.floor(junk.length / 20));
    for (const f of junk.filter((_, i) => i % step === 0).slice(0, 20)) console.log(`  #${f.id} ${f.name} (${f.base_type})`);
    if (!dryRun) console.log(`deleted ${await deleteJunkFlavours(db)} flavours.`);
  }
} finally {
  await handle.close();
}
