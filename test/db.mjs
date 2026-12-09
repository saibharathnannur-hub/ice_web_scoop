// Normalization + deduplication checks, against a throwaway in-memory Postgres (PGlite) with the real migrations.
//   node test/db.mjs
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { openDb, rowsOf, retryingFetch } from "../src/db/client.js";
import { describeError } from "../src/crawler/run.js";
import { migrateDb } from "../src/db/migrate.js";
import { Store, cacheGet, cachePut, saveCheckpoint, getCheckpoint } from "../src/db/store.js";
import { search, lookupBrand, listFlavours, getCompany, stats, QueryError } from "../src/db/queries.js";
import {
  normalizeEntityName, normalizeFlavourName, extractFlavour, detectBaseType, detectFormat, parseSizeMl, tidyName,
  fuzzyVerdict, flavourFamily,
} from "../src/db/normalize.js";

// --- pure normalization -------------------------------------------------------------------------------
const same = (...names) => {
  const keys = names.map(normalizeEntityName);
  assert.ok(keys.every((k) => k === keys[0]), `expected one key for ${names.join(" / ")}, got ${keys.join(" / ")}`);
};
same("Amul", "AMUL Ice Cream", "Amul Pvt. Ltd.", "amul ice-creams", "Amul Private Limited");
same("Kwality Wall's", "Kwality Walls", "KWALITY WALLS");
same("Häagen-Dazs", "Haagen Dazs", "HaagenDazs", "Häagen-Dazs Inc.");
same("Ben & Jerry's", "Ben and Jerrys");
same("Baskin Robbins", "Baskin-Robbins India", "The Baskin Robbins");
assert.notEqual(normalizeEntityName("Dairy Day"), normalizeEntityName("Day")); // generic words only leave the end
assert.notEqual(normalizeEntityName("Hindustan Unilever"), normalizeEntityName("Unilever"));
assert.equal(normalizeEntityName("Ice Cream"), ""); // names nothing
assert.equal(normalizeEntityName("Foods Ltd"), "");
assert.equal(tidyName("AMUL ICE CREAM®"), "Amul Ice Cream");

assert.equal(fuzzyVerdict("kwalitywalls", "kwalitywall").verdict, "merge");
assert.equal(fuzzyVerdict("baskinrobbins", "baskinrobin").verdict, "merge");
assert.equal(fuzzyVerdict("kwality", "kwalitywalls").verdict, "flag"); // one inside the other: a human decides
assert.equal(fuzzyVerdict("dairyday", "dairydelight").verdict, null);
assert.equal(fuzzyVerdict("hoco", "hocco").verdict, null); // too short to judge by spelling
// Real false merges seen in the first crawl: short names one letter apart are different businesses.
assert.equal(fuzzyVerdict("dreyers", "breyers").verdict, "flag");
assert.notEqual(fuzzyVerdict("cream", "creak").verdict, "merge");
assert.equal(fuzzyVerdict("friendlys", "friendly").verdict, "merge"); // possessive / plural
assert.notEqual(fuzzyVerdict("2024christmascoma", "2025christmascoma").verdict, "merge"); // numbers differ: a series
assert.notEqual(fuzzyVerdict("chocoladeletterx", "chocoladelettera").verdict, "merge"); // last letter: a series
// False merges from the Neon crawl's merge log: two edits at 10-11 letters, or one name extending the other.
for (const [a, b] of [["gelatobolo", "gelatoboy"], ["hexenherz", "hexenkerze"], ["vanilleeis", "vanilleet"],
  ["nocciola", "nocciolata"], ["cornettogo", "cornetto"], ["almendras", "almendrado"], ["biscottone", "biscotto"]]) {
  assert.notEqual(fuzzyVerdict(a, b).verdict, "merge", `${a} / ${b}`);
}
assert.equal(fuzzyVerdict("gellateriacallipo", "gelateriacallipo").verdict, "merge"); // one typo in a long name still merges
// Flavour families beyond English: Open Food Facts is mostly French, German, Italian and Spanish.
for (const [name, family] of [["Vanille", "Vanilla"], ["Chocolat", "Chocolate"], ["Fraise", "Strawberry"], ["Pistache", "Pista / Pistachio"],
  ["Citron", "Orange / Citrus"], ["Framboise", "Raspberry"], ["Café", "Coffee"], ["Noix De Coco", "Coconut"], ["Rhum Raisins", "Rum & Raisin"],
  ["Caramel Beurre Salé", "Salted Caramel"], ["Menthe Chocolat", "Mint Chocolate Chip"], ["Stracciatella", "Stracciatella"],
  ["Vainilla", "Vanilla"], ["Erdbeere", "Strawberry"], ["Nocciola", "Hazelnut / Nutella"], ["Fruits Rouges", "Berries (mixed)"]]) {
  const f = extractFlavour(name);
  assert.equal(f.family, family, name);
  assert.equal(f.verified, true, name);
}
assert.equal(flavourFamily("Moose Tracks"), null); // still kept, unverified, by extractFlavour
// Second round, from the Neon report's unverified list.
assert.equal(flavourFamily("Pomme"), "Apple");
assert.equal(flavourFamily("Schokoladen"), "Chocolate");
assert.equal(flavourFamily("Sorbetto Ai Limoni Di Sicilia"), "Orange / Citrus");
assert.equal(flavourFamily("Schokow"), "Chocolate");
assert.equal(flavourFamily("Marron"), "Chestnut");
assert.equal(flavourFamily("Sabor Nata"), "Cream / Fior di Latte");
assert.equal(flavourFamily("Furst-Puckler-Art"), "Neapolitan");
assert.equal(extractFlavour("Bûche Glacée Chocolat").name, "Chocolat");
assert.equal(extractFlavour("Vanille Eiscreme").name, "Vanille");
// Pack counts and articles don't make a new flavour.
for (const name of ["6 Caramel Beurre Sale", "Caramel Beurre Sale*6", "L' Caramel Beurre Sale", "8 Petits Caramel Beurre Sale"]) {
  assert.equal(extractFlavour(name).name, "Caramel Beurre Sale", name);
}
assert.equal(fuzzyVerdict("batonnetsvanille", "batonnetvanille").verdict, "merge");
assert.equal(extractFlavour("Bac Vanille De Madagascar Cg", { brandNames: ["Adelie"] }).name, "Vanille De Madagascar");
assert.equal(fuzzyVerdict("brightonicecream", "frightonicecream").verdict, "flag"); // first letter differs

assert.equal(normalizeFlavourName("Cookies 'n' Cream"), normalizeFlavourName("cookies & cream flavour"));
assert.equal(normalizeFlavourName("Choc Chip"), normalizeFlavourName("Chocolate chip"));

