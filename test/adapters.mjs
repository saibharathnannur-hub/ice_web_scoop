// Crawler checks with mocked HTTP (no network):  node test/adapters.mjs
//   - the polite HTTP layer: robots.txt, retries, login / 403 refusal
//   - the Open Food Facts adapter end to end against a fake export + delta file, into in-memory Postgres
//   - the parsers of the Wikidata, Wikipedia and brand-site adapters
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { configureHttp, politeFetch, parseRobotsTxt, robotsAllowsPath, CrawlBlockedError, USER_AGENT } from "../src/crawler/http.js";
import openfoodfacts, { recordFromProduct, pickBrand, lines, isIceCream, openfoodfactsIndia, nutritionFrom } from "../src/crawler/adapters/openfoodfacts.js";
import { countryFromJsonLd, countryName, pickWikidataCountry, lookupCompanyCountry } from "../src/crawler/company-country.js";
import { recordsFromBindings } from "../src/crawler/adapters/wikidata.js";
import { parseBrandList, wikidataIdFromArticle } from "../src/crawler/adapters/wikipedia.js";
import { shopifyProducts, jsonLdProducts, headingProduct } from "../src/crawler/adapters/brandsites.js";
import { runAdapter } from "../src/crawler/run.js";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";

configureHttp({ defaultIntervalMs: 0, hostIntervalMs: {}, retryBaseMs: 1 });

// --- a tiny fake internet ------------------------------------------------------------------------------
const routes = new Map();
// No local export copies unless a test puts one there (the real .data/off may hold a 14 GB download).
process.env.OFF_DIR = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "off-"));
const calls = [];
const route = (url, handler) => routes.set(url, handler);
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  calls.push({ url, ua: opts.headers?.["User-Agent"] });
  const handler = routes.get(url) ?? routes.get(url.split("?")[0]);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(opts, url);
};
const text = (body, status = 200, headers = {}) => () => new Response(body, { status, headers });

// --- robots.txt ----------------------------------------------------------------------------------------
const robots = parseRobotsTxt(
  "User-agent: *\nDisallow: /private/\nCrawl-delay: 2\n\nUser-agent: IceCreamScoutBot\nDisallow: /no-bots/\nAllow: /no-bots/ok\n\nSitemap: https://a.test/sitemap.xml"
);
assert.equal(robotsAllowsPath(robots, "/private/x"), true); // our own group replaces "*"
assert.equal(robotsAllowsPath(robots, "/no-bots/x"), false);
assert.equal(robotsAllowsPath(robots, "/no-bots/ok"), true);
assert.deepEqual(robots.sitemaps, ["https://a.test/sitemap.xml"]);
const star = parseRobotsTxt("User-agent: *\nDisallow: /api\nCrawl-delay: 2");
assert.equal(robotsAllowsPath(star, "/api/v2/search"), false);
assert.equal(star.crawlDelayMs, 2000);

route("https://shop.test/robots.txt", text("User-agent: *\nDisallow: /secret"));
route("https://shop.test/secret/page", text("should never be fetched"));
await assert.rejects(politeFetch("https://shop.test/secret/page"), (e) => e instanceof CrawlBlockedError && e.reason === "robots");
assert.ok(!calls.some((c) => c.url === "https://shop.test/secret/page"));
await assert.rejects(politeFetch("https://shop.test/account/login"), (e) => e instanceof CrawlBlockedError && e.reason === "login");

let flaky = 0;
route("https://shop.test/flaky.json", () => (++flaky < 3 ? new Response("busy", { status: 503 }) : Response.json({ ok: true })));
assert.deepEqual(await politeFetch("https://shop.test/flaky.json", { as: "json" }), { ok: true });
assert.equal(flaky, 3);

let forbidden = 0;
route("https://shop.test/members", () => (forbidden++, new Response("no", { status: 403 })));
await assert.rejects(politeFetch("https://shop.test/members"), (e) => e.reason === "forbidden");
assert.equal(forbidden, 1); // a 403 is never retried

let maintenance = 0;
route("https://shop.test/api.json", () => (++maintenance < 2 ? text("<html>Page temporarily unavailable</html>")() : Response.json([1])));
assert.deepEqual(await politeFetch("https://shop.test/api.json", { as: "json" }), [1]); // HTML instead of JSON: retried
assert.ok(calls.every((c) => !c.ua || c.ua === USER_AGENT));

// --- Open Food Facts adapter, end to end -----------------------------------------------------------------
assert.equal(pickBrand(["Blue Bunny Wells Enterprises Inc."], "Wells Enterprises, Inc."), "Blue Bunny");
assert.equal(pickBrand(["Wells Enterprises Inc.", "Blue Bunny"], "Wells Enterprises Inc."), "Blue Bunny");

