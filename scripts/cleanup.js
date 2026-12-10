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
//   npm run db:cleanup -- --step=flavours [--trailing] [--dry-run]
//                                                       re-derive every product's flavour (or, with --trailing, only those
//                                                       whose name ends in a code like "Fr") from its name under the
//                                                       current rules, then delete flavours left with no products
//   npm run db:cleanup -- --step=review [--force]       split the held-back near-duplicates into
//                                                       review/near_dupes_tier{1,2,3}.csv with an empty decision column
//                                                       (won't overwrite a file that already has decisions without --force)
//   npm run db:cleanup -- --step=apply-review --file=review/near_dupes_tier1.csv [--dry-run]
//                                                       apply the decision column: merge (keep = A / B / blank) or keep
//   npm run db:cleanup -- --step=quality [--dry-run]    score every ingredient text for OCR garbling (products.ingredients_quality;
//                                                       below 0.75 the site warns "may be garbled")
//   npm run db:cleanup -- --step=usda-base [--dry-run]  re-derive base types of USDA products wrongly filed as frozen yogurt
//   npm run db:cleanup -- --step=price-units [--dry-run] give prices without a pack size the product's (price per kg / L)
//   npm run db:cleanup -- --step=prune-citations [--vacuum] [--dry-run]
//                                                       delete bulk sources' per-product brand / flavour citations and all
//                                                       but the earliest company citation per company (--vacuum: VACUUM FULL
//                                                       sources afterwards to give the space back; locks it, so not mid-crawl)
//   npm run db:cleanup -- --step=clear-raw [--vacuum] [--dry-run]  drop raw payloads stored for bulk sources
//   npm run db:cleanup -- --step=refamily [--dry-run]   move flavours into the Indian compound families (Rajbhog, Kesar Pista,
//                                                       Kesar Badam, Kaju Draksh), then fill families of unverified ones
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { openDb, dbMode } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import {
  mergeSquashedDuplicates, nearDuplicatesForReview, refillGuessedCountries, reverifyFlavours, junkFlavours,
  deleteJunkFlavours, toCsv, reviewTier, rederiveFlavours, unusedFlavours, parseCsv, applyReviewDecisions, REVIEW_COLUMNS,
  scoreIngredientsQuality, repairUsdaBaseTypes, fillPricePerUnit, pruneBulkCitations, clearBulkRawJson,
  refileFamilies,
} from "../src/db/maintenance.js";
import { lookupCompanyCountry } from "../src/crawler/company-country.js";
import { hasTrailingNoise } from "../src/db/normalize.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const dryRun = Boolean(args["dry-run"]);
const step = String(args.step || "");
const STEPS = ["dupes", "countries", "junk", "flavours", "review", "apply-review", "quality", "usda-base", "price-units", "prune-citations", "clear-raw", "refamily"];
if (!STEPS.includes(step)) {
  console.error(`Use --step=${STEPS.join("|")} (add --dry-run to preview).`);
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

  if (step === "usda-base") {
    const r = await repairUsdaBaseTypes(db, { dryRun });
    const byBase = r.moves.reduce((m, x) => ((m[x.base] = (m[x.base] || 0) + x.n), m), {});
    console.log(`${dryRun ? "would move" : "moved"} ${r.products} USDA products off frozen-yogurt flavours:`, byBase);
    for (const m of r.moves.sort((a, b) => b.n - a.n).slice(0, 15)) console.log(`  ${String(m.n).padStart(4)}  ${m.name} -> ${m.base}`);
  }

  if (step === "prune-citations") {
    const r = await pruneBulkCitations(db, { dryRun, vacuum: Boolean(args.vacuum) });
    console.log(`${dryRun ? "would delete" : "deleted"} ${r.brandFlavour} brand / flavour citations and ${r.company} extra company citations from bulk sources${args.vacuum && !dryRun ? " (sources vacuumed)" : ""}`);
  }

  if (step === "clear-raw") {
    const n = await clearBulkRawJson(db, { dryRun, vacuum: Boolean(args.vacuum) });
    console.log(`${dryRun ? "would clear" : "cleared"} raw payloads on ${n} bulk source rows${args.vacuum && !dryRun ? " (sources vacuumed)" : ""}`);
  }

  if (step === "price-units") {
    const n = await fillPricePerUnit(db, { dryRun });
    console.log(`${dryRun ? "would fill" : "filled"} pack size and price per kg / L on ${n} prices`);
  }

  if (step === "refamily") {
    const r = await refileFamilies(db, { dryRun });
    console.log(`${dryRun ? "would move" : "moved"} ${r.changed} flavours into a more specific family`);
    for (const e of r.examples) console.log(`  #${e.id} ${e.name}: ${e.from ?? "(none)"} -> ${e.to}`);
    if (!dryRun) console.log(`${await reverifyFlavours(db)} unverified flavours now have a family`);
  }

  if (step === "quality") {
    const r = await scoreIngredientsQuality(db, { dryRun });
    console.log(`scored ${r.scored} ingredient texts; ${dryRun ? "would update" : "updated"} ${r.changed}; flagged as maybe garbled: ${r.flagged} (${((100 * r.flagged) / Math.max(1, r.scored)).toFixed(1)}%)`);
    console.log("score buckets:", r.buckets);
    for (const e of r.examples) console.log(`  ${e.q.toFixed(2)}  ${e.text}`);
  }

  if (step === "review") {
    const pairs = await nearDuplicatesForReview(db);
    const tiers = { 1: [], 2: [], 3: [] };
    for (const p of pairs) tiers[reviewTier(p)].push({ ...p, decision: "", keep: "" });
    for (const [tier, rows] of Object.entries(tiers)) {
      const file = `near_dupes_tier${tier}.csv`;
      const decided = existsSync(`review/${file}`) && parseCsv(readFileSync(`review/${file}`, "utf8")).some((r) => r.decision);
      if (decided && !args.force) {
        console.log(`review/${file} already has decisions: left as it is (apply them first, or --force to overwrite)`);
        continue;
      }
      write(file, rows, REVIEW_COLUMNS);
    }
    console.log(`tier 1 (companies/brands, score >= 0.9, same or blank country): ${tiers[1].length}`);
    console.log(`tier 2 (other companies/brands): ${tiers[2].length}`);
    console.log(`tier 3 (flavours): ${tiers[3].length}`);
  }

  if (step === "apply-review") {
    if (!args.file || args.file === true) throw new Error("Give the file: --file=review/near_dupes_tier1.csv");
    const result = await applyReviewDecisions(db, parseCsv(readFileSync(String(args.file), "utf8")), { dryRun });
    for (const m of result.merged) console.log(`${dryRun ? "would merge" : "merged"} ${m.type}: "${m.loser.name}" into "${m.keeper.name}"`);
    for (const k of result.keptApart) console.log(`${dryRun ? "would keep apart" : "kept apart"} ${k.type}: "${k.a.name}" / "${k.b.name}"`);
    for (const p of result.problems) console.log(`problem: ${p}`);
    console.log(`${result.merged.length} merges, ${result.keptApart.length} kept apart, ${result.skipped} rows without a decision, ${result.problems.length} problems.`);
  }

  if (step === "flavours") {
    // --trailing: only products whose name or flavour ends in a code / dangling word ("Mangue Passion Fr").
    const only = args.trailing ? (r) => hasTrailingNoise(r.product_name) || hasTrailingNoise(r.old_name) : null;
    const result = await rederiveFlavours(db, { dryRun, only, log: (m) => console.log(m) });
    const c = result.counts;
    console.log(`${c.products} products: ${c.unchanged} keep their flavour, ${c.changed} change flavour, ${c.cleared} lose it (no flavour in the name), ${c.added} gain one.`);
    console.log("Examples (product | before -> after):");
    for (const e of result.examples) console.log(`  [${e.kind}] ${e.product} | ${e.before ?? "(none)"} -> ${e.after ?? "(none)"}`);
    if (!dryRun) {
      console.log(`${result.updated} products re-pointed.`);
      const unused = await unusedFlavours(db);
      console.log(`${unused.length} flavours now have no products. Examples:`);
      const every = Math.max(1, Math.floor(unused.length / 20));
      for (const f of unused.filter((_, i) => i % every === 0).slice(0, 20)) console.log(`  #${f.id} ${f.name} (${f.base_type})`);
      console.log(`deleted ${await deleteJunkFlavours(db, { anyUnused: true })} flavours.`);
    }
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