const f1 = extractFlavour("Amul Belgian Chocolate Ice Cream 500ml Tub", { brandNames: ["Amul"] });
assert.deepEqual([f1.name, f1.family, f1.verified], ["Belgian Chocolate", "Chocolate", true]);
const f2 = extractFlavour("Havmor Kokum Cooler Ice Cream 1L", { brandNames: ["Havmor"] });
assert.deepEqual([f2.name, f2.verified], ["Kokum Cooler", false]); // not in the lexicon: kept, flagged unverified
assert.deepEqual(Object.values((({ name, family, verified }) => ({ name, family, verified }))(extractFlavour("Havmor Rajbhog Ice Cream 1L", { brandNames: ["Havmor"] }))), ["Rajbhog", "Rajbhog", true]);
assert.equal(extractFlavour("Cookie Dough Vanilla Ice Cream with Chunks of Chocolate Chip Cookie Dough").name, "Cookie Dough Vanilla");
assert.equal(extractFlavour("Kwality Walls Ice Cream 700 ml", { brandNames: ["Kwality Wall's"] }), null);
// Neon fetch retries: network failures and 429/5xx gateway errors are retried, SQL errors (400) are not.
{
  const noWait = { sleep: async () => {}, retries: 3 };
  let calls = 0;
  const flaky = retryingFetch(async () => { if (++calls < 3) throw new TypeError("fetch failed"); return { status: 200 }; }, noWait);
  assert.equal((await flaky("u")).status, 200);
  assert.equal(calls, 3);
  calls = 0;
  const sqlError = retryingFetch(async () => { calls++; return { status: 400 }; }, noWait);
  assert.equal((await sqlError("u")).status, 400);
  assert.equal(calls, 1);
  calls = 0;
  const busy = retryingFetch(async () => { calls++; return { status: calls < 2 ? 503 : 200 }; }, noWait);
  assert.equal((await busy("u")).status, 200);
  const down = retryingFetch(async () => { throw new TypeError("fetch failed"); }, noWait);
  await assert.rejects(down("u"), /fetch failed/);
  const wrapped = new Error("Failed query: SELECT 1\nparams: ");
  wrapped.cause = new TypeError("fetch failed");
  assert.equal(describeError(wrapped), "Failed query: SELECT 1 (cause: fetch failed)");
}

// Range and pack words are not flavours (seen in the first Neon crawl).
assert.equal(extractFlavour("Klondike Snack Size Ice Cream Bars", { brandNames: ["Klondike"] }), null);
assert.equal(extractFlavour("Premium Quality Ice Cream"), null);
assert.equal(extractFlavour("Gelatelli Bio Mango Sorbet", { brandNames: ["Gelatelli"] }).name, "Mango");
assert.equal(extractFlavour("Classic Vanilla Ice Cream").name, "Vanilla");
assert.equal(extractFlavour("Kroger Cookies & Cream Sammies", { brandNames: ["Kroger"] }).name, "Cookies & Cream");

assert.equal(detectBaseType("Oatly oat frozen dessert"), "vegan");
assert.equal(detectBaseType("Mango Sorbet"), "sorbet");
assert.equal(detectBaseType("Kesar Pista Kulfi"), "kulfi");
assert.equal(detectBaseType("Vanilla ice cream", "en:ice-creams"), "dairy");
assert.equal(detectBaseType("Klondike Vanilla", "en:ice-creams-and-sorbets"), "dairy"); // the catch-all category is not a sorbet
assert.equal(detectFormat("Cornetto Double Chocolate Cone"), "cone");
assert.equal(detectFormat("Vanilla 700ml"), "tub");
assert.equal(parseSizeMl("4 x 100 ml"), 400);
assert.equal(parseSizeMl("1 L"), 1000);
assert.equal(parseSizeMl("16 fl oz"), 473);
assert.equal(parseSizeMl("367 g"), null);

