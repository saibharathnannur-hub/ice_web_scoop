// Data trust: provenance ranks, plausibility rules, confidence, grounding of LLM rows, and undoing a merge.
//   node test/trust.mjs
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import {
  extractionFor, ingredientExtraction, weakest, strongest, nutritionFlags, ingredientPercentFlags, sizeFlags, priceFlags,
  productConfidence, rowConfidence,
} from "../src/db/provenance.js";
import { normalizeForMatch, priceForms, hasPrice, hasSize, groundRow, preparePages } from "../src/grounding.js";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { mergeEntities } from "../src/db/maintenance.js";
import { undoMerge } from "../src/db/undoMerge.js";

// ---------------------------------------------------------------------------------------------- provenance
assert.equal(extractionFor("openfoodfacts"), "api");
assert.equal(extractionFor("usda"), "api");
assert.equal(extractionFor("brandsites"), "structured");
assert.equal(extractionFor("live-scan"), "llm");
assert.equal(extractionFor("some-new-source"), "llm", "an unknown source is treated as the weakest");
assert.equal(ingredientExtraction("openfoodfacts", { sourceParsed: true }), "api");
assert.equal(ingredientExtraction("usda"), "regex", "label text split here");
assert.equal(weakest("api", "llm"), "llm");
assert.equal(strongest("regex", "api"), "api");

// ---------------------------------------------------------------------------------------------- plausibility
assert.deepEqual(nutritionFlags({ energyKcal: 207, fat: 11, carbohydrates: 24, proteins: 3.5 }), [], "4×3.5 + 4×24 + 9×11 = 209");
assert.deepEqual(nutritionFlags({ energyKcal: 120, fat: 11, carbohydrates: 24, proteins: 3.5 }), ["kcal_mismatch"]);
assert.ok(nutritionFlags({ fat: 130 }).includes("nutrient_out_of_range"));
assert.ok(nutritionFlags({ energyKcal: 1200 }).includes("nutrient_out_of_range"));
assert.ok(nutritionFlags({ fat: 50, carbohydrates: 50, proteins: 10 }).includes("macros_over_100"));
assert.deepEqual(nutritionFlags({ carbohydrates: 20, sugars: 25 }), ["sugars_gt_carbs"]);
assert.deepEqual(ingredientPercentFlags([{ percent: 70, percentKind: "declared" }, { percent: 40, percentKind: "declared" }]), ["ingredient_pct_over_100"]);
assert.deepEqual(ingredientPercentFlags([{ percent: 70, percentKind: "declared" }, { percent: 40, percentKind: "estimated" }]), [], "declared and estimated sums apart");
assert.deepEqual(sizeFlags({ sizeMl: 500 }), []);
assert.deepEqual(sizeFlags({ quantity: 2, unit: "g" }), ["size_invalid"]);
assert.deepEqual(sizeFlags({ quantity: 500, unit: "oz" }), ["size_invalid"]);
assert.deepEqual(priceFlags({ price: 250, currency: "INR", quantity: 500 }), []);
assert.deepEqual(priceFlags({ price: 250000, currency: "INR", quantity: 500 }), ["price_out_of_range"], "a misread price (₹2,50,000 a tub)");
assert.deepEqual(priceFlags({ price: 735000, currency: "VND", quantity: 3000 }), [], "Vietnamese dong are large numbers, not errors");

