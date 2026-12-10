// Compare integrity: the ranking (verified values only, nothing imputed, weights change the order), the shareable URL,
// the metric rules (minimum n, per-unit prices, declared vs estimated, none-listed bias), the ingredient mapping,
// charts equal to tables, and that hidden or flagged rows never enter a comparison.
//   node test/compare.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { sql } from "drizzle-orm";
import { openDb } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { parseItems, parsePack, compareItems, compareSources, buildMetric, productContributions, zomatoContributions, MAX_ITEMS, MIN_N } from "../src/db/compareData.js";
import { ingredientCategory, categoryShares, mappingTable, labelFacts } from "../src/db/ingredientCategories.js";
import { mergeRates, staticInrRates, toInr } from "../src/fx.js";
import { flavourCandidates, brandPageUrl, findFlavourBrandPages } from "../src/flavourWeb.js";
import { checkPanel } from "../src/compareCheck.js";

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
assert.equal(C.itemKey({ type: "product", id: "abc" }), null);
{
  const keys = ["b:12", "c:5", "p:77", "f:kesar pista", "f:rocky road & co"];
  const weights = { quality: 50, value: 0, health: 25, popularity: 10, range: 15 };
  const query = C.buildCompareQuery(keys, weights, { off: ["zomato_rating", "price"], mode: "all" });
  const back = plain(C.parseCompareQuery(`https://example.com/database.html?q=amul&${query}#company=3`));
  assert.deepEqual(back.keys, keys, "items survive the URL");
  assert.deepEqual(back.weights, weights, "weights survive the URL");
  assert.deepEqual(back.off, ["zomato_rating", "price"], "unticked fields survive the URL");
  assert.equal(back.mode, "all", "the estimated view survives the URL");
  const plainQ = C.buildCompareQuery(keys, C.DEFAULT_WEIGHTS);
  assert.ok(!/[?&]?(w|x|m)=/.test(plainQ.replace(/^compare=[^&]*/, "")), "defaults are left out of the link");
  assert.equal(C.parseCompareQuery(`?${plainQ}`).mode, "verified", "verified is the default view");
  assert.deepEqual(plain(C.parseCompareQuery("?compare=b:1,b:1,x:9,p:-3,f:a,c:2&x=bogus,price").keys), ["b:1", "c:2"]);
  assert.deepEqual(plain(C.parseCompareQuery("?compare=b:1&x=bogus,price").off), ["price"]);
  assert.deepEqual(plain(C.decodeWeights("quality:250,value:-4,health:x,bogus:7")), { ...plain(C.DEFAULT_WEIGHTS), quality: 100, value: 0 });
  assert.deepEqual(parseItems("b:12,c:5,p:77,f:kesar pista").map((i) => i.key), ["b:12", "c:5", "p:77", "f:kesar pista"], "the server reads the same keys");
  assert.equal(parseItems(Array.from({ length: 40 }, (_, i) => `b:${i + 1}`).join(",")).length, MAX_ITEMS);
}

// ---------------------------------------------------------------------------------------------- metric rules
const contrib = (pid, value, extra = {}) => ({ pid, product: `P${pid}`, value, source: "openfoodfacts", url: `https://x/${pid}`, extraction: "api", fetched: "2026-12-01", confidence: "high", kind: null, ...extra });
{
  // Every source carries its licence; Zomato, Google Shopping (the Ibaco rows) and live scans are proprietary.
  const m = buildMetric("price_100ml", [
    contrib(1, 20),
    contrib(2, 24, { source: "live-scan", url: "https://www.google.com/shopping/product/1" }),
    contrib(3, 30, { source: "live-scan", url: "https://www.zomato.com/kochi/ibaco/order" }),
    contrib(4, 31, { source: "openfoodfacts", url: "https://www.zomato.com/x", license: "ODbL-1.0" }),
    contrib(5, 22, { source: "usda" }),
  ]);
  assert.deepEqual(m.sources.map((s) => s.license), ["ODbL-1.0", "proprietary", "proprietary", "proprietary", "public-domain"]);
  const pop = C.sourcesHtml(plain(m), { name: "Ibaco", field: "price_100ml" });
  assert.equal((pop.match(/data-license="proprietary"/g) || []).length, 3, "the popover labels each proprietary source");
  assert.match(pop, /proprietary \(not in the open dataset\)/);
  assert.match(C.sourcesCsv("b:1", "price_100ml", "verified", plain(m)).split("\n")[0], /,license,/);
  const z = zomatoContributions([{ name: "Ibaco", key: "ibaco" }], [{ name: "Ibaco", key: "ibaco", city: "Kochi", url: "https://www.zomato.com/kochi/ibaco", rating: 4.1, reviews: 90, fetched: "2026-12-01" }]);
  assert.equal(buildMetric("zomato_rating", z.zomato_rating).sources[0].license, "proprietary");
}
{
  const two = buildMetric("sugar_100g", [contrib(1, 20), contrib(2, 30)]);
  assert.equal(two.status, "insufficient");
  assert.equal(two.value, null, "below the minimum n there is no number");
  assert.equal(two.n, 2);
  const three = buildMetric("sugar_100g", [contrib(1, 20), contrib(2, 30), contrib(3, 22)]);
  assert.deepEqual([three.status, three.value, three.n, three.min, three.max], ["ok", 22, 3, 20, 30], "median with n and range");
  assert.equal(MIN_N, 3);
  const one = buildMetric("sugar_100g", [contrib(1, 20)], { single: true });
  assert.deepEqual([one.status, one.value, one.n], ["ok", 20, 1], "a single product shows its own value");
  const none = buildMetric("sugar_100g", []);
  assert.deepEqual([none.status, none.value], ["no_data", null], "no data is null, not 0");
  // Group shares: "none listed" zeros (e.g. sorbets for dairy) don't drag a brand's median.
  const withNone = buildMetric("ing_dairy", [contrib(1, 0, { none: true }), contrib(2, 0, { none: true }), contrib(3, 0, { none: true }), contrib(4, 40), contrib(5, 50), contrib(6, 44)]);
  assert.deepEqual([withNone.value, withNone.n], [44, 3]);
  assert.equal(buildMetric("ing_notStated", [contrib(1, 10), contrib(2, 20), contrib(3, 30)]).status, "no_data", "not-stated is a product-level field");
  const share = buildMetric("vegfat_listed", [contrib(1, 100), contrib(2, 0), contrib(3, 0), contrib(4, 100)]);
  assert.equal(share.value, 50, "share of products listing vegetable fat");
  assert.equal(buildMetric("sugar_100g", [contrib(1, 20), contrib(2, 30), contrib(3, 22, { confidence: "medium", kind: "estimated" })]).kind, "estimated");
}