// --- deduplication in the database --------------------------------------------------------------------
const handle = await openDb({ mode: "pglite", memory: true });
await migrateDb(handle);
const { db } = handle;
const store = new Store(db, { runId: null });
const count = async (table) => Number(rowsOf(await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table}`)))[0].n);

const amul = await store.company({ name: "Amul", country: "India", inferred: true });
assert.equal(amul.created, true);
const amul2 = await store.company({ name: "AMUL Ice Cream", website: "https://amul.com/" });
assert.deepEqual(amul2, { id: amul.id, created: false });
const amul3 = await store.company({ name: "Amul Pvt. Ltd." });
assert.equal(amul3.id, amul.id);
assert.equal(await count("companies"), 1);
const amulRow = rowsOf(await db.execute(sql`SELECT * FROM companies WHERE id = ${amul.id}`))[0];
assert.equal(amulRow.website, "https://amul.com/"); // blanks filled from the later record
assert.equal(amulRow.is_inferred, false); // a record that names the company for real upgrades the guess

// A one-letter misspelling merges, is remembered as an alias, and is logged.
const kw = await store.company({ name: "Kwality Wall's", country: "India" });
const kwTypo = await store.company({ name: "Kwality Wall", country: "India" });
assert.equal(kwTypo.id, kw.id);
const merges = rowsOf(await db.execute(sql`SELECT * FROM merge_log ORDER BY id`));
assert.equal(merges.length, 1);
assert.equal(merges[0].action, "merged");
assert.equal((await store.company({ name: "kwality wall" })).id, kw.id); // via the alias now, no new log row
assert.equal(rowsOf(await db.execute(sql`SELECT count(*)::int AS n FROM merge_log`))[0].n, 1);

// Close but different: kept apart, flagged for review.
const kwality = await store.company({ name: "Kwality", country: "India" });
assert.notEqual(kwality.id, kw.id);
assert.equal(rowsOf(await db.execute(sql`SELECT action FROM merge_log ORDER BY id DESC LIMIT 1`))[0].action, "flagged");

// Same spelling-distance, different country: not merged.
const other = await store.company({ name: "Kwality Wals", country: "Kenya" });
assert.notEqual(other.id, kw.id);

// Wikidata id beats the name.
const hd = await store.company({ name: "Häagen-Dazs", wikidataId: "Q1500567" });
assert.equal((await store.company({ name: "Haagen Dazs Shoppe Company", wikidataId: "Q1500567" })).id, hd.id);

// A brand moves from an inferred owner to a real one, and the orphaned guess is pruned.
const inferred = await store.company({ name: "Cornetto", inferred: true });
const cornetto = await store.brand({ name: "Cornetto", companyId: inferred.id });
const unilever = await store.company({ name: "Unilever", wikidataId: "Q157062" });
await store.brand({ name: "CORNETTO", companyId: unilever.id });
assert.equal(rowsOf(await db.execute(sql`SELECT company_id FROM brands WHERE id = ${cornetto.id}`))[0].company_id, unilever.id);
// ...but a guess never replaces a real owner.
const guess = await store.company({ name: "Some Guess", inferred: true });
await store.brand({ name: "Cornetto", companyId: guess.id });
assert.equal(rowsOf(await db.execute(sql`SELECT company_id FROM brands WHERE id = ${cornetto.id}`))[0].company_id, unilever.id);
assert.equal(await store.pruneOrphanInferredCompanies(), 2); // "Cornetto" and "Some Guess"
// A placeholder's country (where one product was sold) never fills in a real company's blank country;
// a real source still does. (Neon crawl: Unilever became "Czech Republic" this way.)
await store.company({ name: "Unilever", country: "Czech Republic", inferred: true });
assert.equal(rowsOf(await db.execute(sql`SELECT country FROM companies WHERE id = ${unilever.id}`))[0].country, null);
await store.company({ name: "Unilever", country: "United Kingdom" });
assert.equal(rowsOf(await db.execute(sql`SELECT country FROM companies WHERE id = ${unilever.id}`))[0].country, "United Kingdom");

// Flavours: unique per base type; unverified names are kept.
const choc = await store.flavour({ name: "Chocolate", baseType: "dairy", family: "Chocolate", verified: true });
assert.equal((await store.flavour({ name: "chocolate flavour", baseType: "dairy" })).id, choc.id);
assert.notEqual((await store.flavour({ name: "Chocolate", baseType: "vegan" })).id, choc.id);
const rajbhog = await store.flavour({ name: "Rajbhog", baseType: "dairy", verified: false });
assert.equal(rowsOf(await db.execute(sql`SELECT verified FROM flavours WHERE id = ${rajbhog.id}`))[0].verified, false);

// Products: barcode is the identity; a re-crawl updates instead of duplicating.
const brand = await store.brand({ name: "Amul", companyId: amul.id });
const p1 = await store.product({ brandId: brand.id, flavourId: choc.id, productName: "Amul Chocolate 1L", barcode: "8901262010017", size: "1 L" });
const p2 = await store.product({ brandId: brand.id, productName: "Amul Chocolate Ice Cream 1 L", barcode: "8901262010017", price: 250, currency: "INR", countries: ["india"] });
assert.equal(p2.id, p1.id);
assert.equal(p2.created, false);
const prod = rowsOf(await db.execute(sql`SELECT * FROM products WHERE id = ${p1.id}`))[0];
assert.equal(prod.flavour_id, choc.id); // kept: the second record had no flavour
assert.equal(Number(prod.price), 250);
assert.deepEqual(prod.countries, ["india"]);

// Sources: one row per (entity, source, url); freshness drives skipping.
await store.source("product", p1.id, { url: "https://world.openfoodfacts.org/product/8901262010017", sourceName: "openfoodfacts", raw: { a: 1 } });
await store.source("product", p1.id, { url: "https://world.openfoodfacts.org/product/8901262010017", sourceName: "openfoodfacts" });
assert.equal(await count("sources"), 1);
const fresh = await store.freshUrls("openfoodfacts", ["https://world.openfoodfacts.org/product/8901262010017", "https://x/1"], 7);
assert.deepEqual([...fresh], ["https://world.openfoodfacts.org/product/8901262010017"]);

// Checkpoints and the lookup cache.
await saveCheckpoint(db, "openfoodfacts", { page: 3 });
await saveCheckpoint(db, "openfoodfacts", { page: 4 });
assert.deepEqual(await getCheckpoint(db, "openfoodfacts"), { page: 4 });
await cachePut(db, "zomato", "k", { rating: 4.2 });
assert.deepEqual((await cacheGet(db, "zomato", "k", 60_000)).payload, { rating: 4.2 });
assert.equal(await cacheGet(db, "zomato", "missing", 60_000), null);

// --- the read side (/api/db/*) ------------------------------------------------------------------------
const hd2 = await store.brand({ name: "Häagen-Dazs", companyId: hd.id, country: "United States" });
await store.product({ brandId: hd2.id, flavourId: choc.id, productName: "Häagen-Dazs Belgian Chocolate", size: "460 ml", sizeMl: 460, price: 6.5, currency: "USD" });
await store.product({ brandId: hd2.id, flavourId: choc.id, productName: "Häagen-Dazs Belgian Chocolate", size: "100 ml", sizeMl: 100 });

const found = await search(db, { q: "hagen dazs", type: "all" });
assert.equal(found.results.brand.items[0].name, "Häagen-Dazs"); // typo + missing accent still finds it
assert.equal(found.results.company.items[0].id, hd.id);
const paged = await search(db, { q: "kwality", type: "company", page: 1, pageSize: 1 });
assert.equal(paged.items.length, 1);
assert.ok(paged.total >= 2);
await assert.rejects(search(db, { q: "a" }), QueryError);

const table = await lookupBrand(db, "Haagen Dazs");
assert.equal(table.found, true);
assert.equal(table.products.length, 1); // one row per flavour...
assert.deepEqual(table.products[0].sizes.map((s) => s.ml).sort((a, b) => a - b), [100, 460]); // ...with every size under it
assert.equal(table._meta.fromDatabase, true);
assert.equal((await lookupBrand(db, "Nonexistent Creamery")).found, false);

const indian = await listFlavours(db, { country: "india" });
assert.ok(indian.items.some((f) => f.id === choc.id)); // via the Amul product sold in India
assert.equal((await listFlavours(db, { base_type: "vegan" })).items.length, 1);
const company = await getCompany(db, unilever.id);
assert.ok(company.brands.some((b) => b.id === cornetto.id));
await assert.rejects(getCompany(db, 999999), (e) => e.status === 404);
const s = await stats(db);
assert.equal(s.totals.products, 3);

// db:reverify: flavours saved before the lexicon knew them become verified; nothing is deleted or downgraded.
{
  const { reverifyFlavours } = await import("../src/db/maintenance.js");
  const q = async (query) => rowsOf(await db.execute(query));
  await db.execute(sql`INSERT INTO flavours (name, normalized_name, base_type, verified) VALUES
    ('Fraise', 'fraise', 'sorbet', false), ('Moose Tracks', 'moosetracks', 'dairy', false)`);
  // A verified flavour whose stored family differs from today's guess is left alone (and not counted).
  await db.execute(sql`INSERT INTO flavours (name, normalized_name, base_type, family, verified) VALUES
    ('Caramel Beurre Sale', 'caramelbeurresale', 'dairy', 'Caramel', true)`);
  const before = (await q(sql`SELECT count(*)::int n FROM flavours`))[0].n;
  const verifiedBefore = (await q(sql`SELECT count(*)::int n FROM flavours WHERE verified`))[0].n;
  assert.ok((await reverifyFlavours(db)) >= 1);
  const rows = await q(sql`SELECT name, family, verified FROM flavours WHERE name IN ('Fraise', 'Moose Tracks') ORDER BY name`);
  assert.deepEqual(rows.map((r) => [r.name, r.family, r.verified]), [["Fraise", "Strawberry", true], ["Moose Tracks", null, false]]);
  assert.equal((await q(sql`SELECT count(*)::int n FROM flavours`))[0].n, before);
  assert.ok((await q(sql`SELECT count(*)::int n FROM flavours WHERE verified`))[0].n >= verifiedBefore + 1);
  assert.equal(await reverifyFlavours(db), 0); // a second run has nothing left to do
  assert.equal((await q(sql`SELECT family FROM flavours WHERE name = 'Caramel Beurre Sale'`))[0].family, "Caramel");
}

// cachedOnly never runs the live lookup: a brand shown from the database must not spend Tavily / Gemini calls.
{
  process.env.DATABASE_URL = ""; // this check must never reach a real database
  process.env.DB_DISABLED = "1";
  const { cached } = await import("../src/db/live.js");
  let live = 0;
  const fetchLive = async () => (live++, { figures: [1] });
  assert.equal(await cached("sales", "klondike", fetchLive, { cachedOnly: true }), null);
  assert.equal(live, 0);
  assert.deepEqual((await cached("sales", "klondike", fetchLive)).figures, [1]); // without it, the live lookup runs
  assert.equal(live, 1);
}

// --- cleanup: squashed-name merges, review list, guessed countries, junk flavours, seeds ------------------
{
  const m = await import("../src/db/maintenance.js");
  const q = async (query) => rowsOf(await db.execute(query));
  const id = async (query) => (await q(query))[0]?.id;

  assert.equal(m.squashName("Haagens dazs"), m.squashName("Häagen-Dazs"));
  assert.equal(m.squashName("Ben & Jerry"), m.squashName("Ben & Jerry's"));
  assert.equal(m.squashName("Gelato-Co."), m.squashName("gelato co"));
  assert.notEqual(m.squashName("Paleta loca"), m.squashName("Paleta Local"));
  assert.notEqual(m.squashName("Jacob"), m.squashName("Jacobs")); // one word: only an exact match merges
  assert.notEqual(m.squashName("Mes Petites Folies"), m.squashName("Les Petites Folies"));

  // Two spellings of one brand, each with its stand-in company and a product the other also has.
  const realCo = await id(sql`INSERT INTO companies (name, normalized_name, wikidata_id) VALUES ('Zeta Dairy', 'zetadairy', 'Q999001') RETURNING id`);
  const stand = await id(sql`INSERT INTO companies (name, normalized_name, is_inferred, country) VALUES ('Zetas Glace', 'zetasglace', true, 'France') RETURNING id`);
  const good = await id(sql`INSERT INTO brands (name, normalized_name, company_id) VALUES ('Zéta-Glace', 'zetaglace', ${realCo}) RETURNING id`);
  const bad = await id(sql`INSERT INTO brands (name, normalized_name, company_id, website) VALUES ('Zetas glace', 'zetasglace', ${stand}, 'https://zeta.test') RETURNING id`);
  const keep = await id(sql`INSERT INTO products (brand_id, product_name, dedup_key) VALUES (${good}, 'Vanilla', ${`n:${good}:vanilla:`}) RETURNING id`);
  const dupe = await id(sql`INSERT INTO products (brand_id, product_name, dedup_key) VALUES (${bad}, 'Vanilla', ${`n:${bad}:vanilla:`}) RETURNING id`);
  const moved = await id(sql`INSERT INTO products (brand_id, product_name, dedup_key) VALUES (${bad}, 'Mango', ${`n:${bad}:mango:`}) RETURNING id`);
  await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name) VALUES ('product', ${dupe}, 'https://off.test/1', 'openfoodfacts'),
    ('brand', ${bad}, 'https://off.test/b', 'openfoodfacts')`);
  // A near-miss the deduplicator held back stays apart (and goes to the review list).
  const loca = await id(sql`INSERT INTO brands (name, normalized_name, country) VALUES ('Paleta loca', 'paletaloca', 'Mexico') RETURNING id`);
  await db.execute(sql`INSERT INTO brands (name, normalized_name, country) VALUES ('Paleta Local', 'paletalocal', 'United States')`);
  await db.execute(sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action) VALUES ('brand', ${loca}, 'Paleta loca', 'Paleta Local', 0.8, 'flagged')`);

  const preview = await m.mergeSquashedDuplicates(db, { types: ["brand"], dryRun: true });
  assert.ok(preview.some((p) => p.keeper.id === good && p.loser.id === bad));
  assert.ok(await q(sql`SELECT 1 FROM brands WHERE id = ${bad}`).then((r) => r.length === 1)); // a preview changes nothing
  const merged = await m.mergeSquashedDuplicates(db, { types: ["brand"] });
  assert.ok(merged.some((p) => p.keeper.id === good && p.loser.id === bad));
  assert.equal((await q(sql`SELECT count(*)::int n FROM brands WHERE id = ${bad}`))[0].n, 0);
  const brand = (await q(sql`SELECT * FROM brands WHERE id = ${good}`))[0];
  assert.equal(brand.website, "https://zeta.test"); // blanks filled from the merged one
  assert.equal(brand.company_id, realCo); // the named owner kept
  assert.deepEqual((await q(sql`SELECT id FROM products WHERE brand_id = ${good} ORDER BY id`)).map((r) => r.id), [keep, moved]);
  assert.equal((await q(sql`SELECT dedup_key FROM products WHERE id = ${moved}`))[0].dedup_key, `n:${good}:mango:`);
  assert.equal((await q(sql`SELECT entity_id FROM sources WHERE url = 'https://off.test/1'`))[0].entity_id, keep);
  assert.equal((await q(sql`SELECT entity_id FROM aliases WHERE entity_type = 'brand' AND alias = 'zetasglace'`))[0].entity_id, good);
  assert.equal((await q(sql`SELECT count(*)::int n FROM companies WHERE id = ${stand}`))[0].n, 0); // its stand-in went too
  assert.equal((await q(sql`SELECT country FROM companies WHERE id = ${realCo}`))[0].country, null); // ...without its guessed country
  assert.equal((await q(sql`SELECT count(*)::int n FROM merge_log WHERE action = 'merged' AND kept_id = ${good} AND incoming_name = 'Zetas glace'`))[0].n, 1);
  // The store finds the merged spelling under the kept brand.
  assert.equal((await new Store(db).brand({ name: "Zetas glace" })).id, good);
  assert.equal((await m.mergeSquashedDuplicates(db, { types: ["brand"] })).length, 0); // nothing left to merge

  const review = await m.nearDuplicatesForReview(db);
  const pair = review.find((r) => r.nameA === "Paleta loca");
  assert.deepEqual([pair.nameB, pair.score, pair.countriesA, pair.countriesB], ["Paleta Local", "0.80", "Mexico", "United States"]);
  assert.match(m.toCsv([{ a: 'Ben "BJ", Jerry' }], [["a", "name A"]]), /^name A\n"Ben ""BJ"", Jerry"\n$/);

  // Guessed countries: cleared, then refilled only from what the lookup (Wikidata / own site) says.
  const lidl = await id(sql`INSERT INTO companies (name, normalized_name, country) VALUES ('Lidl Test', 'lidltest', 'France') RETURNING id`);
  const kept = await id(sql`INSERT INTO companies (name, normalized_name, country, wikidata_id) VALUES ('Backed Co', 'backedco', 'Italy', 'Q999002') RETURNING id`);
  await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name, raw_json)
    VALUES ('company', ${kept}, 'https://www.wikidata.org/wiki/Q999002', 'wikidata', '{"countries":["Italy"]}'::jsonb)`);
  const ghost = await id(sql`INSERT INTO companies (name, normalized_name, country) VALUES ('Ghost Co', 'ghostco', 'Spain') RETURNING id`);
  const seeded = await id(sql`INSERT INTO companies (name, normalized_name, country) VALUES ('Seeded Co', 'seededco', 'India') RETURNING id`);
  await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name) VALUES ('company', ${seeded}, 'https://seeded.test/', 'seeds')`);
  const suspects = (await m.companiesWithGuessedCountry(db)).map((c) => c.id);
  assert.ok(suspects.includes(lidl) && suspects.includes(ghost) && !suspects.includes(kept));
  assert.ok(!suspects.includes(seeded)); // a hand-checked seed list backs its country
  const lookup = async (c) => (c.id === lidl ? { country: "Germany", wikidataId: "Q999003", url: "https://www.wikidata.org/wiki/Q999003", sourceName: "wikidata" } : null);
  const changes = await m.refillGuessedCountries(db, lookup);
  assert.deepEqual(changes.filter((c) => [lidl, ghost].includes(c.id)).map((c) => [c.name, c.before, c.after]), [
    ["Ghost Co", "Spain", null], ["Lidl Test", "France", "Germany"],
  ]);
  assert.equal((await q(sql`SELECT wikidata_id FROM companies WHERE id = ${lidl}`))[0].wikidata_id, "Q999003");
  assert.equal((await q(sql`SELECT country FROM companies WHERE id = ${kept}`))[0].country, "Italy");
  assert.ok(!(await m.companiesWithGuessedCountry(db)).some((c) => c.id === lidl)); // now backed by its source

  // Junk flavours: only unverified ones no product uses.
  const [junk, used, known] = await Promise.all(
    ["Zzjunk", "Zzused", "Zzknown"].map((n, i) =>
      id(sql`INSERT INTO flavours (name, normalized_name, verified) VALUES (${n}, ${n.toLowerCase()}, ${i === 2}) RETURNING id`))
  );
  await db.execute(sql`UPDATE products SET flavour_id = ${used} WHERE id = ${keep}`);
  await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name) VALUES ('flavour', ${junk}, 'https://off.test/f', 'openfoodfacts')`);
  assert.ok((await m.junkFlavours(db)).some((f) => f.id === junk));
  assert.ok(!(await m.junkFlavours(db)).some((f) => [used, known].includes(f.id)));
  assert.ok((await m.deleteJunkFlavours(db)) >= 1);
  assert.deepEqual((await q(sql`SELECT id FROM flavours WHERE id IN (${junk}, ${used}, ${known}) ORDER BY id`)).map((r) => r.id), [used, known]);
  assert.equal((await q(sql`SELECT count(*)::int n FROM sources WHERE entity_type = 'flavour' AND entity_id = ${junk}`))[0].n, 0);
}

