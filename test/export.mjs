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
await handle.close();
console.log("Open export checks passed.");