// ---------------------------------------------------------------------------------------------- ingredient mapping
assert.equal(ingredientCategory("Skimmed milk powder"), "dairy");
assert.equal(ingredientCategory("Cream"), "dairy");
assert.equal(ingredientCategory("Anhydrous milk fat"), "milkFat");
assert.equal(ingredientCategory("Huile de coco"), "vegFat");
assert.equal(ingredientCategory("arôme naturel de BEURRE"), "other", "a butter flavouring is a flavouring, not milk fat");
assert.equal(ingredientCategory("acide lactique"), "other", "lactic acid is an acid, not dairy");
assert.equal(ingredientCategory("jaune d'œuf"), "other");
assert.equal(ingredientCategory("Cocoa powder"), "cocoa");
assert.equal(ingredientCategory("Guar gum (E412)"), "stabilisers");
assert.equal(ingredientCategory("Pistachio"), "nuts");
assert.equal(ingredientCategory("Water"), "other");
assert.equal(ingredientCategory("Zorblex 7"), "unmapped", "no rule matched: shown as unmapped, never folded into a group");
assert.ok(mappingTable().length >= 10 && mappingTable().every((r) => r.pattern && r.category));
{
  const rows = (list) => list.map(([name, percent, percentKind, usable = true]) => ({ name, percent, percentKind, usable }));
  const s = categoryShares(rows([["Milk", 60, "declared"], ["Cream", 10, "estimated", false], ["Sugar", 15, "declared"], ["Zorblex", 2, "declared"]]));
  assert.equal(s.shares.dairy, null, "a group with one unusable percentage has no share");
  assert.equal(s.shares.sugar, 15);
  assert.equal(s.shares.vegFat, 0, "not on the label: 0, none listed");
  assert.equal(s.kinds.vegFat, "none");
  assert.equal(s.shares.unmapped, 2);
  assert.equal(s.notStated, 83, "100 − the groups that are known");
  assert.equal(categoryShares(rows([["Milk", 80, "declared"], ["Sugar", 30, "declared"]])), null, "over 100 % is inconsistent: no shares");
  assert.equal(categoryShares([]), null, "no ingredient list: no shares (not zeros)");
}

// ---------------------------------------------------------------------------------------------- pack sizes, FX
assert.deepEqual(plain(parsePack("600 gms")), { quantity: 600, unit: "g" });
assert.deepEqual(plain(parsePack("1 Ltr")), { quantity: 1000, unit: "ml" });
assert.deepEqual(plain(parsePack("2 x 90 ml")), { quantity: 180, unit: "ml" });
assert.equal(parsePack("16 oz"), null, "ounces can't be told apart (weight or fluid): no size");
assert.equal(parsePack("Family pack"), null);
const fx = mergeRates({ date: "2026-12-09", source: "ECB", rates: { USD: 85, EUR: 90 } }); // rupees per unit
assert.equal(toInr(2, "USD", fx), 170);
assert.equal(fx.perCurrency.VND.source, "fixed table (late 2026)", "a currency the ECB lacks uses the dated fixed table");
assert.equal(toInr(5, "XYZ", fx), null, "an unknown currency is no data, not a 0");
assert.ok(staticInrRates().EUR > 50);