// Seeds: a hand-checked brand gets its maker and website, and a listed other spelling is merged into it.
{
  const { makeSeedsAdapter, loadSeeds } = await import("../src/crawler/adapters/seeds.js");
  const { runAdapter } = await import("../src/crawler/run.js");
  const q = async (query) => rowsOf(await db.execute(query));
  assert.ok(loadSeeds()[0].brands.some((b) => b.brand === "Amul" && b.website)); // the shipped list parses
  const store = new Store(db);
  await store.brand({ name: "Qulfi House" });
  const dupe = await store.brand({ name: "Qulfi Hous Original", country: "India" });
  const adapter = makeSeedsAdapter([{ file: "test.json", country: "India", brands: [
    { brand: "Qulfi House", company: "Qulfi Foods", website: "https://qulfi.test/", sameAs: ["Qulfi Hous Original"] },
  ] }]);
  const run = await runAdapter(db, adapter, { limit: 100, staleDays: 0, log: () => {} });
  assert.equal(run.status, "ok");
  const [b] = await q(sql`SELECT b.id, b.website, b.country, c.name company, c.country ccountry, c.is_inferred FROM brands b
    JOIN companies c ON c.id = b.company_id WHERE b.normalized_name = 'qulfihouse'`);
  assert.deepEqual([b.website, b.company, b.ccountry, b.is_inferred], ["https://qulfi.test/", "Qulfi Foods", "India", false]);
  assert.equal((await q(sql`SELECT count(*)::int n FROM brands WHERE id = ${dupe.id}`))[0].n, 0);
  assert.equal((await q(sql`SELECT url FROM sources WHERE entity_type = 'brand' AND entity_id = ${b.id} AND source_name = 'seeds'`))[0].url, "https://qulfi.test/");
  // A seed fills a missing country, and replaces a stored one only with fixCountry (same-named brands elsewhere stay).
  await store.brand({ name: "Snow Peak Cones", country: "Canada" });
  await store.brand({ name: "Bing Bong", country: "Canada" });
  await runAdapter(db, makeSeedsAdapter([{ file: "asia.json", brands: [
    { brand: "Snow Peak Cones", country: "Japan" }, { brand: "Bing Bong", country: "South Korea", fixCountry: true }, { brand: "Kem Test", country: "Vietnam" },
  ] }]), { limit: 100, staleDays: 0, log: () => {} });
  const countries = Object.fromEntries((await q(sql`SELECT name, country FROM brands WHERE name IN (${"Snow Peak Cones"}, ${"Bing Bong"}, ${"Kem Test"})`)).map((r) => [r.name, r.country]));
  assert.deepEqual(countries, { "Snow Peak Cones": "Canada", "Bing Bong": "South Korea", "Kem Test": "Vietnam" });
}

