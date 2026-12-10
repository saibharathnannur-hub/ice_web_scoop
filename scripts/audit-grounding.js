// Grounding audit for every product a language model extracted (products.extraction = 'llm'): re-fetch the
// brand's site (the pages the scan read: start page + flavour links + product feed) and the product's own
// source page, then check that the flavour name, the price and the size appear together in one page
// (src/grounding.js). Rows that pass keep the matching snippet as evidence; rows that fail (or whose site can't
// be fetched any more) become status "unverified" and are hidden from the site. Flavours whose every product is
// unverified are hidden too.
//
//   node scripts/audit-grounding.js            dry run: fetch, check, write review/grounding_report.csv
//   node scripts/audit-grounding.js --apply    also write status / evidence to the database
//
// Fetched pages are cached in .data/tmp/grounding-pages.json so --apply checks exactly what the dry run saw.
import "../src/env.js";
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { crawlSiteForFlavors } from "../src/fetchSite.js";
import { groundRow, preparePages } from "../src/grounding.js";
import { refreshFlavourStatus } from "../src/db/live.js";

const apply = process.argv.includes("--apply");
const refetch = process.argv.includes("--refetch");
const CACHE = path.resolve(".data/tmp/grounding-pages.json");
const REPORT = path.resolve("review/grounding_report.csv");
const PARALLEL = 4;

const handle = await openDb();
await migrateDb(handle);
const { db } = handle;
const q = async (s) => rowsOf(await db.execute(s));

const rows = await q(sql`SELECT p.id, p.flavour_id, p.product_name, p.size, p.size_ml, p.price, b.id AS brand_id, b.name AS brand,
    b.website, s.url AS source_url, s.raw_json->>'flavor' AS raw_name
  FROM products p JOIN brands b ON b.id = p.brand_id
  LEFT JOIN LATERAL (SELECT url, raw_json FROM sources WHERE entity_type = 'product' AND entity_id = p.id AND source_name = 'live-scan'
    ORDER BY fetched_at DESC LIMIT 1) s ON true
  WHERE p.extraction = 'llm' ORDER BY b.name, p.id`);
console.log(`LLM-extracted products: ${rows.length}`);

const byBrand = new Map();
for (const r of rows) {
  if (!byBrand.has(r.brand_id)) byBrand.set(r.brand_id, { brand: r.brand, website: r.website, rows: [] });
  byBrand.get(r.brand_id).rows.push(r);
}

const cache = !refetch && fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, "utf8")) : {};
const httpUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : null);

async function pagesFor(group) {
  const key = String(group.rows[0].brand_id);
  if (cache[key]) return cache[key];
  const starts = [...new Set([httpUrl(group.website), ...group.rows.map((r) => httpUrl(r.source_url))].filter(Boolean))];
  const pages = [];
  const errors = [];
  const seen = new Set();
  for (const [i, url] of starts.slice(0, 12).entries()) {
    try {
      // The brand's start page gets the full crawl (as the scan did); each product page just itself.
      const out = await crawlSiteForFlavors(url, { maxLinkedPages: i === 0 ? 8 : 0 });
      for (const p of out.pages) if (!seen.has(p.url)) { seen.add(p.url); pages.push({ url: p.url, text: p.text }); }
    } catch (e) {
      errors.push(`${url}: ${String(e.message || e).slice(0, 120)}`);
    }
  }
  cache[key] = { pages, errors };
  return cache[key];
}

const results = [];
const groups = [...byBrand.values()];
let next = 0;
async function worker() {
  while (next < groups.length) {
    const g = groups[next++];
    const { pages, errors } = await pagesFor(g);
    const prepared = preparePages(pages);
    for (const r of g.rows) {
      const check = groundRow({ name: r.raw_name || r.product_name, price: r.price, sizeMl: r.size_ml, sizeLabel: r.size }, prepared);
      results.push({ ...r, ok: check.ok, checks: check.checks, evidence: check.ok ? check.evidence : null, pagesRead: pages.length, fetchErrors: errors.length });
    }
    process.stdout.write(".");
  }
}
await Promise.all(Array.from({ length: PARALLEL }, worker));
console.log();
fs.mkdirSync(path.dirname(CACHE), { recursive: true });
fs.writeFileSync(CACHE, JSON.stringify(cache));

// Per-brand report.
const csv = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const per = new Map();
for (const r of results) {
  const b = per.get(r.brand) || { brand: r.brand, checked: 0, pass: 0, fail: 0, failName: 0, failPrice: 0, failSize: 0, pagesRead: r.pagesRead, unreachable: r.pagesRead === 0 };
  b.checked++;
  if (r.ok) b.pass++;
  else {
    b.fail++;
    if (!r.checks.name) b.failName++;
    else {
      if (r.checks.price === false) b.failPrice++;
      if (r.checks.size === false) b.failSize++;
    }
  }
  per.set(r.brand, b);
}
const lines = ["brand,checked,pass,fail,pass_pct,fail_name_not_found,fail_price_not_near_name,fail_size_not_near_name,pages_refetched,site_unreachable"];
for (const b of [...per.values()].sort((a, b) => b.checked - a.checked)) {
  lines.push([b.brand, b.checked, b.pass, b.fail, ((100 * b.pass) / b.checked).toFixed(0), b.failName, b.failPrice, b.failSize, b.pagesRead, b.unreachable ? "yes" : ""].map(csv).join(","));
}
fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, lines.join("\n") + "\n");
const rowLines = ["product_id,brand,name,size,size_ml,price,ok,name_found,price_found,size_found,evidence"];
for (const r of results) rowLines.push([r.id, r.brand, r.raw_name || r.product_name, r.size, r.size_ml, r.price, r.ok, r.checks.name, r.checks.price, r.checks.size, r.evidence].map(csv).join(","));
fs.writeFileSync(path.resolve("review/grounding_rows.csv"), rowLines.join("\n") + "\n");

const pass = results.filter((r) => r.ok).length;
console.log(`grounded ${pass} / ${results.length} (${((100 * pass) / results.length).toFixed(1)}%); unverified ${results.length - pass}`);
console.log(`brands ${per.size}; unreachable sites ${[...per.values()].filter((b) => b.unreachable).length}`);
for (const b of [...per.values()].sort((a, b) => b.checked - a.checked)) console.log(`  ${b.brand}: ${b.pass}/${b.checked}${b.unreachable ? " (site unreachable)" : ""}`);
console.log(`report: ${path.relative(process.cwd(), REPORT)}, review/grounding_rows.csv`);

if (!apply) {
  console.log("(dry run: nothing written; add --apply)");
} else {
  const BATCH = 500;
  for (let i = 0; i < results.length; i += BATCH) {
    const chunk = results.slice(i, i + BATCH);
    const values = sql.join(chunk.map((r) => sql`(${r.id}::int, ${r.ok ? "ok" : "unverified"}::text, ${r.evidence ? r.evidence.slice(0, 600) : null}::text)`), sql`, `);
    await db.execute(sql`UPDATE products p SET status = v.status, evidence = COALESCE(v.evidence, p.evidence) FROM (VALUES ${values}) AS v(id, status, evidence) WHERE p.id = v.id`);
  }
  const flavourIds = [...new Set(results.map((r) => r.flavour_id).filter(Boolean))];
  for (let i = 0; i < flavourIds.length; i += 1000) await refreshFlavourStatus(db, flavourIds.slice(i, i + 1000));
  const [f] = await q(sql`SELECT count(*)::int AS n FROM flavours WHERE status = 'unverified'`);
  console.log(`applied: ${results.length} products updated; flavours now hidden: ${f.n}`);
}
await handle.close?.();