// ---------------------------------------------------------------------------------------------- per-product contributions
{
  const product = (over = {}) => ({ id: 1, product_name: "Test", brand: "B", brand_id: 1, extraction: "api", status: "ok", quality_flags: [], countries: ["France"], ...over });
  const fact = (over = {}) => ({ sources: [{ url: "https://off/1", source: "openfoodfacts", fetched: "2026-11-01" }], ingredients: [], nutrition: null, prices: [], ...over });
  const fields = (r) => r.contributions.map((c) => c.field);
  // Prices: unit and quantity required, flagged rows never, the currency must be stated.
  const prices = [
    { price: "4.00", currency: "EUR", quantity: 500, unit: "ml", date: "2026-11-30", source_name: "openprices", source_url: "https://op/1", extraction: "api", quality_flags: [] },
    { price: "4.00", currency: "EUR", quantity: null, unit: null, date: "2026-11-30", source_name: "openprices", source_url: "https://op/2", extraction: "api", quality_flags: [] },
    { price: "900.00", currency: "EUR", quantity: 500, unit: "g", date: "2026-11-30", source_name: "openprices", source_url: "https://op/3", extraction: "api", quality_flags: ["price_out_of_range"] },
  ];
  const r = productContributions(product(), fact({ prices }), fx);
  const p = r.contributions.filter((c) => c.field.startsWith("price_"));
  assert.deepEqual(p.map((c) => c.field), ["price_100ml"], "no unit -> no price; a flagged price is never used");
  assert.equal(p[0].value, 72, "4 EUR / 500 ml = 0.8 EUR per 100 ml × ₹90");
  assert.equal(p[0].price.rate, 90);
  assert.equal(p[0].url, "https://op/1", "each price keeps its own source");
  // A shelf price stored with the product's pack size counts only when the product's size text says the same.
  const borrowedPrice = (size) => productContributions(product({ quantity: 500, quantity_unit: "ml", size }), fact({ prices: [prices[0]] }), fx).contributions;
  assert.ok(!borrowedPrice("9 FL OZ/500 ml").some((c) => c.field.startsWith("price_")), "an ounce / contradictory size text: no price per 100 ml");
  assert.ok(borrowedPrice("9 FL OZ/500 ml").some((c) => c.field.startsWith("_price pack size")), "and the left-out price is counted");
  assert.ok(!borrowedPrice("1 L").some((c) => c.field.startsWith("price_")), "a size text that disagrees: no price");
  const okBorrowed = borrowedPrice("500 ml").find((c) => c.field === "price_100ml");
  assert.equal(okBorrowed.value, 72);
  assert.match(okBorrowed.note, /pack size 500 ml from the product/, "the popover says where the pack size came from");
  const noCurrency = productContributions(product({ price: "250", currency: null, size: "500 ml" }), fact(), fx);
  assert.ok(!fields(noCurrency).some((f) => f.startsWith("price_")), "a price without a stated currency is not guessed");
  const listed = productContributions(product({ price: "250", currency: "INR", size: "600 gms", extraction: "structured" }), fact(), fx);
  const lp = listed.contributions.find((c) => c.field === "price_100g");
  assert.equal(Math.round(lp.value * 100) / 100, 41.67);
  assert.equal(lp.confidence, "medium", "a pack size read from the text is medium confidence");
  // Nutrition: per 100 g and per 100 ml are different fields; a flagged row is never used.
  const nut = productContributions(product(), fact({ nutrition: { per: "100ml", energy_kcal: 200, sugars: 20, fat: 10, saturated_fat: 7, proteins: 3, source_name: "openfoodfacts", extraction: "api", quality_flags: [] } }), fx);
  assert.ok(fields(nut).includes("sugar_100ml") && !fields(nut).includes("sugar_100g"));
  const flagged = productContributions(product(), fact({ nutrition: { per: "100g", sugars: 20, source_name: "openfoodfacts", extraction: "api", quality_flags: ["kcal_mismatch"] } }), fx);
  assert.ok(!fields(flagged).some((f) => f.startsWith("sugar_")), "a plausibility-flagged nutrition row is never used");
  // Ingredients: the verified view uses declared percentages only; the "all" view adds estimates, marked.
  const ing = [
    { rank: 1, name: "Milk", percent: 60, percentKind: "declared", source: "openfoodfacts", extraction: "api" },
    { rank: 2, name: "Sugar", percent: 18, percentKind: "estimated", source: "openfoodfacts", extraction: "api" },
    { rank: 3, name: "Guar gum", percent: 0.5, percentKind: "estimated", source: "openfoodfacts", extraction: "api" },
  ];
  const ic = productContributions(product(), fact({ ingredients: ing }), fx).contributions;
  const at = (mode, f) => ic.find((c) => c.mode === mode && c.field === f);
  assert.equal(at("verified", "ing_dairy").value, 60);
  assert.equal(at("verified", "ing_dairy").kind, "declared");
  assert.equal(at("verified", "ing_sugar"), undefined, "an estimated % is not used in the verified view");
  assert.equal(at("all", "ing_sugar").value, 18);
  assert.equal(at("all", "ing_sugar").kind, "estimated");
  assert.equal(at("all", "ing_sugar").confidence, "medium", "an estimate is never high confidence");
  assert.equal(at("verified", "vegfat_listed").value, 0);
  assert.equal(at("verified", "additives").value, 1);
  assert.equal(at("all", "ing_stabilisers"), undefined, "an estimate below 2 % (shown by the source as “< 2 %”) is never used: the group is not stated");
  // Vegetable fat and additives read the whole label, compound ingredients included.
  const lc = productContributions(product({ ingredients_text: "Cream, chocolate coating (sugar, coconut oil, emulsifier: soya lecithin), stabilisers (E412, E410), E412. May contain nuts." }), fact({ ingredients: ing }), fx).contributions;
  const lat = (f) => lc.find((c) => c.mode === "verified" && c.field === f);
  assert.equal(lat("vegfat_listed").value, 100, "coconut oil inside the chocolate coating counts");
  assert.equal(lat("additives").value, 3, "lecithin, E412, E410: the class names with members don't count, E412 printed twice counts once");
  assert.deepEqual(labelFacts("Milk, sugar, stabiliser, vanilla").stabilisers, ["stabiliser"], "a bare class name is one additive");
  const usdaText = productContributions(product({ ingredients_text: "Milk, guar gum, carrageenan", ingredients_source: "usda" }),
    fact({ ingredients: ing, sources: [{ url: "https://off/1", source: "openfoodfacts", fetched: "2026-11-01" }, { url: "https://fdc/1", source: "usda", fetched: "2026-10-29" }] }), fx).contributions;
  assert.equal(usdaText.find((c) => c.mode === "verified" && c.field === "additives").url, "https://fdc/1", "the count cites the source its label text came from");
  assert.deepEqual(labelFacts("Kokosnussöl, Emulgator: E 471, Geliermittel: Pektin. Für Allergene siehe fettgedruckte Zutaten.").stabilisers, ["E471", "Pektin"], "German class words and names");
  assert.equal(ingredientCategory("huile de noix de coco"), "vegFat");
  assert.equal(ingredientCategory("lécithine de soja"), "stabilisers");
  assert.deepEqual(labelFacts("Milk solids, sugar, emulsifier (471) and stabilizers (407, 466), colour (102), acidity regulator (330)").stabilisers, ["E471", "E407", "E466"],
    "bare INS numbers under a class name are additives; colours and acids are not emulsifiers / stabilisers");
  // A model-read product without grounding evidence is low confidence: no view uses it.
  assert.equal(productContributions(product({ extraction: "llm", evidence: null }), fact(), fx).confidence, "low");
}