// Review tiers and a reviewer's decisions: merge (choosing the survivor) or keep apart for good.
{
  const m = await import("../src/db/maintenance.js");
  const q = async (query) => rowsOf(await db.execute(query));
  assert.equal(m.reviewTier({ type: "brand", score: "0.93", countriesA: "India", countriesB: "" }), 1);
  assert.equal(m.reviewTier({ type: "company", score: "0.95", countriesA: "France", countriesB: "France" }), 1);
  assert.equal(m.reviewTier({ type: "brand", score: "0.95", countriesA: "France", countriesB: "Italy" }), 2);
  assert.equal(m.reviewTier({ type: "brand", score: "0.80", countriesA: "", countriesB: "" }), 2);
  assert.equal(m.reviewTier({ type: "flavour", score: "0.99" }), 3);
  assert.deepEqual(m.parseCsv('\uFEFFdecision,name A\r\nmerge,"Ben ""BJ"", Jerry"\n\n,x\n'), [
    { decision: "merge", "name A": 'Ben "BJ", Jerry' }, { decision: "", "name A": "x" },
  ]);

  const mk = async (name) => (await q(sql`INSERT INTO brands (name, normalized_name) VALUES (${name}, ${name.toLowerCase().replace(/\W/g, "")}) RETURNING id`))[0].id;
  const [gelA, gelB, sunA, sunB] = [await mk("Gelvatelli Rev"), await mk("Gelatelli Rev"), await mk("Sun Dae Rev"), await mk("Sundae Ok Rev")];
  for (const [a, an, bn] of [[gelA, "Gelvatelli Rev", "Gelatelli Rev"], [sunA, "Sun Dae Rev", "Sundae Ok Rev"]]) {
    await db.execute(sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action) VALUES ('brand', ${a}, ${an}, ${bn}, 0.91, 'flagged')`);
  }
  const header = m.REVIEW_COLUMNS.map(([, t]) => t).join(",");
  const csv = [header,
    `merge,B,brand,Gelvatelli Rev,Gelatelli Rev,0.91,,,${gelA},${gelB}`,
    `keep,,brand,Sun Dae Rev,Sundae Ok Rev,0.91,,,${sunA},${sunB}`,
    `merge,,brand,Renamed Since,Gelatelli Rev,0.91,,,${gelA},${gelB}`,
    `maybe,,brand,Sun Dae Rev,Sundae Ok Rev,0.91,,,${sunA},${sunB}`,
    `,,brand,Sun Dae Rev,Sundae Ok Rev,0.91,,,${sunA},${sunB}`].join("\n");
  const preview = await m.applyReviewDecisions(db, m.parseCsv(csv), { dryRun: true });
  assert.deepEqual([preview.merged.length, preview.keptApart.length, preview.skipped, preview.problems.length], [1, 1, 1, 2]);
  assert.equal((await q(sql`SELECT count(*)::int n FROM brands WHERE id = ${gelA}`))[0].n, 1); // a dry run changes nothing
  const done = await m.applyReviewDecisions(db, m.parseCsv(csv));
  assert.equal(done.merged[0].keeper.id, gelB); // "keep" = B chose the survivor
  assert.equal((await q(sql`SELECT count(*)::int n FROM brands WHERE id = ${gelA}`))[0].n, 0);
  assert.equal((await new Store(db).brand({ name: "Gelvatelli Rev" })).id, gelB); // the merged name is an alias
  assert.equal((await q(sql`SELECT count(*)::int n FROM brands WHERE id IN (${sunA}, ${sunB})`))[0].n, 2);
  const review = await m.nearDuplicatesForReview(db);
  assert.ok(!review.some((r) => [r.nameA, r.nameB].includes("Sundae Ok Rev"))); // kept apart: not offered again
  assert.ok(!review.some((r) => [r.nameA, r.nameB].includes("Gelvatelli Rev")));
}

// Re-deriving flavours: a product saved under an old rule ("6 Caramel Beurre Salé" as its own flavour) moves to
// the flavour its name gives today; the flavour left with no products is then deleted.
{
  const m = await import("../src/db/maintenance.js");
  const q = async (query) => rowsOf(await db.execute(query));
  const brand = (await q(sql`INSERT INTO brands (name, normalized_name) VALUES ('Rederive Glaces', 'rederiveglaces') RETURNING id`))[0].id;
  const old = (await q(sql`INSERT INTO flavours (name, normalized_name, base_type) VALUES ('6 Caramel Beurre Sale', '6caramelbeurresale', 'dairy') RETURNING id`))[0].id;
  const p1 = (await q(sql`INSERT INTO products (brand_id, flavour_id, product_name, dedup_key) VALUES (${brand}, ${old}, '6 Caramel Beurre Salé', 'n:rd:1') RETURNING id`))[0].id;
  const p2 = (await q(sql`INSERT INTO products (brand_id, product_name, dedup_key) VALUES (${brand}, 'Rederive Glaces Pistache 500 ml', 'n:rd:2') RETURNING id`))[0].id;
  await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name) VALUES ('product', ${p1}, 'https://off.test/rd1', 'openfoodfacts')`);

  const preview = await m.rederiveFlavours(db, { dryRun: true, examples: 100 });
  const ex = preview.examples.find((e) => e.product === "6 Caramel Beurre Salé");
  assert.deepEqual([ex.before, ex.after, ex.kind], ["6 Caramel Beurre Sale", "Caramel Beurre Sale", "changed"]);
  assert.ok(preview.examples.some((e) => e.product.startsWith("Rederive Glaces Pistache") && e.kind === "added" && e.after === "Pistache"));
  assert.equal((await q(sql`SELECT flavour_id FROM products WHERE id = ${p1}`))[0].flavour_id, old); // the dry run wrote nothing

  const done = await m.rederiveFlavours(db);
  assert.ok(done.updated >= 2);
  const [r1] = await q(sql`SELECT f.name, f.base_type, f.verified FROM products p JOIN flavours f ON f.id = p.flavour_id WHERE p.id = ${p1}`);
  assert.deepEqual([r1.name, r1.base_type, r1.verified], ["Caramel Beurre Sale", "dairy", true]); // keeps its base type
  assert.equal((await q(sql`SELECT f.name FROM products p JOIN flavours f ON f.id = p.flavour_id WHERE p.id = ${p2}`))[0].name, "Pistache");
  const fid = (await q(sql`SELECT flavour_id FROM products WHERE id = ${p1}`))[0].flavour_id;
  assert.equal((await q(sql`SELECT count(*)::int n FROM sources WHERE entity_type = 'flavour' AND entity_id = ${fid} AND url = 'https://off.test/rd1'`))[0].n, 1);
  assert.ok((await m.unusedFlavours(db)).some((f) => f.id === old));
  assert.ok((await m.deleteJunkFlavours(db, { anyUnused: true })) >= 1);
  assert.equal((await q(sql`SELECT count(*)::int n FROM flavours WHERE id = ${old}`))[0].n, 0);
  assert.equal((await m.rederiveFlavours(db, { dryRun: true })).counts.changed, 0); // nothing left to move
}

