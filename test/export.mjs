// The open export keeps exactly the openly licensed records.
//   node test/export.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { sql } from "drizzle-orm";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { openDb } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { recordFromProduct } from "../src/crawler/adapters/openfoodfacts.js";
import { exportOpen } from "../src/export/openExport.js";

const handle = await openDb({ mode: "pglite", memory: true });
await migrateDb(handle);
const { db } = handle;
const store = new Store(db);

// Open: an Open Food Facts product with ranked ingredients and nutrition.
const off = recordFromProduct({
  code: "3000000000004", product_name: "Zeta Glace Fraise", brands: "Zeta Glace", categories_tags: "en:ice-creams", countries_tags: "en:france,en:belgium",
  ingredients_text: "Crème, fraises 20%, sucre", image_front_url: "https://images.openfoodfacts.org/x.jpg",
  ingredients: [{ text: "Crème", percent_estimate: 55, id: "en:cream" }, { text: "fraises", percent: 20, id: "en:strawberry" }, { text: "sucre", percent_estimate: 25, id: "en:sugar" }],
  nutriments: { "energy-kcal_100g": 210, fat_100g: 11, sugars_100g: 22 },
});
const { productId: openId } = await ingest(store, off);
// Open: an Open Prices price on it. Proprietary: a price read off a retailer page.
await ingest(store, { sourceName: "openprices", url: "https://prices.openfoodfacts.org/products/3000000000004", productId: openId,
  prices: [{ price: 4.2, currency: "EUR", quantity: 500, unit: "ml", date: "2026-11-30", country: "France", externalId: "op-1", sourceUrl: "https://prices.openfoodfacts.org/prices/1" }] });
await ingest(store, { sourceName: "retailer-page", url: "https://shop.example/zeta", productId: openId,
  prices: [{ price: 5.99, currency: "EUR", quantity: 500, unit: "ml", date: "2026-12-01", country: "France", externalId: "shop-1" }] });

// Proprietary: a brand-site product of a brand no open source knows, with its own price and ingredient text.
const { productId: closedId } = await ingest(store, {
  sourceName: "brandsites", url: "https://secretscoop.example/flavours", brand: { name: "Secret Scoop", country: "India" },
  product: { productName: "Secret Scoop Kesar Pista", size: "500 ml", sizeMl: 500, price: 250, currency: "INR", ingredients: "Milk, sugar, saffron 0.1%, pistachio 5%" },
  flavour: { name: "Kesar Pista", normalizedName: "kesar pista", family: "Kesar Pista", verified: true, baseType: "dairy" },
});
assert.ok(openId && closedId && openId !== closedId);

const out = fs.mkdtempSync(path.join(os.tmpdir(), "open-export-"));
const manifest = await exportOpen(db, out);
const read = (t) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(out, `${t}.json.gz`))).toString("utf8"));
assert.ok(!fs.readdirSync(out).some((f) => f.endsWith(".json") && f !== "manifest.json"), "JSON ships gzipped only");

const products = read("products");
assert.deepEqual(products.map((p) => p.id), [openId], "only the openly sourced product");
const [p] = products;
assert.equal(p.brand, "Zeta Glace");
assert.equal(p.ingredients_text, "Crème, fraises 20%, sucre");
assert.equal(p.image_url, "https://images.openfoodfacts.org/x.jpg"); // a URL, never the image
assert.deepEqual(p.countries, ["France", "Belgium"]);
assert.deepEqual(p.sources, ["openfoodfacts", "openprices"]);
assert.deepEqual(p.licenses, ["ODbL-1.0"]);
assert.ok(!("price" in p), "no scraped pack price column");

assert.deepEqual(read("brands").map((b) => b.name), ["Zeta Glace"], "no brand known only from its own site");
// Bulk sources cite the product only (no per-product brand / flavour rows), and the brand is still exported through it.
assert.deepEqual((await db.execute(sql`SELECT entity_type FROM sources WHERE source_name = 'openfoodfacts' ORDER BY 1`)).rows.map((r) => r.entity_type), ["product"]);
assert.deepEqual(read("product_ingredients").map((i) => [i.rank, i.ingredient, i.percent, i.percent_kind]),
  [[1, "Crème", 55, "estimated"], [2, "fraises", 20, "declared"], [3, "sucre", 25, "estimated"]]);
assert.deepEqual(read("ingredients").map((i) => i.taxonomy_id).sort(), ["en:cream", "en:strawberry", "en:sugar"]);
assert.equal(read("nutrition")[0].energy_kcal, 210);
const prices = read("prices");
assert.deepEqual(prices.map((x) => [x.price, x.source, x.license, x.price_per_kg_l]), [[4.2, "openprices", "ODbL-1.0", 8.4]], "no retailer-page price");
const sources = read("sources");
assert.ok(sources.length > 0 && sources.every((s) => ["ODbL-1.0", "CC0-1.0", "public-domain"].includes(s.license)));
assert.ok(!sources.some((s) => /secretscoop|shop\.example/.test(s.url)));