// ---------------------------------------------------------------------------------------------- Zomato
{
  const outlets = [
    { name: "Nandini Ice Cream", key: "nandiniicecream", city: "Shimoga", url: "https://z/1", rating: 4, reviews: 22, fetched: "2026-12-08" },
    { name: "Nandini Cafe Moo", key: "nandinicafemoo", city: "Bangalore", url: "https://z/2", rating: 2.8, reviews: 10, fetched: "2026-12-08" },
    { name: "Other Place", key: "otherplace", url: "https://z/3", rating: 4.9, reviews: 1000, fetched: "2026-12-08" },
  ];
  const z = zomatoContributions([{ name: "Nandini", key: "nandini" }], outlets);
  assert.deepEqual(z.zomato_outlets.map((c) => [c.url, c.confidence]), [["https://z/1", "high"], ["https://z/2", "medium"]], "exact name high, prefix medium, others not matched");
  assert.ok(z.zomato_rating.every((c) => /outlet-level/.test(c.source) && c.fetched), "labelled outlet-level and proprietary, with the read date");
  assert.equal(buildMetric("zomato_rating", z.zomato_rating).status, "insufficient", "two outlets are below the minimum");
}

// ---------------------------------------------------------------------------------------------- ranking
const metric = (field, value, n = 5) => ({ field, status: value == null ? "no_data" : "ok", value, n, agg: "median", min: value, max: value, sources: [], sourcesTotal: 0 });
const brandItem = (key, vals, allVals = {}) => {
  const metrics = (v) => Object.fromEntries(Object.keys(C.FIELD).map((f) => [f, v[f] != null ? (typeof v[f] === "object" ? v[f] : metric(f, v[f])) : metric(f, null)]));
  return { key, type: "brand", name: key, views: { verified: { metrics: metrics(vals) }, all: { metrics: metrics({ ...vals, ...allVals }) } } };
};
const byKey = (s) => Object.fromEntries(plain(s.items).map((r) => [r.key, r]));
const premium = brandItem("b:1", { milk_pct: 60, vegfat_listed: 0, additives: 1, price_100g: 90, sugar_100g: 20, satfat_100g: 9, countries: 10, flavours: 20 });
const budget = brandItem("b:2", { milk_pct: 30, vegfat_listed: 80, additives: 4, price_100g: 25, sugar_100g: 24, satfat_100g: 6, countries: 2, flavours: 30 });
const noZomato = { off: ["zomato_rating", "zomato_outlets"] };
{
  const q = byKey(C.scoreItems([premium, budget], { quality: 80, value: 20, health: 0, popularity: 0, range: 0 }, noZomato));
  const v = byKey(C.scoreItems([premium, budget], { quality: 20, value: 80, health: 0, popularity: 0, range: 0 }, noZomato));
  assert.equal(q["b:1"].rank, 1, "quality-heavy: the dairy-rich brand first");
  assert.equal(q["b:2"].rank, 2);
  assert.equal(v["b:2"].rank, 1, "value-heavy: the cheap brand first");
  assert.equal(v["b:1"].rank, 2);
  assert.match(q["b:1"].reason, /^ranks 1st of 2: .*highest milk solids/);
  // The formula is exact: score = Σ w·S / Σ w.
  const s = C.scoreItems([premium, budget], C.DEFAULT_WEIGHTS, noZomato);
  for (const r of plain(s.items)) {
    const expect = s.formula.pillars.reduce((a, p) => a + p.weight * r.pillars[p.id], 0) / s.formula.totalWeight;
    assert.equal(r.total, Math.round(expect * 10) / 10);
  }
  const t = (w) => byKey(C.scoreItems([premium, budget], w, noZomato))["b:1"].total;
  assert.ok(t({ ...plain(C.DEFAULT_WEIGHTS), quality: 90 }) > t({ ...plain(C.DEFAULT_WEIGHTS), quality: 10 }), "moving a slider moves the score the right way");
}
{
  // Strict mode: an item missing ANY weighted field is not ranked: no 0, no imputation, no partial score.
  const strict = { ...noZomato, strict: true };
  const noPrice = brandItem("b:3", { milk_pct: 55, vegfat_listed: 0, additives: 2, sugar_100g: 22, satfat_100g: 7, countries: 5, flavours: 25 });
  const s = byKey(C.scoreItems([premium, budget, noPrice], C.DEFAULT_WEIGHTS, strict));
  assert.equal(s["b:3"].ranked, false);
  assert.equal(s["b:3"].total, null);
  assert.equal(s["b:3"].rank, null);
  assert.match(s["b:3"].reason, /not ranked: price per 100 g has no verified data/);
  assert.deepEqual([s["b:1"].rank, s["b:2"].rank].sort(), [1, 2], "ranks are 1..N over ranked items only");
  const without = byKey(C.scoreItems([premium, budget], C.DEFAULT_WEIGHTS, strict));
  assert.equal(s["b:1"].total, without["b:1"].total, "an unranked item doesn't move the others' scores");
  const v0 = byKey(C.scoreItems([premium, budget, noPrice], { ...plain(C.DEFAULT_WEIGHTS), value: 0 }, strict));
  assert.equal(v0["b:3"].ranked, true, "weight 0 takes the field out");
  const ticked = byKey(C.scoreItems([premium, budget, noPrice], C.DEFAULT_WEIGHTS, { off: [...noZomato.off, "price"], strict: true }));
  assert.equal(ticked["b:3"].ranked, true, "unticking takes the field out");
  const thin = brandItem("b:4", { milk_pct: { ...metric("milk_pct", null), status: "insufficient", n: 2 }, vegfat_listed: 0, additives: 2, price_100g: 50, sugar_100g: 22, satfat_100g: 7, countries: 5, flavours: 25 });
  const st = byKey(C.scoreItems([premium, budget, thin], C.DEFAULT_WEIGHTS, strict));
  assert.equal(st["b:4"].ranked, false, "insufficient n counts as missing");
  assert.match(st["b:4"].reason, /too few verified products \(n=2\)/);
  const popW = { ...plain(C.DEFAULT_WEIGHTS), popularity: 15 };
  assert.ok(plain(C.scoreItems([premium, budget], popW, { strict: true }).items).every((r) => !r.ranked && /zomato/.test(r.reason)), "strict, Zomato weighted and missing: nobody ranked, and the reason says why");

  // Default mode: a field some item lacks is left out for the whole group (and listed), so everyone is ranked
  // on the same fields; the others' scores equal a comparison with that field unticked.
  const d = C.scoreItems([premium, budget, noPrice], C.DEFAULT_WEIGHTS);
  assert.ok(plain(d.items).every((r) => r.ranked), "default: every item ranked");
  assert.deepEqual(plain(d.formula.leftOut).map((x) => [x.field, x.lacking.map((l) => l.name)]), [["price_100g", ["b:3"]]], "the left-out field is listed with the item that lacks it");
  assert.deepEqual(plain(d.formula.unused).map((p) => p.id), ["value"], "a pillar with no field left drops out");
  assert.ok(!d.formula.pillars.some((p) => p.id === "value"));
  const same = C.scoreItems([premium, budget, noPrice], C.DEFAULT_WEIGHTS, { off: ["price"], strict: true });
  assert.deepEqual(plain(d.items).map((r) => r.total), plain(same.items).map((r) => r.total), "default = strict with the lacking fields unticked");
  assert.match(C.formulaText(d), /Left out of the score[\s\S]*Price per 100 g[\s\S]*b:3 \(no verified data\)/);
  const dThin = C.scoreItems([premium, budget, thin], C.DEFAULT_WEIGHTS);
  assert.ok(plain(dThin.items).every((r) => r.ranked));
  assert.match(C.formulaText(dThin), /b:4 \(n=2\)/, "insufficient n is named in the left-out list");
  assert.equal(C.DEFAULT_WEIGHTS.popularity, 0, "popularity is 0 by default");
  // Zomato data missing everywhere: popularity has no data, so its slider is disabled; with a weight it is unused.
  const zNone = [brandItem("b:8", { vegfat_listed: 10, additives: 2 }), brandItem("b:9", { vegfat_listed: 20, additives: 3 })];
  assert.deepEqual(plain(C.pillarsWithoutData(zNone)), ["value", "health", "popularity", "range"]);
  assert.ok(!plain(C.pillarsWithoutData([premium])).includes("popularity"), "countries count as popularity data");
  const zw = C.scoreItems(zNone, popW);
  assert.ok(plain(zw.items).every((r) => r.ranked) && plain(zw.formula.unused).some((p) => p.id === "popularity"));
  // Nothing left anywhere: nobody ranked, and the reason says why.
  const empty = C.scoreItems([brandItem("b:10", {}), brandItem("b:11", {})], C.DEFAULT_WEIGHTS);
  assert.ok(plain(empty.items).every((r) => !r.ranked && /no weighted field has verified data for every item/.test(r.reason)));
}
{
  // Amul, Havmor, Vadilal and Häagen-Dazs with the default weights: a ranked order. The fixtures are the verified
  // metrics these brands have on Neon (2026-12-11): no Zomato data, and price, milk % and (Havmor) nutrition too thin.
  const ins = (f, n) => ({ ...metric(f, null), status: "insufficient", n });
  const amul = brandItem("b:392", { milk_pct: ins("milk_pct", 1), vegfat_listed: 29, additives: 5, price_100g: ins("price_100g", 2), sugar_100g: 21.7, satfat_100g: 7.6, countries: 3, flavours: 27 });
  const havmor = brandItem("b:478", { vegfat_listed: 0, additives: 7, sugar_100g: ins("sugar_100g", 2), satfat_100g: ins("satfat_100g", 2), countries: 1, flavours: 8 });
  const vadilal = brandItem("b:600", { milk_pct: ins("milk_pct", 1), vegfat_listed: 50, additives: 5, sugar_100g: 24.4, satfat_100g: 9, countries: 2, flavours: 9 });
  const hd = brandItem("b:47", { milk_pct: ins("milk_pct", 1), vegfat_listed: 59, additives: 1, price_100g: 166.6, sugar_100g: 24, satfat_100g: 10.2, countries: 38, flavours: 319 });
  for (const [it, name] of [[amul, "Amul"], [havmor, "Havmor"], [vadilal, "Vadilal"], [hd, "Häagen-Dazs"]]) it.name = name;
  const four = [amul, havmor, vadilal, hd];
  const r = C.scoreItems(four, C.DEFAULT_WEIGHTS, { type: "brand" });
  const rows = plain(r.items);
  assert.ok(rows.every((x) => x.ranked && Number.isInteger(x.rank)), "default weights rank all four");
  assert.deepEqual(rows.map((x) => x.rank).sort(), [1, 2, 3, 4], "a strict order, no ties");
  assert.deepEqual(plain(r.formula.pillars).map((p) => [p.id, p.fields]), [["quality", ["vegfat_listed", "additives"]], ["range", ["flavours"]]]);
  assert.deepEqual(plain(r.formula.leftOut).map((x) => x.field), ["milk_pct", "price_100g", "sugar_100g", "satfat_100g"]);
  assert.deepEqual(plain(C.pillarsWithoutData(four)), [], "countries give popularity data, so its slider stays enabled (at 0)");
  // The order follows the shown formula exactly.
  for (const x of rows) assert.equal(x.total, Math.round((r.formula.pillars.reduce((a, p) => a + p.weight * x.pillars[p.id], 0) / r.formula.totalWeight) * 10) / 10);
  const zOnly = four.map((it) => ({ ...it, views: { ...it.views, verified: { metrics: { ...it.views.verified.metrics, countries: metric("countries", null) } } } }));
  assert.deepEqual(plain(C.pillarsWithoutData(zOnly)), ["popularity"], "no Zomato and no countries: popularity shows no data");
  // Fewer than 5 fields: a visible banner above the ranking says which fields it rests on and which are excluded.
  const banner = C.thinRankingBanner(r);
  assert.equal(banner.replace(/<[^>]+>/g, ""),
    "Ranked on 3 verified fields (vegetable fat, additives and flavour count). Milk %, price, sugar and sat fat are excluded: not enough verified data.");
  const html = C.renderGroup({ type: "brand", label: "Brands", items: four });
  assert.ok(html.indexOf("data-thin-ranking=\"3\"") > -1 && html.indexOf("data-thin-ranking") < html.indexOf("cmp-rank"), "the banner sits above the ranking table");
  // Five or more fields: no banner.
  const rich = [premium, budget];
  assert.equal(C.thinRankingBanner(C.scoreItems(rich, C.DEFAULT_WEIGHTS)), "", "a ranking on 5+ fields has no banner");
  const two = [brandItem("b:8", { vegfat_listed: 10, additives: 2 }), brandItem("b:9", { vegfat_listed: 20, additives: 3 })];
  assert.equal(C.thinRankingBanner(C.scoreItems(two, C.DEFAULT_WEIGHTS)).replace(/<[^>]+>/g, ""),
    "Ranked on 2 verified fields (vegetable fat and additives). Milk %, price, sugar, sat fat and flavour count are excluded: not enough verified data.");
  assert.equal(C.thinRankingBanner(C.scoreItems([brandItem("b:10", {}), brandItem("b:11", {})], C.DEFAULT_WEIGHTS)), "", "nothing ranked: no banner (the rows say why)");
}
{
  const a = brandItem("b:5", { milk_pct: null, vegfat_listed: 0, additives: 1, price_100g: 40, sugar_100g: 20, satfat_100g: 8, countries: 3, flavours: 10 }, { milk_pct: 70 });
  assert.equal(byKey(C.scoreItems([premium, budget, a], C.DEFAULT_WEIGHTS, { ...noZomato, strict: true }))["b:5"].ranked, false, "a value only in the estimated view never ranks");
  assert.ok(C.scoreItems([premium, budget, a], C.DEFAULT_WEIGHTS).formula.leftOut.some((x) => x.field === "milk_pct"), "nor counts as verified data in default mode");
  const twin = { ...premium, key: "b:6", name: "b:6" };
  const tie = byKey(C.scoreItems([premium, twin], C.DEFAULT_WEIGHTS, noZomato));
  assert.equal(tie["b:1"].pillars.value, 50, "all equal -> 0.5");
  assert.deepEqual([tie["b:1"].rank, tie["b:6"].rank], [1, 1], "equal scores share a rank");
  const mlOnly = brandItem("b:7", { milk_pct: 50, vegfat_listed: 0, additives: 1, price_100ml: 30, sugar_100g: 20, satfat_100g: 8, countries: 3, flavours: 10 });
  const mix = C.scoreItems([premium, budget, mlOnly], C.DEFAULT_WEIGHTS, noZomato);
  assert.equal(mix.basis.price, "g");
  assert.ok(mix.formula.leftOut.some((x) => x.field === "price_100g" && x.lacking.some((l) => l.name === "b:7")), "a per-100 ml price is never compared with per-100 g prices");
  assert.equal(byKey(C.scoreItems([premium, budget, mlOnly], C.DEFAULT_WEIGHTS, { ...noZomato, strict: true }))["b:7"].ranked, false);
}