// Hand-entered Indian flavours: valid rows import as cited products, template rows are skipped, bad rows are
// reported, and a re-import after editing the price updates the same product.
{
  const { manualRecords, parsePrice } = await import("../src/crawler/manual-flavours.js");
  const { parseCsv } = await import("../src/db/maintenance.js");
  const { ingest } = await import("../src/crawler/run.js");
  const q = async (query) => rowsOf(await db.execute(query));
  assert.deepEqual([parsePrice("₹ 1,250.00"), parsePrice("Rs. 60"), parsePrice("60/-"), parsePrice("")], [1250, 60, 60, null]);
  assert.ok(Number.isNaN(parsePrice("ask")));
  const csv = (price) => `brand,flavour,format,size,price,source_url
Manualo Dairy,Kesar Pista,cone,120 ml,₹${price},https://manualo.test/kesar
Manualo Dairy,,,,,
Manualo Dairy,Rajbhog,,,ask,https://manualo.test/rajbhog
,Mango,,,,https://manualo.test/mango
Manualo Dairy,Tender Coconut,,,,from the pack
`;
  const parsed = manualRecords(parseCsv(csv(30)));
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.problems.length, 3);
  assert.match(parsed.problems.join("\n"), /line 4 .*price "ask"/);
  assert.match(parsed.problems.join("\n"), /line 6 .*source_url/);
  const store = new Store(db);
  for (const r of parsed.records) await ingest(store, r);
  const read = async () => (await q(sql`SELECT p.product_name, p.format, p.size, p.size_ml, p.price, p.currency, p.countries, f.name flavour, f.family,
      (SELECT url FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name = 'manual') url
    FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id WHERE b.name = 'Manualo Dairy'`));
  const [row] = await read();
  assert.deepEqual([row.product_name, row.format, row.size, row.size_ml, Number(row.price), row.currency, row.countries, row.flavour, row.family, row.url],
    ["Kesar Pista Cone", "cone", "120 ml", 120, 30, "INR", ["India"], "Kesar Pista", "Kesar Pista", "https://manualo.test/kesar"]);
  for (const r of manualRecords(parseCsv(csv(35))).records) await ingest(new Store(db), r);
  const after = await read();
  assert.equal(after.length, 1); // the same product, updated
  assert.equal(Number(after[0].price), 35);
}