const COLS = ["code", "product_name", "brands", "brand_owner", "quantity", "categories_tags", "labels_tags", "countries_tags", "ingredients_text", "image_url", "ingredients_analysis_tags", "packaging_tags", "last_modified_t"];
const row = (o) => COLS.map((c) => o[c] ?? "").join("\t");
const ICE = "en:desserts,en:frozen-desserts,en:ice-creams-and-sorbets,en:ice-creams";
const exportRows = [
  {
    code: "8901262010017", product_name: "Amul Kesar Pista Royale Ice Cream 1L", brands: "Amul", quantity: "1 L", categories_tags: ICE, countries_tags: "en:india",
    ingredients_text: "Milk solids, sugar, pistachio (2%)", product_quantity: "1000", product_quantity_unit: "ml",
    // JSONL-only fields (the CSV export has neither): parsed ingredients with percentages, and nutriments.
    ingredients: [
      { id: "en:milk-solids", text: "Milk solids", percent_estimate: 61.5, percent_min: 33.3, percent_max: 98 },
      { id: "en:sugar", text: "sugar", percent_estimate: 36.5, percent_min: 1, percent_max: 50 },
      { id: "en:pistachio", text: "pistachio", percent: 2, percent_estimate: 2 },
    ],
    nutriments: { "energy-kcal_100g": 210, fat_100g: 11, "saturated-fat_100g": 7.2, sugars_100g: 22.5, salt_100g: 0.1 },
  },
  { code: "1111", product_name: "Wheat bread", brands: "Bakery", categories_tags: "en:breads" }, // not ice cream
  { code: "8901262010024", product_name: "AMUL ICE CREAM Rajbhog Tub 750 ml", brands: "AMUL Ice Cream", quantity: "750 ml", categories_tags: ICE, countries_tags: "en:india" },
  { code: "2222", product_name: "Mystery Ice Cream", brands: "", categories_tags: ICE }, // no brand: skipped
  { code: "0076840100477", product_name: "Ben & Jerry's Cookie Dough 465ml", brands: "Ben & Jerry's", brand_owner: "Unilever", quantity: "465 ml", categories_tags: ICE, countries_tags: "en:united-states,en:world" },
  { code: "5000", product_name: "Oatly Chocolate Frozen Dessert", brands: "Oatly", categories_tags: "en:ice-creams-and-sorbets,en:non-dairy-frozen-desserts", ingredients_analysis_tags: "en:vegan" },
];
const gz = (s) => zlib.gzipSync(Buffer.from(s));
const exportGz = gz([COLS.join("\t"), ...exportRows.map(row)].join("\n") + "\n");
// The main pass reads the JSONL export (one product per line); only the India pass still reads the CSV.
const JSONL_URL = "https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz";
const exportJsonl = exportRows.map((r) => JSON.stringify(r)).join("\n") + "\n";
route("https://static.openfoodfacts.org/robots.txt", text("User-agent: *\nDisallow: /cgi"));
route("https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz", () =>
  new Response(exportGz, { headers: { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" } })
);
route(JSONL_URL, () => new Response(gz(exportJsonl), { headers: { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" } }));

const rec = recordFromProduct(Object.fromEntries(COLS.map((c, i) => [c, row(exportRows[4]).split("\t")[i]])));
// Stopping early aborts the export download mid-stream; that must not crash the process
// (it did on Neon: an unhandled 'error' event on the download killed every batch that hit --limit).
{
  const { gzipSync } = await import("node:zlib");
  const crashes = [];
  const onCrash = (err) => crashes.push(err);
  process.on("uncaughtException", onCrash);
  const zipped = gzipSync(Array.from({ length: 5000 }, (_, i) => `row ${i}`).join("\n"));
  let ctrl;
  const response = {
    body: new ReadableStream({
      start(c) { ctrl = c; c.enqueue(zipped.subarray(0, 2000)); },
      pull() {},
    }),
  };
  for await (const line of lines(response)) {
    assert.equal(line.startsWith("row "), true);
    break;
  }
  ctrl.error(new DOMException("This operation was aborted", "AbortError"));
  await new Promise((r) => setTimeout(r, 50));
  process.off("uncaughtException", onCrash);
  assert.deepEqual(crashes, []);
}

// A complete local copy of the export (scripts/fetch-off-export.sh) is read from disk: only a HEAD goes to the server.
{
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const body = gz(exportJsonl);
  const file = pathm.join(process.env.OFF_DIR, "openfoodfacts-products-2026-12-01.jsonl.gz");
  fsm.writeFileSync(file, body);
  const keep = routes.get(JSONL_URL);
  const methods = [];
  route(JSONL_URL, (opts) => {
    methods.push(opts?.method || "GET");
    if (opts?.method === "HEAD") return new Response(null, { headers: { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT", "content-length": String(body.length) } });
    return new Response("the stream must not be used", { status: 500 });
  });
  const local = await openDb({ mode: "pglite", memory: true });
  await migrateDb(local);
  const lr = await runAdapter(local.db, openfoodfacts, { limit: 100, log: () => {} });
  assert.equal(lr.status, "ok", JSON.stringify(lr.errors));
  assert.ok(lr.found >= 3, `read ${lr.found} products from the local copy`);
  assert.deepEqual(methods, ["HEAD"]);
  await local.close();
  fsm.rmSync(file);
  routes.set(JSONL_URL, keep);
}

// Stray punctuation from the export is trimmed off sizes ("118 ml," was showing on the database page).
assert.equal(recordFromProduct({ code: "1", product_name: "Oreo Sandwich", brands: "Klondike", quantity: "118 ml,", categories_tags: "en:ice-creams" }).product.size, "118 ml");
// 2026 exports: nutriments{} empty, label values in nutrition.input_sets[]; estimates (from ingredients) are skipped.
assert.deepEqual(nutritionFrom({ nutriments: {}, nutrition: { input_sets: [
  { source: "estimate", preparation: "as_sold", per: "100g", nutrients: { fat: { unit: "g", value: 99 } } },
  { source: "packaging", preparation: "as_sold", per: "100ml", nutrients: { "energy-kj": { unit: "kJ", value: 836.8 }, fat: { unit: "g", value: 10.5 },
    "saturated-fat": { unit: "g", value: 7 }, sugars: { unit: "g", value: 20 }, salt: { unit: "mg", value: 150 } } },
] } }), { per: "100ml", energyKcal: 200, fat: 10.5, saturatedFat: 7, carbohydrates: null, sugars: 20, fiber: null, proteins: null, salt: 0.15 });
assert.equal(nutritionFrom({ nutriments: {}, nutrition: { input_sets: [{ source: "estimate", per: "100g", nutrients: { fat: { value: 3 } } }] } }), null);
assert.equal(rec.company.name, "Unilever");
assert.equal(rec.brand.country, "United States"); // "World" isn't a country
assert.equal(rec.flavour.name, "Cookie Dough");
assert.equal(rec.product.sizeMl, 465);

const handle = await openDb({ mode: "pglite", memory: true });
await migrateDb(handle);
const { db } = handle;
const q = async (s) => rowsOf(await db.execute(s));
const quiet = () => {};

// Run 1 stops at the limit and saves where it stopped.
let r = await runAdapter(db, openfoodfacts, { limit: 2, log: quiet });
assert.equal(r.found, 2);
assert.equal(r.more, true);
assert.equal((await q(sql`SELECT cursor FROM crawl_checkpoints WHERE source = 'openfoodfacts'`))[0].cursor.rowsDone, 3);

// Run 2 resumes after it, reads to the end, and switches to deltas.
r = await runAdapter(db, openfoodfacts, { limit: 100, log: quiet });
assert.equal(r.status, "ok");
assert.equal(r.more, false);
assert.equal((await q(sql`SELECT cursor FROM crawl_checkpoints WHERE source = 'openfoodfacts'`))[0].cursor.mode, "delta");
assert.equal((await q(sql`SELECT count(*)::int n FROM products`))[0].n, 4);

// "Amul" and "AMUL Ice Cream" are one brand and one company.
const amul = await q(sql`SELECT b.name, c.name AS company, (SELECT count(*)::int FROM products p WHERE p.brand_id = b.id) AS n
                         FROM brands b JOIN companies c ON c.id = b.company_id WHERE b.normalized_name = 'amul'`);
assert.equal(amul.length, 1);
assert.equal(amul[0].n, 2);
assert.equal((await q(sql`SELECT count(*)::int n FROM companies WHERE normalized_name = 'amul'`))[0].n, 1);
// Ben & Jerry's belongs to the owner Open Food Facts named.
assert.equal((await q(sql`SELECT c.name FROM brands b JOIN companies c ON c.id = b.company_id WHERE b.normalized_name = 'benandjerrys'`))[0].name, "Unilever");
// Rajbhog has its own family since 2026-12-09 (it was the example of an unknown flavour); the vegan one has its own base type.
const flavours = await q(sql`SELECT name, verified, base_type FROM flavours ORDER BY name`);
assert.ok(flavours.some((f) => f.name === "Rajbhog" && f.verified === true));
assert.ok(flavours.some((f) => f.name === "Kesar Pista Royale" && f.verified === true));
assert.ok(flavours.some((f) => f.name === "Chocolate" && f.base_type === "vegan"));
// Every record keeps where it came from.
assert.equal((await q(sql`SELECT count(*)::int n FROM products p WHERE NOT EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id)`))[0].n, 0);
// ...under its licence, with no raw JSON for this bulk source.
assert.deepEqual(
  await q(sql`SELECT DISTINCT license, raw_json IS NULL AS no_raw FROM sources WHERE source_name = 'openfoodfacts'`),
  [{ license: "ODbL-1.0", no_raw: true }]
);
// The JSONL fields: ranked ingredients with declared vs estimated percentages, nutrition, quantity.
const kesar = (await q(sql`SELECT id, quantity, quantity_unit, ingredients_quality, ingredients_source FROM products WHERE barcode = '8901262010017'`))[0];
assert.deepEqual([kesar.quantity, kesar.quantity_unit, kesar.ingredients_source], [1000, "ml", "openfoodfacts"]);
assert.ok(kesar.ingredients_quality > 0.9);
const ranked = await q(sql`SELECT pi.rank, i.name, i.taxonomy_id, pi.percent, pi.percent_min, pi.percent_max, pi.percent_kind
                           FROM product_ingredients pi JOIN ingredients i ON i.id = pi.ingredient_id WHERE pi.product_id = ${kesar.id} ORDER BY pi.rank`);
assert.deepEqual(ranked.map((r) => [r.rank, r.name, r.percent, r.percent_kind]), [
  [1, "Milk solids", 61.5, "estimated"],
  [2, "sugar", 36.5, "estimated"],
  [3, "pistachio", 2, "declared"],
]);
assert.deepEqual([ranked[0].taxonomy_id, ranked[0].percent_min, ranked[0].percent_max], ["en:milk-solids", 33.3, 98]);
const nut = (await q(sql`SELECT per, energy_kcal, fat, saturated_fat, sugars, salt, proteins, source_name FROM nutrition WHERE product_id = ${kesar.id}`))[0];
assert.deepEqual(nut, { per: "100g", energy_kcal: 210, fat: 11, saturated_fat: 7.2, sugars: 22.5, salt: 0.1, proteins: null, source_name: "openfoodfacts" });
// A product with only label text gets its list parsed from it (declared percentages only).
const rajbhogList = await q(sql`SELECT count(*)::int n FROM product_ingredients pi JOIN products p ON p.id = pi.product_id WHERE p.barcode = '8901262010024'`);
assert.equal(rajbhogList[0].n, 0); // no ingredient text at all: nothing to list

// Run 3: only delta files newer than the export are read.
const deltaRow = { code: "8901262010031", product_name: "Amul Mango Sorbet 500 ml", brands: "Amul", categories_tags: ["en:ice-creams-and-sorbets", "en:sorbets"], quantity: "500 ml" };
route("https://static.openfoodfacts.org/data/delta/index.txt", text("openfoodfacts_products_1700000000_1700086400.json.gz\nopenfoodfacts_products_1797000000_1797086400.json.gz\n"));
route("https://static.openfoodfacts.org/data/delta/openfoodfacts_products_1700000000_1700086400.json.gz", () => {
  throw new Error("an old delta (before the export) must not be read");
});
route("https://static.openfoodfacts.org/data/delta/openfoodfacts_products_1797000000_1797086400.json.gz", () =>
  new Response(gz(JSON.stringify(deltaRow) + "\n" + JSON.stringify({ code: "9", product_name: "Soap", brands: "X", categories_tags: ["en:soaps"] }) + "\n"))
);
r = await runAdapter(db, openfoodfacts, { limit: 100, log: quiet });
assert.equal(r.found, 1);
assert.equal((await q(sql`SELECT cursor FROM crawl_checkpoints WHERE source = 'openfoodfacts'`))[0].cursor.since, 1797086400);
assert.equal((await q(sql`SELECT base_type FROM flavours WHERE normalized_name = 'mango'`))[0].base_type, "sorbet");

// Run 4 from the top skips everything fetched within --stale-days.
r = await runAdapter(db, openfoodfacts, { limit: 100, restart: true, log: quiet });
assert.equal(r.found, 0);
assert.equal(r.skipped, 4);
const runs = await q(sql`SELECT status FROM crawl_runs ORDER BY id`);
assert.deepEqual(runs.map((x) => x.status), ["ok", "ok", "ok", "ok"]);
await handle.close();

// A dropped export download (ECONNRESET on Neon night 1) reconnects and skips the rows already read,
// instead of failing the batch.
{
  process.env.OFF_RECONNECT_DELAY_MS = "0";
  const fresh = await openDb({ mode: "pglite", memory: true });
  await migrateDb(fresh);
  let downloads = 0;
  const exportUrl = JSONL_URL;
  const headers = { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" };
  const keep = routes.get(exportUrl);
  route(exportUrl, () => {
    downloads++;
    if (downloads > 1) return new Response(gz(exportJsonl), { headers });
    // First attempt: some rows arrive, then the connection resets.
    const partial = zlib.gzipSync(Buffer.from(exportJsonl.split("\n").slice(0, 2).join("\n") + "\n"), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const reset = Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    const body = new ReadableStream({
      start(c) {
        c.enqueue(partial.subarray(0, partial.length - 8)); // drop the gzip trailer: the file is cut off
      },
      pull(c) {
        c.error(reset);
      },
    });
    return new Response(body, { headers });
  });
  const logs = [];
  const run = await runAdapter(fresh.db, openfoodfacts, { limit: 100, log: (m) => logs.push(m) });
  assert.equal(run.status, "ok", logs.join(" | "));
  assert.equal(downloads, 2);
  assert.ok(logs.some((m) => m.includes("reconnecting")));
  // Every product once: the rows read before the drop were not ingested twice.
  assert.equal(run.found, 4);
  assert.equal(rowsOf(await fresh.db.execute(sql`SELECT count(*)::int n FROM products`))[0].n, 4);
  route(exportUrl, keep);
  delete process.env.OFF_RECONNECT_DELAY_MS;
  await fresh.close();
}

// Frozen desserts count everywhere (they used to count in India only, where vegetable-fat ice cream must be sold as
// "frozen dessert"), except frozen cakes and fruit; the one-off India pass reads just Indian rows, own checkpoint.
assert.equal(isIceCream("en:desserts,en:frozen-desserts"), true);
assert.equal(isIceCream("en:desserts,en:frozen-desserts,en:frozen-cakes"), false);
assert.equal(isIceCream("en:frozen-desserts,en:frozen-cakes,en:ice-cream-cakes"), true); // an ice cream cake is ice cream
assert.equal(isIceCream("en:ice-creams"), true);
assert.equal(isIceCream("en:ice-cream-bars"), true);
assert.equal(isIceCream("en:gelato"), true);
assert.equal(isIceCream("en:desserts,en:puddings"), false);
{
  const fresh = await openDb({ mode: "pglite", memory: true });
  await migrateDb(fresh);
  const exportUrl = "https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz";
  const keep = routes.get(exportUrl);
  const rows = [
    ...exportRows,
    { code: "8901030000001", product_name: "Cornetto Double Chocolate", brands: "Kwality Wall's", categories_tags: "en:desserts,en:frozen-desserts", countries_tags: "en:india" },
    { code: "3000000000001", product_name: "Buche glacee", brands: "Picard", categories_tags: "en:desserts,en:frozen-desserts", countries_tags: "en:france" },
  ];
  const plain = [COLS.join("\t"), ...rows.map(row)].join("\n") + "\n";
  route(exportUrl, () => new Response(gz(plain), { headers: { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" } }));
  const quiet = () => {};
  const run = await runAdapter(fresh.db, openfoodfactsIndia, { limit: 100, log: quiet });
  assert.equal(run.status, "ok");
  assert.equal(run.found, 3); // two Amul ice creams + the Kwality Wall's frozen dessert, nothing from elsewhere
  const names = rowsOf(await fresh.db.execute(sql`SELECT product_name FROM products ORDER BY product_name`)).map((r) => r.product_name);
  assert.ok(names.includes("Cornetto Double Chocolate") && !names.includes("Buche glacee"));
  const cps = rowsOf(await fresh.db.execute(sql`SELECT source, cursor FROM crawl_checkpoints ORDER BY source`));
  assert.deepEqual(cps.map((c) => [c.source, c.cursor.mode]), [["openfoodfacts-india", "done"]]); // the main source untouched
  const again = await runAdapter(fresh.db, openfoodfactsIndia, { limit: 100, log: quiet });
  assert.equal(again.found, 0);
  route(exportUrl, keep);
  await fresh.close();
}

// Company countries come only from Wikidata or the company's own schema.org address.
assert.equal(countryName("US"), "United States");
assert.equal(countryName({ name: "India" }), "India");
assert.equal(countryName(""), null);
assert.equal(
  countryFromJsonLd('<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","address":{"@type":"PostalAddress","addressCountry":"DE"}}]}</script>'),
  "Germany"
);
assert.equal(countryFromJsonLd('<script type="application/ld+json">{"@type":"Product","address":{"addressCountry":"DE"}}</script>'), null);
assert.equal(
  countryFromJsonLd('<script type="application/ld+json">[{"@type":"Organization","address":{"addressCountry":"FR"}},{"@type":"Store","address":{"addressCountry":"US"}}]</script>'),
  null // two countries: no answer rather than a guess
);
const b = (how, countryLabel) => ({ how: { value: how }, countryLabel: { value: countryLabel } });
assert.equal(pickWikidataCountry([b("p17", "Germany"), b("hq", "Germany")]), "Germany");
assert.equal(pickWikidataCountry([b("p17", "France"), b("p17", "Belgium"), b("hq", "France")]), "France"); // several countries: its HQ
assert.equal(pickWikidataCountry([b("p17", "France"), b("p17", "Belgium")]), null);

// A Wikidata match by name alone can be a namesake: it counts only where the company's products are sold.
{
  const sparql = (rows) => Response.json({ results: { bindings: rows } });
  route("https://qlever.dev/api/wikidata", () => {
    const query = decodeURIComponent(calls[calls.length - 1].url.split("query=")[1] || "");
    if (query.includes("Q4830453")) return sparql([{ item: { value: "http://www.wikidata.org/entity/Q98815408" } }]);
    return sparql([b("p17", "Luxembourg")]);
  });
  assert.equal(await lookupCompanyCountry({ name: "Oberweis", sold_in: ["United States"] }), null);
  assert.equal((await lookupCompanyCountry({ name: "Oberweis", sold_in: ["Luxembourg"] })).country, "Luxembourg");
  // A stored Wikidata id is the company itself: no corroboration needed.
  assert.equal((await lookupCompanyCountry({ name: "Oberweis", wikidata_id: "Q98815408", sold_in: [] })).wikidataId, "Q98815408");
}

// --- Wikidata ------------------------------------------------------------------------------------------
const lit = (value) => ({ type: "literal", value });
const wd = recordsFromBindings([
  { item: lit("http://www.wikidata.org/entity/Q6450059"), label: lit("Kwality Wall's"), kind: lit("brand"), countryLabel: lit("India"), owner: lit("http://www.wikidata.org/entity/Q157062"), ownerLabel: lit("Unilever") },
  { item: lit("http://www.wikidata.org/entity/Q6450059"), label: lit("Kwality Wall's"), kind: lit("brand"), countryLabel: lit("India"), website: lit("https://www.kwalitywalls.in/") },
  { item: lit("http://www.wikidata.org/entity/Q100"), label: lit("Popsy"), kind: lit("chain"), countryLabel: lit("Colombia"), inception: lit("1981-01-01T00:00:00Z") },
  { item: lit("http://www.wikidata.org/entity/Q101"), label: lit("Avocado Ice Cream"), kind: lit("company"), desc: lit("ice cream recipe in The Perfect Scoop") },
]);
assert.equal(wd.length, 2); // rows of one item merged; the recipe dropped
assert.deepEqual(wd[0].owner, { name: "Unilever", wikidataId: "Q157062" });
assert.equal(wd[0].brand.website, "https://www.kwalitywalls.in/");
assert.equal(wd[0].company, null);
assert.equal(wd[1].company.foundedYear, 1981);

// --- Wikipedia -----------------------------------------------------------------------------------------
const list = parseBrandList(`<div id="mw-content-text"><ul>
  <li><a href="/wiki/Amul">Amul</a> (India)<sup>[1]</sup></li>
  <li>Algida (Italy)</li>
  <li><a href="/wiki/Ben_%26_Jerry%27s">Ben &amp; Jerry's</a> (US)</li>
  <li><a href="/wiki/List_of_desserts">List of desserts</a></li>
</ul><div class="navbox"><ul><li><a href="/wiki/X">X</a> (France)</li></ul></div></div>`);
assert.deepEqual(list.map((b) => [b.name, b.country, Boolean(b.articleUrl)]), [
  ["Amul", "India", true], ["Algida", "Italy", false], ["Ben & Jerry's", "United States", true],
]);
assert.equal(wikidataIdFromArticle(`<li id="t-wikibase"><a href="https://www.wikidata.org/wiki/Special:EntityPage/Q2843271">Wikidata item</a></li>`), "Q2843271");

// --- Brand sites ---------------------------------------------------------------------------------------
const shop = shopifyProducts({ products: [
  { title: "Salted Caramel", handle: "salted-caramel", product_type: "Pint", tags: ["ice cream"], variants: [{ id: 1, title: "Pint", price: "12.00", barcode: "" }, { id: 2, title: "4-Pack", price: "45.00" }] },
  { title: "Holiday Jelly Mix", handle: "jelly", product_type: "Candy", variants: [{ id: 3, title: "Default Title", price: "2.75" }] },
  { title: "Logo Sticker", handle: "sticker", product_type: "Merch", tags: ["ice cream"], variants: [{ id: 4, title: "Default Title", price: "3" }] },
  { title: "Beef Pie", handle: "pie", product_type: "Pies", body_html: "<p>From the gelato makers</p>", variants: [{ id: 5, title: "Default Title", price: "20" }] },
  { title: "Bake Shop Collection", handle: "bake", product_type: "Pint", tags: ["ice cream"], variants: [{ id: 6, title: "Default Title", price: "70" }] },
] }, "https://jenis.test");
assert.deepEqual(shop.map((p) => [p.productName, p.size, p.price]), [["Salted Caramel", "Pint", 12], ["Salted Caramel", "4-Pack", 45]]);
assert.notEqual(shop[0].url, shop[1].url); // variants are fetched / tracked separately

const ld = jsonLdProducts(`<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebPage"},
  {"@type":"Product","name":"Wild Blueberry Shortcake","gtin13":"0850000000001","offers":{"@type":"Offer","price":"12.00","priceCurrency":"USD"}}]}</script>
  <script type="application/ld+json">{ not json </script>`);
assert.deepEqual(ld.map((p) => p.name), ["Wild Blueberry Shortcake"]);
assert.equal(headingProduct("<h1>Rajbhog</h1>", "https://havmor.test/products/rajbhog").productName, "Rajbhog");
assert.equal(headingProduct("<h1>About us</h1>", "https://havmor.test/about-us"), null);


// --- the polite layer follows redirects itself: every hop is checked ---------------------------------------
{
  const redirect = (to) => () => new Response(null, { status: 301, headers: { location: to } });
  route("https://hop.test/robots.txt", text("User-agent: *\nDisallow: /private"));
  route("https://hop.test/old", redirect("/new"));
  route("https://hop.test/new", text("<html>new</html>", 200, { "content-type": "text/html" }));
  route("https://hop.test/to-private", redirect("https://hop.test/private/page"));
  route("https://hop.test/to-login", redirect("/account/login"));
  route("https://hop.test/data.json", () => Response.json({ ok: true }));
  const guarded = [];
  assert.equal(await politeFetch("https://hop.test/old", { guard: async (u) => guarded.push(u) }), "<html>new</html>");
  assert.deepEqual(guarded, ["https://hop.test/old", "https://hop.test/new"]); // the guard saw both hops
  await assert.rejects(politeFetch("https://hop.test/to-private"), (e) => e instanceof CrawlBlockedError && e.reason === "robots");
  await assert.rejects(politeFetch("https://hop.test/to-login"), (e) => e instanceof CrawlBlockedError && e.reason === "login");
  await assert.rejects(politeFetch("https://hop.test/old", { guard: async () => { throw new Error("private address"); } }), /private address/);
  await assert.rejects(politeFetch("https://hop.test/data.json", { contentType: (ct) => ct.includes("html") }), /Unexpected content type/);
  route("https://slow.test/robots.txt", text("User-agent: *\nCrawl-delay: 30"));
  await assert.rejects(politeFetch("https://slow.test/", { maxCrawlDelayMs: 10000 }), (e) => e instanceof CrawlBlockedError && e.reason === "slow");
}

// --- the live scan goes through it: honest User-Agent, robots.txt; a refusing site is reported as blocked ----
{
  process.env.DATABASE_URL = ""; // never reach a real database from this test
  process.env.DB_DISABLED = "1";
  process.env.SERPER_API_KEY = "";
  process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "test-key"; // checked before scanning; never called here
  const { fetchHtml } = await import("../src/fetchSite.js");
  const { scanSite, ScanError } = await import("../src/scan.js");
  // IP-literal hosts: the private-address guard needs no DNS lookup for them.
  const open = "http://93.184.216.34";
  const closed = "http://93.184.216.35";
  route(`${open}/robots.txt`, text("User-agent: *\nAllow: /"));
  route(`${open}/`, text("<html><title>Open</title></html>", 200, { "content-type": "text/html" }));
  route(`${closed}/robots.txt`, text("User-agent: *\nDisallow: /"));
  const before = calls.length;
  assert.match(await fetchHtml(`${open}/`), /Open/);
  assert.ok(calls.slice(before).every((c) => c.ua === USER_AGENT)); // no browser disguise
  await assert.rejects(fetchHtml(`${closed}/`), (e) => e instanceof CrawlBlockedError && e.reason === "robots");
  await assert.rejects(fetchHtml("http://127.0.0.1/"), /private or local address/);
  const err = await scanSite(`${closed}/`, { brand: "Closed Creamery" }).catch((e) => e);
  assert.ok(err instanceof ScanError);
  assert.deepEqual(err.blocked.map((b) => [b.url, b.reason]), [[`${closed}/`, "robots"]]);
  assert.match(err.blocked[0].message, /robots\.txt/);
}

// --- USDA FoodData Central + Open Prices, end to end -------------------------------------------------------
{
  const { default: usda, cleanFdcName, isFrozenDessert, recordFromFood, nutritionFromFood } = await import("../src/crawler/adapters/usda.js");
  const { default: openprices, priceFrom } = await import("../src/crawler/adapters/openprices.js");
  const { ingest } = await import("../src/crawler/run.js");
  const { Store } = await import("../src/db/store.js");

  assert.equal(cleanFdcName("BATCH, ICE CREAM, SALTED CARAMEL, SALTED CARAMEL", ["Batch"]), "Salted Caramel Ice Cream");
  assert.equal(cleanFdcName("MINT CHOCOLATE CHIP ICE CREAM, MINT CHOCOLATE CHIP", []), "Mint Chocolate Chip Ice Cream");
  assert.equal(isFrozenDessert({ brandedFoodCategory: "Ice Cream & Frozen Yogurt", description: "Keebler Cones Waffle Cone 264ct" }), false);
  assert.equal(isFrozenDessert({ brandedFoodCategory: "Other Frozen Desserts", description: "ICE CREAM CAKE, CHOCOLATE" }), true);
  assert.equal(isFrozenDessert({ brandedFoodCategory: "Other Frozen Desserts", description: "NEW YORK-STYLE CHEESECAKE" }), false);
  assert.equal(recordFromFood({ brandOwner: "NOT A BRANDED ITEM", description: "VANILLA ICE CREAM", gtinUpc: "20741068" }), null);
  assert.deepEqual(nutritionFromFood({ servingSizeUnit: "g", foodNutrients: [{ nutrient: { id: 1008 }, amount: 250 }, { nutrient: { id: 1093 }, amount: 80 }] }),
    { per: "100g", energyKcal: 250, fat: null, saturatedFat: null, carbohydrates: null, sugars: null, fiber: null, proteins: null, salt: 0.2 });

  // A tiny zip holding one JSON file, one food per line, exactly as FDC publishes it.
  const foods = [
    { fdcId: 1, description: "MINT CHOCOLATE CHIP ICE CREAM, MINT CHOCOLATE CHIP", brandOwner: "VAN LEEUWEN", gtinUpc: "718122357262",
      brandedFoodCategory: "Ice Cream & Frozen Yogurt", packageWeight: "14 fl oz/414 mL", servingSizeUnit: "g",
      ingredients: "CREAM, MILK, EGG YOLK, CANE SUGAR, ORGANIC PEPPERMINT, CHOCOLATE (12%)",
      foodNutrients: [{ nutrient: { id: 1008 }, amount: 260 }, { nutrient: { id: 1004 }, amount: 16 }] },
    { fdcId: 2, description: "Keebler Cones Waffle Cone 264ct", brandOwner: "Kellogg Company US", gtinUpc: "10030100800337", brandedFoodCategory: "Ice Cream & Frozen Yogurt" },
    { fdcId: 3, description: "APPLE JUICE", brandOwner: "Juicy", gtinUpc: "1234567890123", brandedFoodCategory: "Fruit & Vegetable Juice, Nectars & Fruit Drinks" },
    // Open Food Facts already has this one (13 digits there, 12 here), with OCR-garbled text.
    { fdcId: 4, description: "STRAWBERRY ICE CREAM, STRAWBERRY", brandOwner: "Tillamook County Creamery Association", brandName: "TILLAMOOK",
      gtinUpc: "072830001234", brandedFoodCategory: "Ice Cream & Frozen Yogurt", packageWeight: "48 oz",
      ingredients: "CREAM, MILK, STRAWBERRIES, SUGAR, CORN SYRUP, NATURAL FLAVOR",
      foodNutrients: [{ nutrient: { id: 1008 }, amount: 230 }] },
  ];
  const json = `{"BrandedFoods": [\n${foods.map((f) => JSON.stringify(f)).join(",\n")}\n]}\n`;
  const deflated = zlib.deflateRawSync(Buffer.from(json));
  const name = Buffer.from("FoodData_Central_branded_food_json_2026-10-29.json");
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(8, 8); // deflate
  header.writeUInt32LE(deflated.length, 18);
  header.writeUInt32LE(json.length, 22);
  header.writeUInt16LE(name.length, 26);
  const zip = Buffer.concat([header, name, deflated, Buffer.from("PK\x01\x02 central directory follows")]);
  route("https://fdc.nal.usda.gov/robots.txt", text("User-agent: *\nDisallow:"));
  route("https://fdc.nal.usda.gov/download-datasets/", text(
    '<a href="/fdc-datasets/FoodData_Central_branded_food_json_2026-04-30.zip">Apr</a> <a href="/fdc-datasets/FoodData_Central_branded_food_json_2026-10-29.zip">Oct</a>'
  ));
  // The release is downloaded to disk once. The first download drops after 100 bytes (FDC's server does that on long
  // downloads); the next run resumes it with a Range request instead of starting over.
  process.env.USDA_DIR = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "usda-"));
  let zipDownloads = 0;
  const ranges = [];
  let dropFirst = true;
  route("https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_json_2026-10-29.zip", (opts) => {
    const headers = { "content-length": String(zip.length), "accept-ranges": "bytes" };
    if (opts?.method === "HEAD") return new Response(null, { headers });
    zipDownloads++;
    const range = opts?.headers?.Range;
    if (range) {
      const from = Number(range.match(/\d+/)[0]);
      ranges.push(from);
      return new Response(zip.subarray(from), { status: 206 });
    }
    if (dropFirst) {
      dropFirst = false;
      return new Response(zip.subarray(0, 100));
    }
    return new Response(zip);
  });

  const fresh = await openDb({ mode: "pglite", memory: true });
  await migrateDb(fresh);
  const fq = async (s) => rowsOf(await fresh.db.execute(s));
  await ingest(new Store(fresh.db), recordFromProduct({
    code: "0072830001234", product_name: "Tillamook Strawberry Ice Cream", brands: "Tillamook", categories_tags: "en:ice-creams",
    ingredients_text: "Arial (Strawberry), crearn, iscuit, m1lk, sugsr", quantity: "1.42 L",
  }));
  const before = (await fq(sql`SELECT ingredients_quality FROM products WHERE barcode = '0072830001234'`))[0];
  assert.ok(before.ingredients_quality < 0.5, `garbled OCR scores low (${before.ingredients_quality})`);

  const dropped = await runAdapter(fresh.db, usda, { limit: 100, log: quiet });
  assert.notEqual(dropped.status, "ok");
  const run = await runAdapter(fresh.db, usda, { limit: 100, log: quiet });
  assert.equal(run.status, "ok", JSON.stringify(run.errors));
  assert.deepEqual(ranges, [100], "the second run resumed the download");
  assert.equal(run.found, 2); // the cone and the juice are left out
  // Matched across leading zeros: still one Tillamook product, keeping Open Food Facts' name and brand ...
  const tilla = await fq(sql`SELECT p.id, p.product_name, b.name AS brand, p.ingredients, p.ingredients_source, p.size
                             FROM products p JOIN brands b ON b.id = p.brand_id WHERE p.barcode LIKE '%72830001234'`);
  assert.equal(tilla.length, 1);
  assert.deepEqual([tilla[0].product_name, tilla[0].brand, tilla[0].size], ["Tillamook Strawberry Ice Cream", "Tillamook", "1.42 L"]);
  // ... but the clean USDA label replaces the garbled text, and its list replaces the garbled list.
  assert.equal(tilla[0].ingredients_source, "usda");
  assert.match(tilla[0].ingredients, /^CREAM, MILK, STRAWBERRIES/);
  const list = await fq(sql`SELECT i.name FROM product_ingredients pi JOIN ingredients i ON i.id = pi.ingredient_id WHERE pi.product_id = ${tilla[0].id} ORDER BY pi.rank`);
  assert.deepEqual(list.map((r) => r.name), ["CREAM", "MILK", "STRAWBERRIES", "SUGAR", "CORN SYRUP", "NATURAL FLAVOR"]);
  assert.equal((await fq(sql`SELECT energy_kcal, source_name FROM nutrition WHERE product_id = ${tilla[0].id}`))[0].source_name, "usda");
  // A new US product, its declared percentage, pack quantity, licence.
  const vl = (await fq(sql`SELECT p.id, p.product_name, b.name AS brand, p.quantity, p.quantity_unit, p.countries FROM products p JOIN brands b ON b.id = p.brand_id WHERE p.barcode = '718122357262'`))[0];
  assert.deepEqual([vl.product_name, vl.brand, vl.quantity, vl.quantity_unit, vl.countries], ["Mint Chocolate Chip Ice Cream", "Van Leeuwen", 414, "ml", ["United States"]]);
  assert.deepEqual(await fq(sql`SELECT percent, percent_kind FROM product_ingredients WHERE product_id = ${vl.id} AND percent IS NOT NULL`), [{ percent: 12, percent_kind: "declared" }]);
  assert.deepEqual(await fq(sql`SELECT DISTINCT license FROM sources WHERE source_name = 'usda'`), [{ license: "public-domain" }]);
  // "Ice Cream & Frozen Yogurt" is USDA's category for both: only a name that says yogurt makes it frozen yogurt.
  assert.deepEqual(await fq(sql`SELECT f.base_type FROM products p JOIN flavours f ON f.id = p.flavour_id WHERE p.id = ${vl.id}`), [{ base_type: "dairy" }]);
  // A price with no pack size of its own takes the product's for price per kg / L: $8.28 / 414 ml = $20/L.
  await new Store(fresh.db).price(vl.id, { sourceName: "openprices", price: 8.28, currency: "usd", externalId: "no-size" });
  const noSize = (await fq(sql`SELECT quantity, unit, price_per_kg_l FROM prices WHERE external_id = 'no-size'`))[0];
  assert.deepEqual([noSize.quantity, noSize.unit, Number(noSize.price_per_kg_l)], [414, "ml", 20]);
  await fresh.db.execute(sql`DELETE FROM prices WHERE external_id = 'no-size'`);
  // Finished: the same release isn't downloaded again.
  await runAdapter(fresh.db, usda, { limit: 100, log: quiet });
  assert.equal(zipDownloads, 2); // the dropped download and its resumption; the finished release is not fetched again

  // A garbled Open Food Facts re-read never takes the clean label back.
  await ingest(new Store(fresh.db), recordFromProduct({
    code: "0072830001234", product_name: "Tillamook Strawberry Ice Cream", brands: "Tillamook", categories_tags: "en:ice-creams",
    ingredients_text: "Arial (Strawberry), crearn, iscuit, m1lk, sugsr",
  }));
  assert.equal((await fq(sql`SELECT ingredients_source FROM products WHERE id = ${tilla[0].id}`))[0].ingredients_source, "usda");

  // Open Prices: the category pass, then the barcode list, then per-barcode prices for the rest.
  assert.equal(priceFrom({ type: "CATEGORY", price: 3, currency: "EUR" }), null);
  const P = (id, code, extra = {}) => ({ id, type: "PRODUCT", product_code: code, price: 5.99, currency: "usd", date: "2026-11-02", price_per: null,
    product: { product_quantity: 1420, product_quantity_unit: "ml" }, location: { type: "OSM", osm_address_country: "United States" }, ...extra });
  route("https://prices.openfoodfacts.org/robots.txt", text(""));
  route("https://prices.openfoodfacts.org/api/v1/prices", (_opts, url) => {
    const params = new URL(url).searchParams;
    const cat = params.get("product__categories_tags__contains");
    if (cat === "en:frozen-desserts") return Response.json({ items: [P(1, "0072830001234"), P(2, "9999999999999"), { id: 3, type: "CATEGORY", price: 2, currency: "EUR" }], pages: 1 });
    if (cat) return Response.json({ items: [], pages: 0 });
    // The barcode pass asks for batches of our barcode spellings at once.
    const batch = (params.get("product_code__in") || "").split(",").filter(Boolean);
    if (batch.length) {
      priceBatches.push(batch.length);
      if (batch.includes("718122357262")) {
        return Response.json({ items: [P(4, "718122357262", { price: 12, price_per: "KILOGRAM", currency: "EUR", location: { type: "OSM", osm_address_country: "France" } })], pages: 1 });
      }
    }
    return Response.json({ items: [], pages: 0 });
  });
  const priceBatches = [];
  // Listing every priced product stops at page 500 on the real API, so the adapter must not depend on it.
  route("https://prices.openfoodfacts.org/api/v1/products", () => new Response("page too large", { status: 400 }));
  const pr = await runAdapter(fresh.db, openprices, { limit: 100, log: quiet });
  assert.equal(pr.status, "ok", JSON.stringify(pr.errors));
  assert.ok(priceBatches.length >= 1 && priceBatches.every((n) => n <= 80), `barcode batches: ${priceBatches}`);
  const prices = await fq(sql`SELECT p.barcode, x.price, x.currency, x.quantity, x.unit, x.price_per_kg_l, x.country, x.date, x.license, x.external_id
                              FROM prices x JOIN products p ON p.id = x.product_id ORDER BY x.external_id`);
  assert.deepEqual(prices.map((r) => [r.barcode, Number(r.price), r.currency, r.unit, Number(r.price_per_kg_l), r.country, r.license, r.external_id]), [
    ["0072830001234", 5.99, "USD", "ml", 4.22, "United States", "ODbL-1.0", "1"], // $5.99 / 1.42 L
    ["718122357262", 12, "EUR", "g", 12, "France", "ODbL-1.0", "4"], // priced per kg already
  ]);
  // Run again: prices are upserted by their Open Prices id, never duplicated.
  await runAdapter(fresh.db, openprices, { limit: 100, staleDays: 0, log: quiet });
  assert.equal((await fq(sql`SELECT count(*)::int n FROM prices`))[0].n, 2);
  await fresh.close();
}

// Widened Wikidata: a dairy is a company only, and dairy buildings are dropped.
{
  const rows = (id, label, kind) => [{ item: { value: `http://www.wikidata.org/entity/${id}` }, label: { value: label }, kind: { value: kind } }];
  const recs = recordsFromBindings([...rows("Q1", "Campina", "dairy"), ...rows("Q2", "dairy in Attu Manor", "dairy"), ...rows("Q3", "Amul", "dairy"), ...rows("Q3", "Amul", "company")]);
  assert.deepEqual(recs.map((r) => [r.company?.name, r.brand?.name ?? null]), [["Campina", null], ["Amul", "Amul"]]);
}

// Menus without an LLM (src/menuExtract.js): structured data and known-flavour price lines; toppings, gift cards,
// merch and nav prices stay out.
{
  const { extractMenuWithoutLLM, cleanMenuName } = await import("../src/menuExtract.js");
  const html = `<html><head><title>Our Ice Cream Menu</title></head><body><nav><a>Home ₹ 0</a></nav>
<table><tr><th>Flavour</th><th>Price</th></tr><tr><td>Rajbhog 500 ml</td><td>₹ 180</td></tr><tr><td>Alphonso Mango</td><td>Rs. 90/-</td></tr><tr><td>Extra Topping</td><td>₹ 20</td></tr></table>
<ul><li>Butterscotch ....... ₹120</li><li>Gift Card ₹500</li><li>Contact us</li></ul>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Belgian Chocolate Tub","offers":{"@type":"Offer","price":"349","priceCurrency":"INR","name":"1 L"}}</script>
</body></html>`;
  const shop = { products: [
    { title: "Sitaphal Ice Cream", product_type: "Ice Cream", handle: "sitaphal", tags: [], body_html: "", variants: [{ id: 1, title: "500 ml", price: "250.00" }] },
    { title: "Brand T-Shirt", product_type: "Merch", handle: "tee", tags: [], body_html: "", variants: [{ id: 2, title: "M", price: "500" }] },
  ] };
  const r = extractMenuWithoutLLM([
    { url: "https://x.in/", html },
    { url: "https://x.in/products.json?limit=250", shop },
    { url: "https://x.in/flavours/kesar-pista", html: "<h1>Kesar Pista</h1>" },
  ], { brand: "X", currencyHint: "INR" });
  const byName = Object.fromEntries(r.products.map((p) => [p.flavor, p.sizes.map((s) => [s.ml, s.price, s.currency])]));
  assert.deepEqual(byName, {
    "Belgian Chocolate": [[1000, 349, "INR"]],
    Rajbhog: [[500, 180, "INR"]],
    "Alphonso Mango": [[null, 90, "INR"]],
    Butterscotch: [[null, 120, "INR"]],
    Sitaphal: [[500, 250, "INR"]],
    "Kesar Pista": [],
  });
  assert.deepEqual(r.methods, { shopify: 1, jsonld: 1, menu: 3, heading: 1 });
  assert.equal(cleanMenuName("Rajbhog Kulfi 500 ml ₹ 120"), "Rajbhog Kulfi");
  assert.equal(extractMenuWithoutLLM([{ url: "https://y.sg/gelato", html: "<p>Mango S$6.50</p>" }], { currencyHint: "SGD" }).products[0].sizes[0].price, 6.5);
  // A dairy's general price list: only lines that say ice cream count; drinks, milk and yogurt in JSON-LD never do.
  const dairy = `<html><head><title>Products</title></head><body><ul><li>Drink Mango ₹ 25</li><li>Rasgulla ₹ 45</li><li>Mango Ice Cream ₹ 30</li></ul>
<script type="application/ld+json">[{"@type":"Product","name":"Sữa tươi tiệt trùng Green Farm","offers":{"price":"30000","priceCurrency":"VND"}},{"@type":"Product","name":"Kem Hộp Dâu","offers":{"price":"60000","priceCurrency":"VND"}}]</script></body></html>`;
  const d = extractMenuWithoutLLM([{ url: "https://dairy.example/products", html: dairy }, { url: "https://dairy.example/products/matcha", html: "<h1>Matcha</h1>" }], { currencyHint: "INR" });
  assert.deepEqual(d.products.map((p) => p.flavor).sort(), ["Kem Hộp Dâu", "Mango"]);
}

console.log("Adapter checks passed.");
