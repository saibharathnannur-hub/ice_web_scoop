// Compare: the ranking (no guessed values, weights change the order), the shareable URL, ingredient categories,
// pack sizes, currency conversion, and that hidden (unverified) rows never enter a comparison.
//   node test/compare.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { sql } from "drizzle-orm";
import { openDb } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { parseItems, packSize, compareItems, MAX_ITEMS } from "../src/db/compareData.js";
import { ingredientCategory, productRatios } from "../src/db/ingredientCategories.js";
import { mergeRates, staticInrRates, toInr } from "../src/fx.js";
import { flavourCandidates, brandPageUrl, findFlavourBrandPages } from "../src/flavourWeb.js";

// The page's compare-core.js, loaded the way a browser would (a classic script attaching to window).
const sandbox = { URLSearchParams };
sandbox.window = sandbox;
vm.runInNewContext(fs.readFileSync(new URL("../public/compare-core.js", import.meta.url), "utf8"), sandbox);
const C = sandbox.CompareCore;
assert.ok(C, "compare-core.js sets window.CompareCore");
const plain = (x) => JSON.parse(JSON.stringify(x)); // across the vm boundary

// ---------------------------------------------------------------------------------------------- URL round-trip
assert.equal(C.itemKey({ type: "brand", id: 12 }), "b:12");
assert.equal(C.itemKey({ type: "flavour", name: "  Kesar   Pista " }), "f:kesar pista");
assert.equal(C.itemKey({ type: "product", id: "abc" }), null, "ids are positive integers");
assert.equal(C.itemKey({ type: "nope", id: 1 }), null);
{
  const keys = ["b:12", "c:5", "p:77", "f:kesar pista", "f:rocky road & co"];
  const weights = { quality: 50, value: 0, health: 25, popularity: 10, range: 15 };
  const query = C.buildCompareQuery(keys, weights);
  const back = C.parseCompareQuery(`https://example.com/database.html?q=amul&${query}#company=3`);
  assert.deepEqual(plain(back.keys), keys, "items survive the URL");
  assert.deepEqual(plain(back.weights), weights, "weights survive the URL");
  // Default weights are left out of the link; junk and duplicates are dropped.
  assert.ok(!C.buildCompareQuery(keys, C.DEFAULT_WEIGHTS).includes("w="));
  assert.deepEqual(plain(C.parseCompareQuery("?compare=b:1,b:1,x:9,p:-3,f:a,c:2").keys), ["b:1", "c:2"]);
  assert.deepEqual(plain(C.parseCompareQuery("?compare=b:1").weights), plain(C.DEFAULT_WEIGHTS));
  assert.deepEqual(plain(C.decodeWeights("quality:250,value:-4,health:x,bogus:7")), { ...plain(C.DEFAULT_WEIGHTS), quality: 100, value: 0 });
  // The server reads the same keys.
  assert.deepEqual(parseItems("b:12,c:5,p:77,f:kesar pista").map((i) => i.key), ["b:12", "c:5", "p:77", "f:kesar pista"]);
  assert.equal(parseItems(Array.from({ length: 40 }, (_, i) => `b:${i + 1}`).join(",")).length, MAX_ITEMS);
}
assert.deepEqual(plain(C.groupItems([{ type: "flavour" }, { type: "brand" }, { type: "brand" }]).map((g) => [g.type, g.items.length])), [["brand", 2], ["flavour", 1]]);