// Trailing language / country codes and dangling link words aren't part of a flavour; a targeted re-derive
// touches only the products they affect.
{
  const { hasTrailingNoise } = await import("../src/db/normalize.js");
  const m = await import("../src/db/maintenance.js");
  const q = async (query) => rowsOf(await db.execute(query));
  for (const [name, flavour] of [["Sorbet mangue passion fr", "Mangue Passion"], ["Fraise de", "Fraise"], ["Pistasj is", "Pistasj"],
    ["Paysanne de la", "Paysanne"], ["Vanille Tk", "Vanille"], ["Fior di latte", "Fior Di Latte"], ["Push Up", "Push Up"]]) {
    assert.equal(extractFlavour(name)?.name, flavour, name);
  }
  assert.equal(hasTrailingNoise("Mangue Passion Fr"), true);
  assert.equal(hasTrailingNoise("Fr"), false); // a one-word name is never stripped to nothing
  assert.equal(hasTrailingNoise("Fior Di Latte"), false);

  const brand = (await q(sql`INSERT INTO brands (name, normalized_name) VALUES ('Trailing Glacier', 'trailingglacier') RETURNING id`))[0].id;
  const fr = (await q(sql`INSERT INTO flavours (name, normalized_name, base_type) VALUES ('Mangue Passion Fr', 'manguepassionfr', 'sorbet') RETURNING id`))[0].id;
  const odd = (await q(sql`INSERT INTO flavours (name, normalized_name, base_type) VALUES ('Something Else', 'somethingelse', 'dairy') RETURNING id`))[0].id;
  const p1 = (await q(sql`INSERT INTO products (brand_id, flavour_id, product_name, dedup_key) VALUES (${brand}, ${fr}, 'Sorbet mangue passion fr', 'n:tr:1') RETURNING id`))[0].id;
  // Its stored flavour doesn't match its name, but nothing trails: --trailing leaves it alone.
  const p2 = (await q(sql`INSERT INTO products (brand_id, flavour_id, product_name, dedup_key) VALUES (${brand}, ${odd}, 'Chocolat noir', 'n:tr:2') RETURNING id`))[0].id;
  const only = (r) => hasTrailingNoise(r.product_name) || hasTrailingNoise(r.old_name);
  const done = await m.rederiveFlavours(db, { only });
  assert.equal(done.counts.products, 1);
  assert.equal((await q(sql`SELECT f.name FROM products p JOIN flavours f ON f.id = p.flavour_id WHERE p.id = ${p1}`))[0].name, "Mangue Passion");
  assert.equal((await q(sql`SELECT flavour_id FROM products WHERE id = ${p2}`))[0].flavour_id, odd);
}

// A site that refuses the crawler: the scan's table is filled from stored rows (Open Food Facts included) and the
// last cached Zomato menu, and says so. Pack labels come from stored Open Food Facts products, not a live search.
{
  process.env.DATABASE_URL = "";
  process.env.DB_DISABLED = "1";
  const { withStoredFallback } = await import("../src/db/live.js");
  const { fetchPackagedProducts } = await import("../src/openFoodFacts.js");
  const { ingest } = await import("../src/crawler/run.js");
  await ingest(new Store(db), {
    sourceName: "openfoodfacts", url: "https://world.openfoodfacts.org/product/890000000001",
    brand: { name: "Blocky Creamery" }, flavour: { name: "Kesar Pista", baseType: "dairy" },
    product: { productName: "Blocky Kesar Pista", barcode: "890000000001", size: "500 ml", ingredients: "Milk, sugar, pistachio" },
  });
  await cachePut(db, "zomato", "https://www.zomato.com/x/blocky", {
    outlets: [{ url: "https://www.zomato.com/x/blocky", menu: [{ name: "Tender Coconut", description: "seasonal" }, { name: "Kesar Pista" }] }],
  });
  const blocked = [{ url: "https://blocky.test/", reason: "robots", message: "its robots.txt asks crawlers to stay out" }];

  // Nothing read live: the stored table + the cached menu, without its duplicate flavour.
  const filled = await withStoredFallback(db, null, { brand: "Blocky Creamery", zomatoUrls: ["https://www.zomato.com/x/blocky"], blocked });
  assert.deepEqual(filled.products.map((p) => p.flavor), ["Kesar Pista", "Tender Coconut"]);
  assert.deepEqual([filled.brand, filled._meta.fallback.storedRows, filled._meta.fallback.zomatoMenuRows, filled._meta.fallback.openFoodFacts],
    ["Blocky Creamery", 1, 1, true]);
  assert.equal(filled._meta.blocked[0].reason, "robots");
  // A partial live result keeps its own rows first.
  const partial = { brand: "Blocky Creamery", products: [{ flavor: "Kesar Pista", sizes: [{ label: "1 L", price: 300 }] }], _meta: { pagesScanned: ["https://dmart.test"] } };
  const merged = await withStoredFallback(db, partial, { blocked });
  assert.equal(merged.products.length, 1);
  assert.equal(merged.products[0].sizes[0].label, "1 L");
  // Nothing stored and no menu: nothing to show.
  assert.equal(await withStoredFallback(db, null, { brand: "Nobody Gelato", blocked }), null);

  const labels = await fetchPackagedProducts("Blocky Creamery", { db });
  assert.deepEqual(labels, [{ name: "Blocky Kesar Pista", quantity: "500 ml", ingredients: "Milk, sugar, pistachio" }]);
  assert.deepEqual(await fetchPackagedProducts("Nobody Gelato", { db }), []);
}

