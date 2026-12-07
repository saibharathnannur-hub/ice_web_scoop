// Crawler checks with mocked HTTP (no network):  node test/adapters.mjs
//   - the polite HTTP layer: robots.txt, retries, login / 403 refusal
//   - the Open Food Facts adapter end to end against a fake export + delta file, into in-memory Postgres
//   - the parsers of the Wikidata, Wikipedia and brand-site adapters
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { configureHttp, politeFetch, parseRobotsTxt, robotsAllowsPath, CrawlBlockedError, USER_AGENT } from "../src/crawler/http.js";
import openfoodfacts, { recordFromProduct, pickBrand, lines, isIceCream, openfoodfactsIndia } from "../src/crawler/adapters/openfoodfacts.js";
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
const calls = [];
const route = (url, handler) => routes.set(url, handler);
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  calls.push({ url, ua: opts.headers?.["User-Agent"] });
  const handler = routes.get(url) ?? routes.get(url.split("?")[0]);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(opts);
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
  { code: "8901262010017", product_name: "Amul Kesar Pista Royale Ice Cream 1L", brands: "Amul", quantity: "1 L", categories_tags: ICE, countries_tags: "en:india", ingredients_text: "Milk solids, sugar, pistachio" },
  { code: "1111", product_name: "Wheat bread", brands: "Bakery", categories_tags: "en:breads" }, // not ice cream
  { code: "8901262010024", product_name: "AMUL ICE CREAM Rajbhog Tub 750 ml", brands: "AMUL Ice Cream", quantity: "750 ml", categories_tags: ICE, countries_tags: "en:india" },
  { code: "2222", product_name: "Mystery Ice Cream", brands: "", categories_tags: ICE }, // no brand: skipped
  { code: "0076840100477", product_name: "Ben & Jerry's Cookie Dough 465ml", brands: "Ben & Jerry's", brand_owner: "Unilever", quantity: "465 ml", categories_tags: ICE, countries_tags: "en:united-states,en:world" },
  { code: "5000", product_name: "Oatly Chocolate Frozen Dessert", brands: "Oatly", categories_tags: "en:ice-creams-and-sorbets,en:non-dairy-frozen-desserts", ingredients_analysis_tags: "en:vegan" },
];
const gz = (s) => zlib.gzipSync(Buffer.from(s));
const exportGz = gz([COLS.join("\t"), ...exportRows.map(row)].join("\n") + "\n");
route("https://static.openfoodfacts.org/robots.txt", text("User-agent: *\nDisallow: /cgi"));
route("https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz", () =>
  new Response(exportGz, { headers: { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" } })
);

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

// Stray punctuation from the export is trimmed off sizes ("118 ml," was showing on the database page).
assert.equal(recordFromProduct({ code: "1", product_name: "Oreo Sandwich", brands: "Klondike", quantity: "118 ml,", categories_tags: "en:ice-creams" }).product.size, "118 ml");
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
// Flavours outside the lexicon are kept, unverified; the vegan one has its own base type.
const flavours = await q(sql`SELECT name, verified, base_type FROM flavours ORDER BY name`);
assert.ok(flavours.some((f) => f.name === "Rajbhog" && f.verified === false));
assert.ok(flavours.some((f) => f.name === "Kesar Pista Royale" && f.verified === true));
assert.ok(flavours.some((f) => f.name === "Chocolate" && f.base_type === "vegan"));
// Every record keeps where it came from.
assert.equal((await q(sql`SELECT count(*)::int n FROM products p WHERE NOT EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id)`))[0].n, 0);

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
  const exportUrl = "https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz";
  const headers = { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" };
  const keep = routes.get(exportUrl);
  route(exportUrl, () => {
    downloads++;
    if (downloads > 1) return new Response(exportGz, { headers });
    // First attempt: the header and some rows arrive, then the connection resets.
    const plain = [COLS.join("\t"), ...exportRows.map(row)].join("\n") + "\n";
    const partial = zlib.gzipSync(Buffer.from(plain.split("\n").slice(0, 3).join("\n") + "\n"), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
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

// Indian "frozen desserts" (vegetable-fat ice cream, as Indian rules require it to be sold) count as ice cream
// in India only; the one-off India pass reads just those rows, with its own checkpoint.
assert.equal(isIceCream("en:desserts,en:frozen-desserts", "en:india"), true);
assert.equal(isIceCream("en:desserts,en:frozen-desserts", "en:france"), false); // frozen cakes elsewhere stay out
assert.equal(isIceCream("en:ice-creams", ""), true);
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

console.log("Adapter checks passed.");