// ---------------------------------------------------------------------------------------------- scoring
const ratios = (dairy, vegFat, stabilisers) => ({ ratios: { dairy, milkFat: 0, vegFat, sugar: 20, cocoa: 0, fruit: 0, nuts: 0, stabilisers, other: 80 - dairy - vegFat - stabilisers }, kind: "declared", confidence: "high", products: 3 });
const brand = (key, { ing = null, price = null, sugar = null, satFat = null, zomato = null, flavours = null } = {}) => ({
  key, type: "brand", name: key,
  ingredients: ing,
  price: price == null ? null : { inrPer100: price, original: [] },
  nutrition: sugar == null && satFat == null ? null : { sugar, satFat },
  popularity: zomato ? { zomato, countries: 1 } : null,
  range: { flavours, countries: null },
});
const premium = brand("b:1", { ing: ratios(40, 0, 0.5), price: 90, sugar: 20, satFat: 9, flavours: 20 });
const budget = brand("b:2", { ing: ratios(15, 10, 1.5), price: 25, sugar: 24, satFat: 6, flavours: 30 });
const byKey = (scores) => Object.fromEntries(plain(scores).map((s) => [s.key, s]));

{
  // Weights change the order.
  const quality = byKey(C.scoreItems([premium, budget], { quality: 100, value: 0, health: 0, popularity: 0, range: 0 }));
  // One pillar with data is not enough to rank (needs two), so weight two pillars.
  const q2 = byKey(C.scoreItems([premium, budget], { quality: 80, value: 20, health: 0, popularity: 0, range: 0 }));
  const v2 = byKey(C.scoreItems([premium, budget], { quality: 20, value: 80, health: 0, popularity: 0, range: 0 }));
  assert.equal(quality["b:1"].ranked, false, "one pillar alone never ranks");
  assert.equal(q2["b:1"].rank, 1, "quality-heavy: the dairy-rich brand first");
  assert.equal(q2["b:2"].rank, 2);
  assert.equal(v2["b:2"].rank, 1, "value-heavy: the cheap brand first");
  assert.equal(v2["b:1"].rank, 2);
  assert.match(q2["b:1"].reason, /^ranks 1st of 2: .*highest milk solids/);
  assert.match(v2["b:2"].reason, /lowest price/);
  // Moving one slider moves the score in the right direction.
  const t = (w) => byKey(C.scoreItems([premium, budget], w))["b:1"].total;
  assert.ok(t({ ...plain(C.DEFAULT_WEIGHTS), quality: 90 }) > t({ ...plain(C.DEFAULT_WEIGHTS), quality: 10 }));
}

{
  // Missing data is "no data", never a 0: the cheap brand without a price is not scored as cheapest or dearest.
  const noPrice = brand("b:3", { ing: ratios(30, 2, 1), sugar: 22, satFat: 7, flavours: 25 });
  const s = byKey(C.scoreItems([premium, budget, noPrice], C.DEFAULT_WEIGHTS));
  assert.equal(s["b:3"].pillars.value.score, null, "no price -> value is null, not 0 or 100");
  assert.ok(s["b:3"].ranked, "the rest of its data still ranks it");
  assert.deepEqual(s["b:3"].missing, ["value", "popularity"]);
  assert.match(s["b:3"].reason, /no data for value, popularity/);
  // Its total is the weighted mean over pillars WITH data: adding a price that is worst can only lower it.
  const withWorstPrice = byKey(C.scoreItems([premium, budget, { ...noPrice, price: { inrPer100: 500, original: [] } }], C.DEFAULT_WEIGHTS));
  assert.ok(withWorstPrice["b:3"].total < s["b:3"].total);
  // The other two keep their price scores from the brands that have prices only.
  assert.equal(s["b:2"].pillars.value.score, 100);
  assert.equal(s["b:1"].pillars.value.score, 0);
}

{
  // Too little data: not ranked, no score, and the reason says what's missing.
  const empty = brand("b:4");
  const priceOnly = brand("b:5", { price: 40 });
  const s = byKey(C.scoreItems([premium, budget, empty, priceOnly], C.DEFAULT_WEIGHTS));
  assert.equal(s["b:4"].ranked, false);
  assert.equal(s["b:4"].total, null);
  assert.equal(s["b:4"].rank, null);
  assert.match(s["b:4"].reason, /^not ranked: no data for quality, value, health, popularity, range$/);
  assert.equal(s["b:5"].ranked, false, "one pillar (20% of the weight) is too little");
  assert.deepEqual([s["b:1"].rank, s["b:2"].rank].sort(), [1, 2], "ranks are 1..N over ranked items only");
  // A missing item (not found / hidden) is left out of the scores entirely.
  assert.equal(plain(C.scoreItems([premium, { key: "b:9", type: "brand", missing: true }], C.DEFAULT_WEIGHTS)).length, 1);
}