// Nothing proprietary leaks into any file, in any format.
for (const file of fs.readdirSync(out)) {
  const bytes = fs.readFileSync(path.join(out, file));
  const text = (file.endsWith(".gz") ? zlib.gunzipSync(bytes) : bytes).toString("latin1");
  assert.ok(!/Secret Scoop|saffron|shop\.example|5\.99/.test(text), `${file} leaks a proprietary record`);
}
// CSV and Parquet hold the same rows as JSON.
const csv = fs.readFileSync(path.join(out, "products.csv"), "utf8").trim().split("\n");
assert.equal(csv.length, 2);
assert.match(csv[1], /France\|Belgium/);
const { parquetReadObjects } = await import("hyparquet");
const buf = fs.readFileSync(path.join(out, "product_ingredients.parquet"));
const rows = await parquetReadObjects({ file: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
assert.deepEqual(rows.map((r) => r.ingredient), ["Crème", "fraises", "sucre"]);
assert.equal(manifest.tables.products.rows, 1);
assert.equal(manifest.license, "ODbL-1.0");

fs.rmSync(out, { recursive: true, force: true });

// ---------------------------------------------------------------------------------------------- data trust
// Open products that must still stay out: one a model read (extraction llm), one hidden as unverified, and one a
// proprietary brand site also wrote; plus one with a hard plausibility flag (exported, confidence low).
const offRec = (code, name) => recordFromProduct({
  code, product_name: name, brands: "Zeta Glace", categories_tags: "en:ice-creams", countries_tags: "en:france",
  ingredients_text: "Lait, sucre", ingredients: [{ text: "Lait", percent: 70, id: "en:milk" }, { text: "sucre", percent: 30, id: "en:sugar" }],
  nutriments: { "energy-kcal_100g": 200, fat_100g: 10, carbohydrates_100g: 25, proteins_100g: 3 },
});
const { productId: llmId } = await ingest(store, offRec("3000000000011", "Zeta Glace Mangue"));
const { productId: hiddenId } = await ingest(store, offRec("3000000000028", "Zeta Glace Citron"));
const { productId: mixedId } = await ingest(store, offRec("3000000000035", "Zeta Glace Cassis"));
const { productId: lowId } = await ingest(store, offRec("3000000000042", "Zeta Glace Coco"));
await db.execute(sql`UPDATE products SET extraction = 'llm' WHERE id = ${llmId}`);
await db.execute(sql`UPDATE products SET status = 'unverified' WHERE id = ${hiddenId}`);
await ingest(store, { sourceName: "brandsites", url: "https://zeta.example/cassis", brand: { name: "Zeta Glace" },
  product: { productName: "Zeta Glace Cassis", barcode: "3000000000035", size: "500 ml", sizeMl: 500, price: 7.5, currency: "EUR" } });
await db.execute(sql`UPDATE products SET quality_flags = '{size_invalid}' WHERE id = ${lowId}`);
await db.execute(sql`UPDATE nutrition SET quality_flags = '{kcal_mismatch}' WHERE product_id = ${openId}`);

const out2 = fs.mkdtempSync(path.join(os.tmpdir(), "open-export-trust-"));
const high = fs.mkdtempSync(path.join(os.tmpdir(), "open-export-high-"));
await exportOpen(db, out2, { formats: ["json"] });
const highManifest = await exportOpen(db, high, { formats: ["json", "csv"], highOnly: true });
const readFrom = (dir, t) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, `${t}.json.gz`))).toString("utf8"));

const all = readFrom(out2, "products");
assert.deepEqual(all.map((x) => x.id).sort((a, b) => a - b), [openId, lowId].sort((a, b) => a - b),
  "no llm-extracted, unverified or proprietary-written product reaches the open export");
for (const t of ["product_ingredients", "nutrition", "prices"]) {
  const ids = new Set(readFrom(out2, t).map((r) => r.product_id));
  for (const bad of [llmId, hiddenId, mixedId, closedId]) assert.ok(!ids.has(bad), `${t} holds a row of excluded product ${bad}`);
}
for (const t of ["products", "product_ingredients", "nutrition", "prices"]) {
  for (const r of readFrom(out2, t)) {
    assert.ok(["high", "medium", "low"].includes(r.confidence), `${t} row without a confidence`);
    assert.notEqual(r.extraction, "llm", `${t} holds an llm-extracted row`);
  }
}
assert.equal(all.find((x) => x.id === openId).confidence, "high");
assert.equal(all.find((x) => x.id === lowId).confidence, "low", "a hard plausibility flag makes the product low");
const ings = readFrom(out2, "product_ingredients").filter((r) => r.product_id === openId);
assert.ok(ings.every((r) => (r.percent_kind === "estimated" ? r.confidence !== "high" : true)), "an estimated percentage is never high");
assert.equal(ings.find((r) => r.percent_kind === "declared").confidence, "high");
assert.equal(readFrom(out2, "nutrition").find((r) => r.product_id === openId).confidence, "medium", "kcal_mismatch makes nutrition medium");
// No text of an excluded product anywhere.
for (const file of fs.readdirSync(out2)) {
  const bytes = fs.readFileSync(path.join(out2, file));
  const text = (file.endsWith(".gz") ? zlib.gunzipSync(bytes) : bytes).toString("utf8");
  assert.ok(!/zeta\.example|Mangue|Citron|Cassis/.test(text), `${file} leaks an excluded product`);
}