// --- bulk-source citations: one per product, one per company --------------------------------------------------
{
  const { ingest } = await import("../src/crawler/run.js");
  const m = await import("../src/db/maintenance.js");
  const q = async (s) => rowsOf(await db.execute(s));
  const rec = (n) => ({
    sourceName: "usda", url: `https://fdc.test/food/${n}`, company: { name: "Citation Dairies Inc" }, brand: { name: "Citation Creamery" },
    product: { productName: `Citation Creamery Flavour ${n}`, barcode: `99900000000${n}` },
    flavour: { name: `Flavour ${n}`, normalizedName: `flavour ${n}`, verified: false, baseType: "dairy" },
  });
  const a = await ingest(new Store(db), rec(1));
  await ingest(new Store(db), rec(2)); // a fresh store: "already cited" must come from the database
  assert.deepEqual(await q(sql`SELECT entity_type, count(*)::int n FROM sources WHERE source_name = 'usda' AND url LIKE 'https://fdc.test/%' GROUP BY 1 ORDER BY 1`),
    [{ entity_type: "company", n: 1 }, { entity_type: "product", n: 2 }], "no brand / flavour citations, one company citation");

  const base = await m.pruneBulkCitations(db, { dryRun: true }); // rows earlier sections of this file wrote directly
  const baseRaw = await m.clearBulkRawJson(db, { dryRun: true });
  // Old-style rows, as written before the change: per-product brand, flavour and company citations, and raw payloads.
  const old = (type, id, url, source = "usda", raw = null) =>
    db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name, raw_json, license) VALUES (${type}, ${id}, ${url}, ${source}, ${raw}::jsonb, 'x')`);
  const brandId = a.brandIds[0];
  await old("brand", brandId, "https://fdc.test/old/1");
  await old("flavour", a.flavourId, "https://fdc.test/old/1");
  await old("company", a.companyId, "https://fdc.test/old/1");
  await old("company", a.companyId, "https://fdc.test/old/2");
  await old("brand", brandId, "https://wikidata.test/Q1", "wikidata");
  await old("company", a.companyId, "https://seeds.test/", "seeds");
  await old("product", a.productId, "https://off.test/raw", "openfoodfacts", JSON.stringify({ big: "payload" }));
  const firstUsda = (await q(sql`SELECT min(id)::int id FROM sources WHERE entity_type = 'company' AND entity_id = ${a.companyId} AND source_name = 'usda'`))[0].id;
  const seedsCite = (await q(sql`SELECT id FROM sources WHERE url = 'https://seeds.test/'`))[0].id;

  const expected = { brandFlavour: base.brandFlavour + 2, company: base.company + 2 };
  assert.deepEqual(await m.pruneBulkCitations(db, { dryRun: true }), expected);
  assert.deepEqual(await m.pruneBulkCitations(db), expected);
  assert.deepEqual(await q(sql`SELECT id, source_name FROM sources WHERE entity_type = 'company' AND entity_id = ${a.companyId} ORDER BY id`),
    [{ id: firstUsda, source_name: "usda" }, { id: seedsCite, source_name: "seeds" }], "the earliest USDA company citation stays; other sources untouched");
  assert.equal((await q(sql`SELECT count(*)::int n FROM sources WHERE entity_type = 'brand' AND entity_id = ${brandId}`))[0].n, 1, "the Wikidata brand citation stays");
  assert.deepEqual(await m.pruneBulkCitations(db), { brandFlavour: 0, company: 0 });

  assert.equal(await m.clearBulkRawJson(db, { dryRun: true }), baseRaw + 1);
  assert.equal(await m.clearBulkRawJson(db), baseRaw + 1);
  assert.equal(await m.clearBulkRawJson(db), 0);
  assert.equal((await q(sql`SELECT count(*)::int n FROM sources WHERE url = 'https://off.test/raw' AND raw_json IS NULL`))[0].n, 1);
}

// Competitors: city ("All India" brands count everywhere), segment, flavours, price per 100 ml, Zomato rating.
{
  const { competitors } = await import("../src/db/competitors.js");
  const store = new Store(db);
  const local = await store.brand({ name: "Cmp Local Creamery", country: "Testland", segment: "artisanal", cities: ["Bengaluru"] });
  await store.brand({ name: "Cmp National Dairy", country: "Testland", segment: "mass", cities: ["All India"] });
  await store.brand({ name: "Cmp Far Away", country: "Testland", segment: "mass", cities: ["Kolkata"] });
  await store.brand({ name: "Cmp Local Creamery", country: "Testland", cities: ["Mysuru"] }); // cities merge
  const fl = await store.flavour({ name: "Sitaphal", baseType: "dairy", verified: true });
  await store.product({ brandId: local.id, flavourId: fl.id, productName: "Cmp Sitaphal 500 ml", size: "500 ml", sizeMl: 500, price: 250, currency: "INR" });
  await db.execute(sql`INSERT INTO fetch_cache (source, key, payload) VALUES ('zomato', 'cmp-test', ${JSON.stringify({ outlets: [
    { url: "https://z/1", name: "Cmp Local Creamery", city: "Bangalore", ratings: [{ type: "Overall", rating: 4.5, reviewCount: 30 }] },
    { url: "https://z/2", name: "Cmp Local Creamery Koramangala", city: "Bangalore", ratings: [{ type: "Overall", rating: 3.5, reviewCount: 10 }] },
  ] })}::jsonb)`);
  let r = await competitors(db, { country: "Testland", city: "Bangalore" });
  assert.deepEqual(r.brands.map((b) => b.name), ["Cmp Local Creamery", "Cmp National Dairy"]);
  const lc = r.brands[0];
  assert.deepEqual([lc.flavours, lc.price100.min, lc.price100.currency, lc.zomato.rating, lc.zomato.outlets], [1, 50, "INR", 4.3, 2]);
  assert.deepEqual(lc.cities, ["Bengaluru", "Mysuru"]);
  assert.equal(r.brands[1].national, true);
  r = await competitors(db, { country: "Testland", segment: "mass" });
  assert.deepEqual(r.brands.map((b) => b.name).sort(), ["Cmp Far Away", "Cmp National Dairy"]);
  await assert.rejects(competitors(db, { segment: "luxury" }));
}

await handle.close();
console.log("Database / dedup checks passed.");