{
  // All equal -> the middle, not best or worst; and a zero weight drops the pillar.
  const twin = { ...premium, key: "b:6", name: "b:6" };
  const s = byKey(C.scoreItems([premium, twin], C.DEFAULT_WEIGHTS));
  assert.equal(s["b:1"].pillars.value.score, 50);
  assert.equal(s["b:1"].total, s["b:6"].total);
  const z = byKey(C.scoreItems([premium, budget], { quality: 50, value: 0, health: 50, popularity: 0, range: 0 }));
  assert.ok(!z["b:1"].missing.includes("value"), "a pillar weighted 0 is not 'missing'");
}

{
  // CSV: no data stays empty (never 0), text is quoted.
  const csv = C.toCsv([premium, { ...brand("b:7"), name: 'Say "cheese", please' }], C.DEFAULT_WEIGHTS, { date: "2026-12-10", source: "ECB" });
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 3);
  const head = lines[0].split(",");
  const row = lines[2].match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, ""));
  assert.equal(row[head.indexOf("name")], '"Say ""cheese"", please"');
  assert.equal(row[head.indexOf("price_inr_per_100")], "");
  assert.equal(row[head.indexOf("rank")], "not ranked");
  assert.equal(row[head.indexOf("fx_date")], "2026-12-10");
}

// ---------------------------------------------------------------------------------------------- categories, sizes, FX
assert.equal(ingredientCategory("Skimmed milk powder"), "dairy");
assert.equal(ingredientCategory("Cream"), "dairy", "cream counts as milk solids");
assert.equal(ingredientCategory("Anhydrous milk fat"), "milkFat");
assert.equal(ingredientCategory("Huile de coco"), "vegFat");
assert.equal(ingredientCategory("Cocoa powder"), "cocoa");
assert.equal(ingredientCategory("Guar gum (E412)"), "stabilisers");
assert.equal(ingredientCategory("Pistachio"), "nuts");
assert.equal(ingredientCategory("Water"), "other");
assert.equal(productRatios([{ name: "Milk", percent: 30 }]), null, "less than 60 % of the recipe known: no ratios, not a guess");
{
  const r = productRatios([
    { name: "Milk", percent: 60, percentKind: "declared" }, { name: "Sugar", percent: 15, percentKind: "declared" }, { name: "Palm oil", percent: 8, percentKind: "estimated" },
  ]);
  assert.equal(r.kind, "mixed");
  assert.equal(r.ratios.dairy, 60);
  assert.equal(r.ratios.vegFat, 8);
  assert.equal(Math.round(Object.values(r.ratios).reduce((s, v) => s + v, 0)), 100, "the unknown rest is 'other'");
}
assert.equal(packSize({ size: "600 gms" }), 600);
assert.equal(packSize({ size: "1 Ltr" }), 1000);
assert.equal(packSize({ size: "Family pack" }), null);
{
  const fx = mergeRates({ date: "2026-12-09", source: "ECB", rates: { USD: 85 } }); // rupees per unit
  assert.equal(fx.perCurrency.USD.date, "2026-12-09");
  assert.equal(toInr(2, "USD", fx), 170);
  assert.equal(fx.perCurrency.VND.source, "fixed table (late 2026)", "currencies the ECB lacks come from the dated fixed table");
  assert.equal(toInr(100, "INR", fx), 100);
  assert.equal(toInr(5, "XYZ", fx), null, "an unknown currency is no data, not a 0");
  assert.ok(staticInrRates().EUR > 50);
}