// ---------------------------------------------------------------------------------------------- flavour web search
assert.equal(brandPageUrl("https://www.zomato.com/x"), null);
assert.equal(brandPageUrl("https://naturals.example/flavours#sitaphal"), "https://naturals.example/flavours");
{
  const results = [
    { url: "https://naturals.example/flavours", title: "Our flavours", content: "Sitaphal, Tender coconut" },
    { url: "https://naturals.example/about", title: "About", content: "Sitaphal season" },
    { url: "https://swiggy.com/x", title: "Sitaphal ice cream", content: "" },
    { url: "https://blog.example/recipe", title: "Mango kulfi recipe", content: "no custard apple here" },
  ];
  assert.deepEqual(flavourCandidates(results, "sitaphal").map((c) => c.url), ["https://naturals.example/flavours"]);
  const found = await findFlavourBrandPages("sitaphal", { search: async () => results, pick: async (_f, cands) => [{ brand: "Naturals", url: cands[0].url }] });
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
await add("Alpha Creamery", "Alpha Kesar Pista Family", 400, { size: "1 L", sizeMl: 1000 });
await add("Alpha Creamery", "Alpha Kesar Pista Mini", 60, { size: "100 ml", sizeMl: 100 });
await add("Alpha Creamery", "Alpha Kesar Pista Tub", 330, { size: "750 ml", sizeMl: 750 });
const hiddenRow = await add("Alpha Creamery", "Alpha Kesar Pista Gold", 5000);
await db.execute(sql`UPDATE products SET status = 'unverified' WHERE id = ${hiddenRow.productId}`);
const flaggedRow = await add("Alpha Creamery", "Alpha Kesar Pista Odd", 9000);
await db.execute(sql`UPDATE products SET quality_flags = ARRAY['price_out_of_range'] WHERE id = ${flaggedRow.productId}`);
const hiddenBrand = await add("Ghost Gelato", "Ghost Kesar Pista", 100);
await db.execute(sql`UPDATE brands SET status = 'unverified' WHERE id = ${hiddenBrand.brandIds[0]}`);
await db.execute(sql`UPDATE products SET status = 'unverified' WHERE brand_id = ${hiddenBrand.brandIds[0]}`);
const b1 = await add("Beta Kulfi", "Beta Kesar Pista", 80, { size: "100 ml", sizeMl: 100 });
await add("Beta Kulfi", "Beta Kesar Pista Large", 150, { size: "200 ml", sizeMl: 200 });

const res = plain(await compareItems(db, parseItems(`b:${a1.brandIds[0]},b:${b1.brandIds[0]},b:${hiddenBrand.brandIds[0]},p:${hiddenRow.productId},p:${a1.productId},f:kesar pista`), { fx }));
const item = (key) => res.items.find((i) => i.key === key);
const alpha = item(`b:${a1.brandIds[0]}`).views.verified.metrics;
assert.equal(alpha.products.value, 4, "the hidden product and the flagged product are not counted in the verified view");
const alphaAll = item(`b:${a1.brandIds[0]}`).views.all;
assert.equal(alphaAll.metrics.products.value, 4, "a flagged product is left out of the estimated / medium view too");
assert.equal(alphaAll.excluded["plausibility-flagged product"], 1, "and the panel says so");
assert.deepEqual([alpha.price_100ml.status, alpha.price_100ml.n], ["ok", 4]);
assert.equal(alpha.price_100ml.value, 47, "median of ₹50, ₹40, ₹60, ₹44 per 100 ml; the hidden and the flagged rows are left out");
assert.equal(alpha.price_100ml.min, 40);
assert.equal(alpha.price_100ml.max, 60);
assert.equal(alpha.price_100g.status, "no_data", "per 100 g and per 100 ml are separate");
assert.ok(alpha.price_100ml.sources.every((s) => s.url && s.source && s.extraction && s.confidence && s.fetched), "every source line has its provenance");
assert.equal(alpha.milk_pct.status, "no_data", "no ingredient percentages: no data, not zeros");
const beta = item(`b:${b1.brandIds[0]}`).views.verified.metrics;
assert.deepEqual([beta.price_100ml.status, beta.price_100ml.value, beta.price_100ml.n], ["insufficient", null, 2], "two products are below the minimum");
assert.ok(item(`b:${hiddenBrand.brandIds[0]}`).missing, "a hidden brand is never compared");
assert.ok(item(`p:${hiddenRow.productId}`).missing, "a hidden product is never compared");
assert.equal(item(`p:${a1.productId}`).views.verified.metrics.price_100ml.value, 50);
const flav = item("f:kesar pista");
assert.equal(flav.views.verified.metrics.brands.value, 2, "the hidden brand doesn't make the flavour");
assert.deepEqual(flav.brands.map((b) => b.name).sort(), ["Alpha Creamery", "Beta Kulfi"]);
assert.equal(res.fx.date, "2026-12-09");
assert.equal(res.minN, 3);
const full = plain(await compareSources(db, { item: `b:${a1.brandIds[0]}`, field: "products", mode: "verified" }));
assert.equal(full.metric.sources.length, 4, "the sources endpoint returns every source");

// ---------------------------------------------------------------------------------------------- charts equal tables
{
  const { problems, counts } = checkPanel(C, res);
  assert.deepEqual(problems, [], "every chart value equals its table cell and the API value; every number has a source");
  assert.ok(counts.charts > 0 && counts.cells > 0);
  const tampered = { ...C, renderGroup: (g, o) => C.renderGroup(g, o).replace(/(data-chart="bars"[^>]*data-value=")([^"]+)"/, '$1999"') };
  assert.ok(checkPanel(tampered, res).problems.some((p) => /chart .* ≠ (API|table)/.test(p)), "a changed chart value is caught");
  const unsourced = { ...C, renderGroup: (g, o) => C.renderGroup(g, o).replace(/<td>(<span class="num")/, "<td>42 $1") };
  assert.ok(checkPanel(unsourced, res).problems.some((p) => /without a source/.test(p)), "an unsourced number is caught");
  const ranked = { fx: res.fx, minN: 3, items: [premium, budget, brandItem("b:8", { milk_pct: 45, vegfat_listed: 20, additives: 2, price_100g: 60, sugar_100g: 21, satfat_100g: 7, countries: 4, flavours: 15 })] };
  const rc = checkPanel(C, ranked, { off: noZomato.off });
  assert.deepEqual(rc.problems, [], "radar points equal the ranking table's pillar scores");
  assert.ok(rc.counts.radar >= 3 * 5);
}

await handle.close?.();
console.log("Compare checks passed.");
