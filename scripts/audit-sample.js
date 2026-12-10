// Random audit: 50 random rows per source, re-fetched from the source and compared field by field.
//
//   openfoodfacts  the product page (world.openfoodfacts.org/product/<code>; /api is disallowed by robots.txt):
//                  name, nutrition per 100 g (kcal, fat, saturated fat, carbohydrates, sugars, proteins)
//   usda           FoodData Central API (api.nal.usda.gov, DEMO_KEY): name, barcode, size, nutrition
//   openprices     Open Prices API /api/v1/prices/<id>: price, currency, date, barcode
//   wikidata       Special:EntityData/<Q>.json: name (any label), website, founding year
//   brandsites     the product's page, re-fetched: name, price and size found together (src/grounding.js)
//   live-scan      LLM rows (all statuses): the product's source page re-fetched and grounded the same way
//
//   node scripts/audit-sample.js [--per=50]
//
// Writes review/audit_sample.csv (one line per sampled row, mismatches spelled out, 20 rows marked spot_check=yes)
// and review/audit_accuracy.csv (accuracy per source). Reads only; changes nothing in the database.
import "../src/env.js";
import fs from "node:fs";
import * as cheerio from "cheerio";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { politeFetch } from "../src/crawler/http.js";
import { recordFromFood } from "../src/crawler/adapters/usda.js";
import { crawlSiteForFlavors } from "../src/fetchSite.js";
import { groundRow, normalizeForMatch } from "../src/grounding.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const PER = Number(args.per || 50);

const handle = await openDb();
const { db } = handle;
const q = async (s) => rowsOf(await db.execute(s));