// ---------------------------------------------------------------------------------------------- flavour web search
assert.equal(brandPageUrl("https://www.zomato.com/x"), null);
assert.equal(brandPageUrl("https://naturals.example/flavours#sitaphal"), "https://naturals.example/flavours");
{
  const results = [
    { url: "https://naturals.example/flavours", title: "Our flavours", content: "Sitaphal, Tender coconut" },
    { url: "https://naturals.example/about", title: "About", content: "Sitaphal season" }, // same site
    { url: "https://swiggy.com/x", title: "Sitaphal ice cream", content: "" }, // marketplace
    { url: "https://blog.example/recipe", title: "Mango kulfi recipe", content: "no custard apple here" }, // doesn't mention it
  ];
  assert.deepEqual(flavourCandidates(results, "sitaphal").map((c) => c.url), ["https://naturals.example/flavours"]);
  const found = await findFlavourBrandPages("sitaphal", {
    search: async () => results,
    pick: async (_f, cands) => [{ brand: "Naturals", url: cands[0].url }],
  });
  assert.deepEqual(found.picks, [{ brand: "Naturals", url: "https://naturals.example/flavours" }]);
}

// ---------------------------------------------------------------------------------------------- compareItems on a database
const handle = await openDb({ mode: "pglite", memory: true });
await migrateDb(handle);
const { db } = handle;
const store = new Store(db);
const kp = { name: "Kesar Pista", normalizedName: "kesar pista", family: "Kesar Pista", verified: true, baseType: "dairy" };
const add = (brandName, name, price, extra = {}) =>
  ingest(store, {
    sourceName: "brandsites", url: `https://${brandName.toLowerCase().replace(/\W/g, "")}.example/${encodeURIComponent(name)}`,
    brand: { name: brandName, country: "India" },
    product: { productName: name, size: "500 ml", sizeMl: 500, price, currency: "INR", ...extra },
    flavour: kp,
  });
const a1 = await add("Alpha Creamery", "Alpha Kesar Pista", 250);
const a2 = await add("Alpha Creamery", "Alpha Kesar Pista Family", 400, { size: "1 L", sizeMl: 1000 });
const hiddenRow = await add("Alpha Creamery", "Alpha Kesar Pista Gold", 5000);
await db.execute(sql`UPDATE products SET status = 'unverified' WHERE id = ${hiddenRow.productId}`);
const hiddenBrand = await add("Ghost Gelato", "Ghost Kesar Pista", 100);
await db.execute(sql`UPDATE brands SET status = 'unverified' WHERE id = ${hiddenBrand.brandIds[0]}`);
await db.execute(sql`UPDATE products SET status = 'unverified' WHERE brand_id = ${hiddenBrand.brandIds[0]}`);

const fx = mergeRates(null); // the fixed table, no network
const res = await compareItems(db, parseItems(`b:${a1.brandIds[0]},b:${hiddenBrand.brandIds[0]},p:${hiddenRow.productId},p:${a1.productId},f:kesar pista`), { fx });
const item = (key) => res.items.find((i) => i.key === key);
const alpha = item(`b:${a1.brandIds[0]}`);
assert.equal(alpha.products, 2, "the unverified product is not counted");
assert.equal(alpha.price.inrPer100, 45, "median of ₹50 and ₹40 per 100 ml; the hidden ₹1,000/100 ml row is left out");
assert.equal(alpha.ingredients, null, "no ingredient percentages: no data, not zeros");
assert.equal(alpha.nutrition, null);
assert.ok(item(`b:${hiddenBrand.brandIds[0]}`).missing, "a hidden brand is never compared");
assert.ok(item(`p:${hiddenRow.productId}`).missing, "a hidden product is never compared");
assert.equal(item(`p:${a1.productId}`).price.inrPer100, 50);
const flav = item("f:kesar pista");
assert.equal(flav.range.brands, 1, "the hidden brand doesn't make the flavour");
assert.deepEqual(flav.brands.map((b) => b.name), ["Alpha Creamery"]);
assert.equal(res.fx.date, fx.date);
void a2;

await handle.close?.();
console.log("Compare checks passed.");
