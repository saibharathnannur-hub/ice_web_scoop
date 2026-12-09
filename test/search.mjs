// Database-first search: a repeated brand or flavour search makes zero external calls.
//   node test/search.mjs
// Every outside request (Tavily, Gemini, brand sites, Open Prices) goes through a counting fake fetch; the database
// is an in-memory PGlite with the real migrations.
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { openDb, rowsOf, setSharedDbForTests } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { configureHttp } from "../src/crawler/http.js";
import { Store } from "../src/db/store.js";
import { ingest } from "../src/crawler/run.js";
import { recordFromProduct } from "../src/crawler/adapters/openfoodfacts.js";
import { resolveFlavourQuery } from "../src/db/flavourSearch.js";

process.env.TAVILY_API_KEY = "test-key";
process.env.GEMINI_API_KEY = "test-key";
process.env.GEMINI_MODELS = "gemini-test";
configureHttp({ defaultIntervalMs: 0, hostIntervalMs: {}, retryBaseMs: 1 });

const SITE = "http://93.184.216.36"; // an IP, so the live scan's public-address guard needs no DNS
const calls = [];
globalThis.fetch = async (input, opts = {}) => {
  const url = String(input?.url ?? input);
  calls.push(url); if (process.env.TRACE) console.error("FETCH", opts.method || "GET", url);
  const u = new URL(url);
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  if (u.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /", { headers: { "content-type": "text/plain" } });
  if (u.host === "prices.openfoodfacts.org" && u.pathname === "/api/v1/products") {
    return json({
      items: [
        { code: "3000000000011", product_name: "Glace fraise des bois", brands: "Zeta Glace", categories_tags: ["en:ice-creams"], quantity: "500 ml" },
        { code: "3000000000028", product_name: "Sorbet fraise", brands: "Lumi", categories_tags: ["en:sorbets"] },
      ],
      total: 2,
      pages: 1,
    });
  }
  if (u.host === "api.tavily.com") {
    return json({ results: [{ url: `${SITE}/`, title: "Zeta Glace ice cream flavours", content: "Zeta Glace makes ice cream." }] });
  }
  if (u.host.includes("generativelanguage.googleapis.com")) {
    const body = typeof input === "object" && input?.clone ? await input.clone().text() : String(opts.body ?? "");
    const text = body.includes("WEBSITE CANDIDATES")
      ? JSON.stringify({ brand: "Zeta Glace", websiteIndexes: [1], outletIndexes: [] })
      : JSON.stringify({
      brand: "Zeta Glace", sourceUrl: `${SITE}/`, notes: null,
      products: [{ flavor: "Wild Strawberry", description: null, ingredients: ["cream", "strawberries"], sizes: [{ label: "500 ml", ml: 500, price: 4.5, currency: "EUR" }], price: null, currency: null, sourcePageUrl: `${SITE}/` }],
      website: 1, zomato: [],
    });
    return json({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] });
  }
  if (u.origin === SITE) {
    return new Response("<html><head><title>Zeta Glace</title></head><body><h1>Zeta Glace</h1><p>Wild Strawberry ice cream, 500 ml, €4.50</p></body></html>", {
      headers: { "content-type": "text/html" },
    });
  }
  return new Response("not found", { status: 404 });
};

const handle = await openDb({ mode: "pglite", memory: true });
await migrateDb(handle);
const { db } = handle;
setSharedDbForTests(db);
const q = async (s) => rowsOf(await db.execute(s));
const { flavourSearch, databaseLookup, brandLinks, scanAndStore } = await import("../src/db/live.js");

// One product stored by the crawler.
await ingest(new Store(db), recordFromProduct({
  code: "3000000000004", product_name: "Zeta Glace Fraise", brands: "Zeta Glace", categories_tags: "en:ice-creams", countries_tags: "en:france",
  ingredients_text: "Crème, fraises 20%, sucre", quantity: "500 ml",
}));

// --- resolving a flavour in any language --------------------------------------------------------------------
assert.equal(resolveFlavourQuery("fraise").family, "Strawberry");
assert.equal(resolveFlavourQuery("Erdbeere").family, "Strawberry");
assert.equal(resolveFlavourQuery("schoko").family, "Chocolate");
assert.equal(resolveFlavourQuery("pistache").family, "Pista / Pistachio");
assert.equal(resolveFlavourQuery("mint chocolate chip").family, "Mint Chocolate Chip");
assert.equal(resolveFlavourQuery("moose tracks").mode, "phrase");
// Indian flavours and their regional / transliterated spellings each name one family.
for (const [query, family] of [
  ["kesar pista", "Kesar Pista"], ["sitaphal", "Sitaphal / Custard Apple"], ["sharifa", "Sitaphal / Custard Apple"],
  ["malai kulfi", "Malai / Rabdi"], ["rajbhog", "Rajbhog"], ["raj bhog", "Rajbhog"], ["gulkand", "Rose / Gulkand"],
  ["tender coconut", "Tender Coconut"], ["elaneer", "Tender Coconut"], ["anjeer", "Fig / Anjeer"], ["anjir", "Fig / Anjeer"],
  ["mango alphonso", "Mango / Alphonso"], ["hapus", "Mango / Alphonso"], ["paan", "Paan"], ["chikoo", "Chikoo / Sapota"],
  ["sapodilla", "Chikoo / Sapota"], ["jamun", "Jamun"], ["kala jamun", "Jamun"], ["butterscotch", "Butterscotch"],
  ["kaju draksh", "Kaju Draksh / Cashew Raisin"], ["kaju kishmish", "Kaju Draksh / Cashew Raisin"], ["zafran", "Kesar / Saffron"],
]) assert.equal(resolveFlavourQuery(query).family, family, query);