// The high-confidence export: high products only, and only their high rows (no estimated %, no flagged nutrition).
assert.deepEqual(readFrom(high, "products").map((x) => x.id), [openId]);
for (const t of ["products", "product_ingredients", "nutrition", "prices"]) {
  for (const r of readFrom(high, t)) assert.equal(r.confidence, "high", `${t} in the high export holds a ${r.confidence} row`);
}
assert.deepEqual(readFrom(high, "product_ingredients").map((r) => r.ingredient), ["fraises"], "only the declared percentage");
assert.equal(readFrom(high, "nutrition").length, 0, "flagged nutrition left out");
assert.deepEqual(readFrom(high, "brands").map((b) => b.name), ["Zeta Glace"]);
assert.match(highManifest.name, /high confidence/);
assert.equal(fs.readFileSync(path.join(high, "nutrition.csv"), "utf8").trim().split("\n").length, 1, "CSV: header only");
fs.rmSync(out2, { recursive: true, force: true });
fs.rmSync(high, { recursive: true, force: true });

// ---------------------------------------------------------------------------------------------- Zomato / Google Shopping
// Rows read off Zomato menus and Google Shopping listings (as the Ibaco rows are) are proprietary and never exported,
// even when the same product also has an open source, and even if a row's stored licence says otherwise.
{
  const { isProprietaryUrl, licenseOf } = await import("../src/db/licenses.js");
  assert.ok(isProprietaryUrl("https://www.zomato.com/bangalore/ibaco-1/order"));
  assert.ok(isProprietaryUrl("https://www.google.com/shopping/product/123"));
  assert.ok(isProprietaryUrl("https://www.google.co.in/search?q=ibaco&tbm=shop"));
  assert.ok(!isProprietaryUrl("https://world.openfoodfacts.org/product/3000000000004"));
  assert.equal(licenseOf("openfoodfacts", "https://www.zomato.com/x"), "proprietary", "the URL wins over the source name");
  assert.equal(licenseOf("openfoodfacts", "https://world.openfoodfacts.org/product/1"), "ODbL-1.0");

  const { productId: zomatoId } = await ingest(store, { sourceName: "live-scan", url: "https://www.zomato.com/kochi/ibaco-menu",
    brand: { name: "Ibaco" }, product: { productName: "Ibaco Tender Coconut Menu Scoop", price: 120, currency: "INR" } });
  const { productId: shopId } = await ingest(store, { sourceName: "live-scan", url: "https://www.google.com/shopping/product/987",
    brand: { name: "Ibaco" }, product: { productName: "Ibaco Belgian Chocolate Tub", size: "500 ml", sizeMl: 500, price: 399, currency: "INR" } });
  // An open product that also got a Zomato row, and one whose Zomato row was mislabelled ODbL.
  const { productId: bothId } = await ingest(store, offRec("3000000000059", "Zeta Glace Pistache"));
  const { productId: sameId } = await ingest(store, { sourceName: "live-scan", url: "https://www.zomato.com/x/zeta-menu", brand: { name: "Zeta Glace" },
    product: { productName: "Zeta Glace Pistache", barcode: "3000000000059", price: 150, currency: "INR" } });
  assert.equal(sameId, bothId, "the Zomato row lands on the same product");
  const { productId: mislabelledId } = await ingest(store, offRec("3000000000066", "Zeta Glace Noisette"));
  await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name, license) VALUES ('product', ${mislabelledId}, 'https://www.zomato.com/y/zeta', 'openfoodfacts', 'ODbL-1.0')`);
  const lic = (await db.execute(sql`SELECT entity_id, license FROM sources WHERE entity_type = 'product' AND entity_id IN (${zomatoId}, ${shopId}, ${bothId}) AND (url LIKE '%zomato%' OR url LIKE '%google%')`)).rows;
  assert.ok(lic.length >= 3 && lic.every((r) => r.license === "proprietary"), "Zomato and Google Shopping rows are stored as proprietary");

  const out3 = fs.mkdtempSync(path.join(os.tmpdir(), "open-export-prop-"));
  await exportOpen(db, out3, { formats: ["json", "csv"] });
  const ids = new Set(readFrom(out3, "products").map((x) => x.id));
  for (const bad of [zomatoId, shopId, bothId, mislabelledId]) assert.ok(!ids.has(bad), `product ${bad} with a Zomato / Google Shopping source is exported`);
  assert.ok(ids.has(openId), "open products are still exported");
  for (const file of fs.readdirSync(out3)) {
    const bytes = fs.readFileSync(path.join(out3, file));
    const text = (file.endsWith(".gz") ? zlib.gunzipSync(bytes) : bytes).toString("utf8");
    assert.ok(!/zomato\.com|google\.com\/shopping|Ibaco|Pistache|Noisette/.test(text), `${file} leaks a Zomato / Google Shopping row`);
  }
  fs.rmSync(out3, { recursive: true, force: true });
}

await handle.close();
console.log("Open export checks passed.");