// ---------------------------------------------------------------------------------------------- confidence
assert.equal(productConfidence({ extraction: "api", status: "ok" }), "high");
assert.equal(productConfidence({ extraction: "structured", status: "ok", qualityFlags: ["ingredient_pct_over_100_estimated"] }), "medium");
assert.equal(productConfidence({ extraction: "api", status: "ok", ingredientsQuality: 0.5 }), "medium", "OCR-flagged ingredient text");
assert.equal(productConfidence({ extraction: "api", status: "ok", qualityFlags: ["size_invalid"] }), "low", "a hard flag");
assert.equal(productConfidence({ extraction: "llm", status: "ok", evidence: "…" }), "medium", "a grounded LLM row");
assert.equal(productConfidence({ extraction: "llm", status: "ok" }), "low", "an LLM row without evidence");
assert.equal(productConfidence({ extraction: "llm", status: "unverified", evidence: "…" }), "low");
assert.equal(rowConfidence({ extraction: "api", percentKind: "estimated", productConfidence: "high" }), "medium", "an estimate is never a label value");
assert.equal(rowConfidence({ extraction: "api", percentKind: "declared", productConfidence: "high" }), "high");
assert.equal(rowConfidence({ extraction: "api", qualityFlags: ["kcal_mismatch"], productConfidence: "high" }), "medium");
assert.equal(rowConfidence({ extraction: "api", productConfidence: "low" }), "low");

// ---------------------------------------------------------------------------------------------- grounding
assert.equal(normalizeForMatch("Kesar  Pista — Rs. 250"), "kesar pista ₹250");
assert.equal(normalizeForMatch("INR 99 & up"), "₹99 and up");
assert.equal(normalizeForMatch("Hạt Phỉ"), "hat phi");
assert.ok(priceForms(735000).includes("735,000") && priceForms(735000).includes("735.000"));
assert.ok(priceForms(6.5).includes("6.50") && priceForms(6.5).includes("6,50"));
assert.ok(hasPrice(250, "kesar pista ₹250 500 ml"));
assert.ok(!hasPrice(250, "kesar pista ₹2500"), "250 is not 2500");
assert.ok(!hasPrice(25, "₹25.50"), "25 is not 25.50");
assert.ok(hasSize({ sizeMl: 500 }, "tub 500ml"));
assert.ok(hasSize({ sizeMl: 1000 }, "family pack 1 litre"));
assert.ok(hasSize({ sizeMl: 3000 }, "hop lon 3l"));
assert.ok(hasSize({ sizeMl: null, sizeLabel: "Family Pack" }, "the family pack is ₹300"));

const menu = preparePages([
  { url: "https://scoop.example/menu", text: "Our flavours\nKesar Pista — 500 ml Rs. 250\nAlphonso Mango 500 ml Rs 220\n" + "x ".repeat(400) + "Belgian Chocolate" },
  { url: "https://scoop.example/about", text: "Founded 1990. Party packs: 5 litre tubs for ₹1,200." },
]);
const ok = groundRow({ name: "Kesar Pista", price: 250, sizeMl: 500 }, menu);
assert.ok(ok.ok && ok.checks.name && ok.checks.price && ok.checks.size);
assert.match(ok.evidence, /^https:\/\/scoop\.example\/menu … .*kesar pista/);
assert.equal(groundRow({ name: "Kesar Pista", price: 299, sizeMl: 500 }, menu).ok, false, "a price the page doesn't show");
assert.equal(groundRow({ name: "Kesar Pista", price: 250, sizeMl: 750 }, menu).ok, false, "a size the page doesn't show");
assert.equal(groundRow({ name: "Belgian Chocolate", price: 250 }, menu).ok, false, "a price far from the name doesn't count");
assert.equal(groundRow({ name: "Belgian Chocolate" }, menu).ok, true, "nothing else to check: the name is enough");
assert.equal(groundRow({ name: "Dragon Fruit Sorbet", price: 250 }, menu).ok, false, "a flavour the page never names (invented)");
assert.equal(groundRow({ name: "Kesar Pista", price: 1200, sizeMl: 5000 }, menu).ok, false, "price and size from another page don't ground the row");