// ------------------------------------------------------------------------------------------------ comparing
const NUTRIENTS = ["energy_kcal", "fat", "saturated_fat", "carbohydrates", "sugars", "proteins"];
const toNum = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
/** Two numbers agree within 2% (or 0.15 absolute, for rounding of small values). */
const numEq = (a, b) => Math.abs(a - b) <= Math.max(0.15, 0.02 * Math.max(Math.abs(a), Math.abs(b)));
const nameKey = (s) => normalizeForMatch(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const nameEq = (a, b) => {
  const x = nameKey(a);
  const y = nameKey(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
};
const digits = (s) => String(s ?? "").replace(/\D/g, "").replace(/^0+/, "");
const hostOf = (u) => {
  try {
    return new URL(/^https?:/i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};

/** fields: [{ field, stored, live, eq }]; a field with no stored value or no live value is skipped (not compared). */
function compare(fields) {
  const out = [];
  for (const f of fields) {
    if (f.stored == null || f.stored === "") continue;
    if (f.live == null || f.live === "") {
      out.push({ ...f, ok: false, missing: true });
      continue;
    }
    out.push({ ...f, ok: f.eq(f.stored, f.live) });
  }
  return out;
}

const results = []; // { source, id, name, url, fields: [...], error }
const record = (source, row, url, fields, error = null) => results.push({ source, id: row.id, name: row.name, url, fields: error ? [] : fields, error });

// ------------------------------------------------------------------------------------------------ Open Food Facts
function offNutrition(html) {
  const $ = cheerio.load(html);
  const out = {};
  const want = { energy: "energy_kcal", fat: "fat", "saturated fat": "saturated_fat", carbohydrates: "carbohydrates", sugars: "sugars", proteins: "proteins" };
  $("table tr").each((_, tr) => {
    const cells = $(tr).find("td");
    if (cells.length < 2) return;
    const label = $(cells[0]).text().replace(/\s+/g, " ").trim().toLowerCase();
    const key = want[label];
    if (!key || out[key] != null) return;
    const value = $(cells[1]).text().replace(/\s+/g, " ").trim().replace(/,(?=\d{3}\b)/g, "");
    const m = key === "energy_kcal" ? value.match(/([\d.]+)\s*kcal/) : value.match(/([<~]?\s*)([\d.]+)\s*(m?g)/);
    if (!m) return;
    out[key] = key === "energy_kcal" ? Number(m[1]) : Number(m[2]) / (m[3] === "mg" ? 1000 : 1);
  });
  const title = $("title").text().split(/\s+[–-]\s+/)[0].trim();
  return { name: title, nutrition: out };
}

async function auditOff() {
  const rows = await q(sql`SELECT p.id, p.product_name AS name, p.barcode, n.energy_kcal, n.fat, n.saturated_fat, n.carbohydrates, n.sugars, n.proteins, n.source_name AS nsrc
    FROM products p LEFT JOIN nutrition n ON n.product_id = p.id
    WHERE p.barcode IS NOT NULL
      AND EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name = 'openfoodfacts')
      AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name NOT IN ('openfoodfacts', 'openprices'))
    ORDER BY random() LIMIT ${PER}`);
  for (const r of rows) {
    const url = `https://world.openfoodfacts.org/product/${r.barcode}`;
    try {
      const html = await politeFetch(url, { headers: { "accept-language": "en" } });
      const live = offNutrition(html);
      const fields = [{ field: "name", stored: r.name, live: live.name, eq: nameEq }];
      if (r.nsrc === "openfoodfacts") for (const k of NUTRIENTS) fields.push({ field: k, stored: toNum(r[k]), live: toNum(live.nutrition[k]), eq: numEq });
      record("openfoodfacts", r, url, compare(fields));
    } catch (e) {
      record("openfoodfacts", r, url, [], String(e.message || e).slice(0, 120));
    }
  }
}

// ------------------------------------------------------------------------------------------------ USDA
async function auditUsda() {
  const rows = await q(sql`SELECT p.id, p.product_name AS name, p.barcode, p.size, s.url, n.energy_kcal, n.fat, n.saturated_fat, n.carbohydrates, n.sugars, n.proteins, n.source_name AS nsrc
    FROM products p JOIN sources s ON s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name = 'usda'
    LEFT JOIN nutrition n ON n.product_id = p.id
    WHERE NOT EXISTS (SELECT 1 FROM sources o WHERE o.entity_type = 'product' AND o.entity_id = p.id AND o.source_name NOT IN ('usda', 'openprices'))
    ORDER BY random() LIMIT ${PER}`);
  for (const r of rows) r.fdcId = (r.url.match(/food-details\/(\d+)/) || [])[1];
  const ok = rows.filter((r) => r.fdcId);
  for (let i = 0; i < ok.length; i += 20) {
    const chunk = ok.slice(i, i + 20);
    let foods = [];
    try {
      const key = process.env.USDA_API_KEY || "DEMO_KEY";
      foods = await politeFetch(`https://api.nal.usda.gov/fdc/v1/foods?fdcIds=${chunk.map((r) => r.fdcId).join(",")}&format=full&api_key=${key}`, { as: "json" });
    } catch (e) {
      for (const r of chunk) record("usda", r, r.url, [], String(e.message || e).replace(/api_key=[^&\s]+/g, "api_key=…").slice(0, 120));
      continue;
    }
    const byId = new Map((foods || []).map((f) => [String(f.fdcId), f]));
    for (const r of chunk) {
      const food = byId.get(r.fdcId);
      if (!food) {
        record("usda", r, r.url, [], "not returned by the API (withdrawn?)");
        continue;
      }
      const rec = recordFromFood(food);
      const fields = [
        { field: "name", stored: r.name, live: rec?.product.productName ?? food.description, eq: nameEq },
        { field: "barcode", stored: r.barcode, live: food.gtinUpc, eq: (a, b) => digits(a) === digits(b) || digits(a).endsWith(digits(b)) || digits(b).endsWith(digits(a)) },
        { field: "size", stored: r.size, live: rec?.product.size ?? food.packageWeight, eq: (a, b) => nameKey(a) === nameKey(b) },
      ];
      if (r.nsrc === "usda" && rec?.nutrition) for (const k of NUTRIENTS) {
        const camel = k.replace(/_(\w)/g, (_, c) => c.toUpperCase());
        fields.push({ field: k, stored: toNum(r[k]), live: toNum(rec.nutrition[camel]), eq: numEq });
      }
      record("usda", r, r.url, compare(fields));
    }
  }
}

// ------------------------------------------------------------------------------------------------ Open Prices
async function auditOpenPrices() {
  const rows = await q(sql`SELECT pr.id, p.product_name AS name, p.barcode, pr.price, pr.currency, pr.date, pr.external_id, pr.source_url
    FROM prices pr JOIN products p ON p.id = pr.product_id WHERE pr.source_name = 'openprices' ORDER BY random() LIMIT ${PER}`);
  for (const r of rows) {
    const url = r.source_url || `https://prices.openfoodfacts.org/prices/${r.external_id}`;
    try {
      const live = await politeFetch(`https://prices.openfoodfacts.org/api/v1/prices/${r.external_id}`, { as: "json" });
      record("openprices", r, url, compare([
        { field: "price", stored: toNum(r.price), live: toNum(live.price), eq: numEq },
        { field: "currency", stored: r.currency, live: live.currency, eq: (a, b) => String(a).toUpperCase() === String(b).toUpperCase() },
        { field: "date", stored: r.date, live: String(live.date || "").slice(0, 10), eq: (a, b) => a === b },
        { field: "barcode", stored: r.barcode, live: live.product_code, eq: (a, b) => digits(a) === digits(b) || digits(a).endsWith(digits(b)) || digits(b).endsWith(digits(a)) },
      ]));
    } catch (e) {
      record("openprices", r, url, [], String(e.message || e).slice(0, 120));
    }
  }
}

// ------------------------------------------------------------------------------------------------ Wikidata
async function auditWikidata() {
  const rows = await q(sql`SELECT * FROM (
      SELECT DISTINCT ON (x.kind, x.id) x.* FROM (
        SELECT 'company' AS kind, c.id, c.name, c.website, c.founded_year, s.url FROM companies c
          JOIN sources s ON s.entity_type = 'company' AND s.entity_id = c.id AND s.source_name = 'wikidata'
        UNION ALL
        SELECT 'brand', b.id, b.name, b.website, NULL, s.url FROM brands b
          JOIN sources s ON s.entity_type = 'brand' AND s.entity_id = b.id AND s.source_name = 'wikidata') x) y
    ORDER BY random() LIMIT ${PER}`);
  for (const r of rows) {
    const qid = (r.url.match(/(Q\d+)/) || [])[1];
    r.id = `${r.kind}:${r.id}`;
    try {
      const data = await politeFetch(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`, { as: "json" });
      const ent = Object.values(data.entities || {})[0] || {};
      const labels = [...Object.values(ent.labels || {}), ...Object.values(ent.aliases || {}).flat()].map((l) => l.value);
      const sites = (ent.claims?.P856 || []).map((c) => c.mainsnak?.datavalue?.value).filter(Boolean);
      const years = (ent.claims?.P571 || []).map((c) => Number(String(c.mainsnak?.datavalue?.value?.time || "").slice(1, 5))).filter((y) => y > 1000);
      record("wikidata", r, r.url, compare([
        { field: "name", stored: r.name, live: labels.join(" | "), eq: (a) => labels.some((l) => nameEq(a, l)) },
        // The stored website may come from the brand's own site check; Wikidata need only list the same host.
        { field: "website", stored: sites.length ? r.website : null, live: sites.join(" "), eq: (a) => sites.some((s) => hostOf(s) === hostOf(a)) },
        { field: "founded_year", stored: r.founded_year, live: years.length ? years.join(" ") : null, eq: (a) => years.includes(Number(a)) },
      ]));
    } catch (e) {
      record("wikidata", r, r.url, [], String(e.message || e).slice(0, 120));
    }
  }
}

// ------------------------------------------------------------------------------------------------ brand sites + LLM
async function auditPages(source, where) {
  const rows = await q(sql`SELECT p.id, p.product_name AS name, p.size, p.size_ml, p.price, p.status, s.url, s.raw_json->>'flavor' AS raw_name
    FROM products p JOIN LATERAL (SELECT url, raw_json FROM sources WHERE entity_type = 'product' AND entity_id = p.id AND source_name = ${source}
      ORDER BY fetched_at DESC LIMIT 1) s ON true
    WHERE ${where} ORDER BY random() LIMIT ${PER}`);
  const pagesByUrl = new Map();
  for (const r of rows) {
    if (!/^https?:/i.test(r.url)) {
      record(source, r, r.url, [], "no page URL stored");
      continue;
    }
    try {
      if (!pagesByUrl.has(r.url)) pagesByUrl.set(r.url, (await crawlSiteForFlavors(r.url, { maxLinkedPages: 0 })).pages);
      const pages = pagesByUrl.get(r.url);
      const g = groundRow({ name: r.raw_name || r.name, price: r.price, sizeMl: r.size_ml, sizeLabel: r.size }, pages);
      const bool = (field, v, stored) => (v == null ? [] : [{ field, stored, live: v ? stored : "(not on page)", eq: () => v }]);
      const fields = [...bool("name", g.checks.name, r.raw_name || r.name), ...bool("price", g.checks.price, r.price), ...bool("size", g.checks.size, r.size || r.size_ml)];
      record(source, { ...r, name: `${r.raw_name || r.name}${r.status === "unverified" ? " [hidden]" : ""}` }, r.url, compare(fields));
    } catch (e) {
      record(source, r, r.url, [], String(e.message || e).slice(0, 120));
    }
  }
}

// ------------------------------------------------------------------------------------------------ run
const steps = [
  ["openfoodfacts", auditOff],
  ["usda", auditUsda],
  ["openprices", auditOpenPrices],
  ["wikidata", auditWikidata],
  ["brandsites", () => auditPages("brandsites", sql`p.extraction <> 'llm'`)],
  ["live-scan (LLM)", () => auditPages("live-scan", sql`p.extraction = 'llm'`)],
];
for (const [name, fn] of steps) {
  if (args.only && !String(args.only).split(",").some((o) => name.startsWith(o))) continue;
  const before = results.length;
  await fn();
  console.log(`${name}: ${results.length - before} rows audited`);
}
for (const r of results) if (r.source === "live-scan") r.source = "live-scan (LLM)";

// Accuracy: fields that matched / fields compared; rows where every compared field matched; rows the source
// no longer serves (fetch failed) are counted apart, not as errors.
const csv = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const summary = [];
for (const [name] of steps) {
  const rs = results.filter((r) => r.source === name);
  const reached = rs.filter((r) => !r.error && r.fields.length);
  const fields = reached.flatMap((r) => r.fields);
  const okFields = fields.filter((f) => f.ok).length;
  const okRows = reached.filter((r) => r.fields.every((f) => f.ok)).length;
  const byField = {};
  for (const f of fields) {
    byField[f.field] ??= { n: 0, ok: 0 };
    byField[f.field].n++;
    if (f.ok) byField[f.field].ok++;
  }
  summary.push({
    source: name,
    sampled: rs.length,
    refetched: reached.length,
    unreachable: rs.length - reached.length,
    field_accuracy_pct: fields.length ? ((100 * okFields) / fields.length).toFixed(1) : "",
    row_accuracy_pct: reached.length ? ((100 * okRows) / reached.length).toFixed(1) : "",
    by_field: Object.entries(byField).map(([k, v]) => `${k} ${v.ok}/${v.n}`).join("; "),
  });
}
fs.mkdirSync("review", { recursive: true });
const sumCols = ["source", "sampled", "refetched", "unreachable", "field_accuracy_pct", "row_accuracy_pct", "by_field"];
fs.writeFileSync("review/audit_accuracy.csv", [sumCols.join(","), ...summary.map((s) => sumCols.map((c) => csv(s[c])).join(","))].join("\n") + "\n");

// 20 rows for a hand spot-check, spread over the sources (and including a mismatch where there is one).
const spot = new Set();
const perSource = Math.ceil(20 / steps.length);
for (const [name] of steps) {
  const rs = results.filter((r) => r.source === name && !r.error);
  const bad = rs.filter((r) => r.fields.some((f) => !f.ok));
  for (const r of [...bad.slice(0, 1), ...rs].slice(0, perSource + 1)) if (spot.size < 20 && ![...spot].some((s) => s === r)) spot.add(r);
}
const show = (v) => (v == null ? "" : String(v).slice(0, 80));
const lines = ["source,row_id,name,source_url,fields_compared,fields_matched,all_match,mismatches,fetch_error,spot_check"];
for (const r of results) {
  const bad = r.fields.filter((f) => !f.ok).map((f) => `${f.field}: stored ${show(f.stored)} / source ${f.missing ? "(missing)" : show(f.live)}`);
  lines.push([r.source, r.id, r.name, r.url, r.fields.length, r.fields.filter((f) => f.ok).length, r.error ? "" : !bad.length, bad.join(" | "), r.error, spot.has(r) ? "yes" : ""].map(csv).join(","));
}
fs.writeFileSync("review/audit_sample.csv", lines.join("\n") + "\n");
console.table(summary.map(({ by_field, ...s }) => s));
for (const s of summary) console.log(`  ${s.source}: ${s.by_field}`);
console.log("wrote review/audit_sample.csv (20 rows marked spot_check=yes) and review/audit_accuracy.csv");
await handle.close?.();