// --- flavour search ---------------------------------------------------------------------------------------
let n = calls.length;
let r = await flavourSearch("fraise");
assert.equal(calls.length, n, "a stored flavour is answered from the database");
assert.equal(r.total, 1);
assert.deepEqual(r.countries.map((c) => c.country), ["France"]);
assert.deepEqual(r.countries[0].brands[0].products[0].ingredients.map((i) => [i.name, i.percent, i.kind]), [["Crème", null, null], ["fraises", 20, "declared"], ["sucre", null, null]]);
assert.equal(r.online, null);
// A country filter lists products under that country only, even when they are sold in several.
r = await flavourSearch("fraise", { country: "france" });
assert.deepEqual(r.countries.map((c) => c.country), ["France"]);

// "Search online": goes out once, saves what it found (with source + licence), caches the query.
n = calls.length;
r = await flavourSearch("fraise", { online: true });
assert.ok(calls.length > n, "the first online search asks Open Prices");
assert.equal(r.total, 3);
assert.equal(r.online.fromCache, false);
assert.equal(r.online.saved, 2);
assert.deepEqual(await q(sql`SELECT DISTINCT s.source_name, s.license FROM sources s JOIN products p ON p.id = s.entity_id AND s.entity_type = 'product' WHERE p.barcode = '3000000000011'`),
  [{ source_name: "openfoodfacts", license: "ODbL-1.0" }]);
assert.equal((await q(sql`SELECT count(*)::int n FROM fetch_cache WHERE source = 'flavour'`))[0].n, 1);

// The same search again, and the same flavour in another language: zero external calls.
n = calls.length;
r = await flavourSearch("fraise", { online: true });
assert.equal(calls.length, n, "a repeated online flavour search makes zero external calls");
assert.equal(r.online.fromCache, true);
assert.ok(r.online.searchedAt);
assert.equal(r.total, 3);
await flavourSearch("strawberry", { online: true });
await flavourSearch("Erdbeere");
assert.equal(calls.length, n, "one cache entry per flavour family, whatever the language");
// Forcing it ("Search online again") does go out.
await flavourSearch("fraise", { fresh: true });
assert.ok(calls.length > n);

// --- brand search -----------------------------------------------------------------------------------------
n = calls.length;
const stored = await databaseLookup("Zeta Glace");
assert.equal(stored.found, true);
assert.equal(stored._meta.fewProducts, true); // 2 products: the page says "Only 2 products found" + "Search online"
assert.equal(calls.length, n, "a stored brand is answered from the database");

// The online path: website links (Tavily + Gemini), then the scan of the chosen site.
n = calls.length;
const links = await brandLinks("Zeta Glace");
assert.ok(calls.length > n, "the first brand search goes online");
const scan1 = await scanAndStore([`${SITE}/`], { brand: "Zeta Glace" });
assert.equal(scan1._cache?.hit, false);
assert.ok(scan1.products.some((p) => p.flavor === "Wild Strawberry"));
// Saved with its source and licence (a brand site: proprietary, so never in the open export).
assert.deepEqual(await q(sql`SELECT DISTINCT license FROM sources WHERE source_name = 'live-scan'`), [{ license: "proprietary" }]);

n = calls.length;
const links2 = await brandLinks("Zeta Glace");
const scan2 = await scanAndStore([`${SITE}/`], { brand: "Zeta Glace" });
const lookup2 = await databaseLookup("Zeta Glace");
assert.equal(calls.length, n, "a repeated brand search (lookup, links, scan) makes zero external calls");
assert.equal(links2._cache.hit, true);
assert.deepEqual(links2.websites ?? links2.website, links.websites ?? links.website);
assert.equal(scan2._cache.hit, true);
assert.ok(scan2._cache.fetchedAt);
assert.ok(lookup2.products.some((p) => p.flavor === "Wild Strawberry"));

// "Refresh live" forces the scan.
await scanAndStore([`${SITE}/`], { brand: "Zeta Glace", fresh: true });
assert.ok(calls.length > n);

// Indian names find their products; a short term ("ube") matches whole words only, not "Cubes".
await ingest(new Store(db), recordFromProduct({ code: "8900000000011", product_name: "Raj Bhog Kulfi", brands: "Desi Test", categories_tags: "en:ice-creams", countries_tags: "en:india" }));
await ingest(new Store(db), recordFromProduct({ code: "8900000000028", product_name: "Kesar Pista Kulfi", brands: "Desi Test", categories_tags: "en:ice-creams", countries_tags: "en:india" }));
await ingest(new Store(db), recordFromProduct({ code: "8900000000035", product_name: "Chocolate Ice Cubes", brands: "Desi Test", categories_tags: "en:ice-creams", countries_tags: "en:india" }));
assert.deepEqual((await flavourSearch("rajbhog")).countries[0].brands[0].products.map((p) => p.name), ["Raj Bhog Kulfi"]);
assert.equal((await flavourSearch("kesar pista", { country: "india" })).total, 1);
assert.equal((await flavourSearch("ube")).total, 0);

await handle.close();
console.log("Search checks passed.");