// ---------------------------------------------------------------------------------------------- undo a merge
const handle = await openDb({ mode: "pglite", memory: true });
await migrateDb(handle);
const { db } = handle;
const store = new Store(db);
const q = async (s) => rowsOf(await db.execute(s));
const rec = (name, flavour, url) => ({
  sourceName: "brandsites", url, brand: { name: "Zeta Scoop", country: "India" },
  product: { productName: name, size: "500 ml", sizeMl: 500, price: 250, currency: "INR" },
  flavour: { name: flavour, baseType: "dairy" },
});
const a = await ingest(store, rec("Zeta Scoop Kesar Pista", "Kesar Pista", "https://zeta.example/a"));
const b = await ingest(store, rec("Zeta Scoop Kesar Pistachio", "Kesar Pistachio", "https://zeta.example/b"));
assert.notEqual(a.flavourId, b.flavourId);
const loserBefore = (await q(sql`SELECT * FROM flavours WHERE id = ${b.flavourId}`))[0];
assert.ok(await mergeEntities(db, "flavour", b.flavourId, a.flavourId, { similarity: 0.81 }));
assert.equal((await q(sql`SELECT flavour_id FROM products WHERE id = ${b.productId}`))[0].flavour_id, a.flavourId);
const [log] = await q(sql`SELECT id, moved FROM merge_log WHERE action = 'merged' ORDER BY id DESC LIMIT 1`);
assert.ok(log.moved?.loser, "the merge records what it moved");

const plan = await undoMerge(db, log.id);
assert.equal(plan.mode, "exact");
assert.equal((await q(sql`SELECT count(*)::int AS n FROM flavours WHERE id = ${b.flavourId}`))[0].n, 0, "a dry run changes nothing");
await undoMerge(db, log.id, { apply: true });
const restored = (await q(sql`SELECT * FROM flavours WHERE id = ${b.flavourId}`))[0];
assert.equal(restored.name, loserBefore.name, "the merged flavour is back with its old id");
assert.equal((await q(sql`SELECT flavour_id FROM products WHERE id = ${b.productId}`))[0].flavour_id, b.flavourId, "its product points at it again");
assert.equal((await q(sql`SELECT flavour_id FROM products WHERE id = ${a.productId}`))[0].flavour_id, a.flavourId, "the keeper's own product stays");
assert.equal((await q(sql`SELECT count(*)::int AS n FROM sources WHERE entity_type = 'flavour' AND entity_id = ${b.flavourId}`))[0].n, 1, "its source is back");
assert.ok((await q(sql`SELECT undone_at FROM merge_log WHERE id = ${log.id}`))[0].undone_at);
assert.equal((await q(sql`SELECT count(*)::int AS n FROM merge_log WHERE action = 'kept-apart'`))[0].n, 1, "the pair is kept apart");
await assert.rejects(undoMerge(db, log.id, { apply: true }), /already undone/);

// An older merge (no record of what moved), made while crawling: the name gets its own flavour back, with the
// products whose names read as it.
const c = await ingest(store, rec("Zeta Scoop Belgian Chocolate", "Belgian Chocolate", "https://zeta.example/c"));
const d = await ingest(store, rec("Zeta Scoop Belgian Chocolat", "Belgian Chocolate", "https://zeta.example/d")); // folded by the store
await db.execute(sql`UPDATE products SET product_name = 'Zeta Scoop Belgium Chocolate' WHERE id = ${d.productId}`);
const [old] = await q(sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action, crawl_run_id)
  VALUES ('flavour', ${c.flavourId}, 'Belgian Chocolate', 'Belgium Chocolate', 0.82, 'merged', 1) RETURNING id`);
await db.execute(sql`INSERT INTO aliases (entity_type, entity_id, alias, name) VALUES ('flavour', ${c.flavourId}, 'belgiumchocolate', 'Belgium Chocolate')
  ON CONFLICT DO NOTHING`);
const best = await undoMerge(db, old.id, { apply: true });
assert.equal(best.mode, "best-effort");
assert.equal((await q(sql`SELECT f.name FROM products p JOIN flavours f ON f.id = p.flavour_id WHERE p.id = ${d.productId}`))[0].name, "Belgium Chocolate");
assert.equal((await q(sql`SELECT flavour_id FROM products WHERE id = ${c.productId}`))[0].flavour_id, c.flavourId);
assert.equal((await q(sql`SELECT count(*)::int AS n FROM aliases WHERE alias = 'belgiumchocolate' AND entity_id = ${c.flavourId}`))[0].n, 0, "the alias left the keeper");

await handle.close();
console.log("Data trust checks passed.");
