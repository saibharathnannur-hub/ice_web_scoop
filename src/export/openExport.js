// The open dataset: every openly licensed record (ODbL / CC0 / public domain) as CSV, Parquet and gzipped JSON.
//
// What goes in, field by field (see DATASHEET.md):
//   - a product only if at least one of its sources is open (Open Food Facts, Open Prices, USDA, Wikidata, seeds);
//     its ingredient text only if that text came from an open source; no scraped pack price (`products.price`);
//     the image as a URL only, never the image itself
//   - brands and companies with an open source, or that an exported product needs; no Wikipedia descriptions
//     (CC-BY-SA does not fold into ODbL)
//   - ranked ingredients and nutrition only from open sources; prices only with an open licence (no retailer pages)
//   - one source row (name, URL, licence) per open source of every exported record, for attribution
// Zomato, brand-site scans and live scans are proprietary and never exported.
//
// Data trust (src/db/provenance.js, DATASHEET.md): a product is exported only when its fields weren't read by a
// language model (extraction <> 'llm'), it isn't hidden as unverified, and no proprietary source wrote it. Every
// product, ingredient, nutrition and price row carries `extraction`, `quality_flags` and `confidence`
// (high = API / structured source and plausible; medium = estimated %, OCR-flagged text, label text split here,
// or a soft plausibility flag; low = a hard plausibility flag). `exportOpen(db, dir, { highOnly: true })` writes
// the high-confidence-only set (for training models): high products and only their high rows.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { sql } from "drizzle-orm";
import { rowsOf } from "../db/client.js";
import { OPEN_LICENSES, PROPRIETARY_URL_PATTERN, SOURCE_LICENSES } from "../db/licenses.js";
import { productConfidence, rowConfidence } from "../db/provenance.js";

const PAGE = 5000;

const OPEN_LICENSE_LIST = [...OPEN_LICENSES];
const OPEN_SOURCE_NAMES = Object.keys(SOURCE_LICENSES).filter((s) => OPEN_LICENSES.has(SOURCE_LICENSES[s]));
const inList = (values) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const OPEN_LICENSE = sql`(${inList(OPEN_LICENSE_LIST)})`;
const OPEN_SOURCE = sql`(${inList(OPEN_SOURCE_NAMES)})`;
// A Zomato or Google Shopping URL is proprietary even if its row's licence says otherwise.
const OPEN_URL = (col) => sql`COALESCE(${sql.raw(col)}, '') !~* ${PROPRIETARY_URL_PATTERN}`;

// A product is open when one of its sources is open, none is proprietary, no model read its fields and it isn't
// hidden as unverified. highOnly: and its confidence is "high".
const productFilter = ({ highOnly = false } = {}) => sql`(EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.license IN ${OPEN_LICENSE} AND ${OPEN_URL("s.url")})
  AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id
    AND (COALESCE(s.license, CASE WHEN s.source_name IN ${OPEN_SOURCE} THEN 'ODbL-1.0' ELSE 'proprietary' END) NOT IN ${OPEN_LICENSE} OR NOT ${OPEN_URL("s.url")})
    AND s.raw_json->>'pricesOnly' IS DISTINCT FROM 'true')
  AND p.status <> 'unverified' AND p.extraction IS DISTINCT FROM 'llm'${highOnly ? sql` AND ${HIGH_PRODUCT}` : sql``})`;
// products.confidence is set by scripts/audit-trust.js; a row stored since then gets the same rule here
// (provenance.js#productConfidence: API / structured / manual, status ok, no quality flag, ingredient text not OCR-flagged).
const HIGH_PRODUCT = sql`COALESCE(p.confidence, CASE WHEN p.extraction IN ('api', 'structured', 'manual') AND p.status = 'ok'
    AND COALESCE(cardinality(p.quality_flags), 0) = 0 AND COALESCE(p.ingredients_quality, 1) >= 0.75 THEN 'high' END) = 'high'`;

const list = (v) => (v == null ? [] : Array.isArray(v) ? v : parsePgArray(v));
const pConf = (r) => r.confidence || productConfidence({ extraction: r.extraction, status: r.status, evidence: r.has_evidence, qualityFlags: list(r.quality_flags), ingredientsQuality: r.ingredients_quality });

// Column types: string | int | float | bool | timestamp | list (string array; joined with "|" in CSV).
// derive(row): computed columns (confidence). keep(row): false drops a row (high-only export).
export function tablesFor({ highOnly = false } = {}) {
  const OPEN_PRODUCT = productFilter({ highOnly });
  const OPEN_PRODUCT_IDS = sql`(SELECT p.id FROM products p WHERE ${OPEN_PRODUCT})`;
  const OPEN_BRAND_IDS = highOnly
    ? sql`(SELECT p.brand_id FROM products p WHERE ${OPEN_PRODUCT})`
    : sql`(
    SELECT b.id FROM brands b WHERE b.status <> 'unverified' AND EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'brand' AND s.entity_id = b.id AND s.license IN ${OPEN_LICENSE} AND ${OPEN_URL("s.url")})
    UNION SELECT p.brand_id FROM products p WHERE ${OPEN_PRODUCT})`;
  const OPEN_COMPANY_IDS = highOnly
    ? sql`(SELECT b.company_id FROM brands b WHERE b.id IN ${OPEN_BRAND_IDS} AND b.company_id IS NOT NULL)`
    : sql`(
    SELECT c.id FROM companies c WHERE EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'company' AND s.entity_id = c.id AND s.license IN ${OPEN_LICENSE} AND ${OPEN_URL("s.url")})
    UNION SELECT b.company_id FROM brands b WHERE b.id IN ${OPEN_BRAND_IDS} AND b.company_id IS NOT NULL)`;
  const OPEN_FLAVOUR_IDS = sql`(SELECT p.flavour_id FROM products p WHERE ${OPEN_PRODUCT})`;
  const keepHigh = highOnly ? (row) => row.confidence === "high" : null;

  return [
  {
    name: "companies",
    columns: { id: "int", name: "string", country: "string", website: "string", parent_company: "string", parent_company_id: "int", founded_year: "int", wikidata_id: "string" },
    page: (after) => sql`SELECT c.id, c.name, c.country, c.website, c.parent_company, c.parent_company_id, c.founded_year, c.wikidata_id
      FROM companies c WHERE c.id IN ${OPEN_COMPANY_IDS} AND c.id > ${after} ORDER BY c.id LIMIT ${PAGE}`,
  },
  {
    name: "brands",
    columns: { id: "int", name: "string", company_id: "int", country: "string", website: "string", wikidata_id: "string" },
    page: (after) => sql`SELECT b.id, b.name, CASE WHEN b.company_id IN ${OPEN_COMPANY_IDS} THEN b.company_id END AS company_id, b.country, b.website, b.wikidata_id
      FROM brands b WHERE b.id IN ${OPEN_BRAND_IDS} AND b.id > ${after} ORDER BY b.id LIMIT ${PAGE}`,
  },
  {
    name: "flavours",
    columns: { id: "int", name: "string", family: "string", base_type: "string", verified: "bool" },
    page: (after) => sql`SELECT f.id, f.name, f.family, f.base_type, f.verified FROM flavours f
      WHERE f.id IN ${OPEN_FLAVOUR_IDS} AND f.status <> 'unverified' AND f.id > ${after} ORDER BY f.id LIMIT ${PAGE}`,
  },
  {
    name: "products",
    columns: {
      id: "int", barcode: "string", product_name: "string", brand_id: "int", brand: "string", flavour_id: "int", flavour: "string",
      flavour_family: "string", base_type: "string", format: "string", size: "string", quantity: "float", quantity_unit: "string",
      countries: "list", ingredients_text: "string", ingredients_source: "string", ingredients_quality: "float", image_url: "string",
      sources: "list", licenses: "list", extraction: "string", quality_flags: "list", confidence: "string", updated_at: "timestamp",
    },
    derive: (r) => ({ ...r, confidence: pConf(r) }),
    keep: keepHigh,
    page: (after) => sql`SELECT p.id, p.barcode, p.product_name, p.brand_id, b.name AS brand, p.flavour_id,
        CASE WHEN f.status <> 'unverified' THEN f.name END AS flavour, CASE WHEN f.status <> 'unverified' THEN f.family END AS flavour_family,
        f.base_type, p.format, p.size, p.quantity, p.quantity_unit, p.countries,
        CASE WHEN p.ingredients_source IN ${OPEN_SOURCE} THEN p.ingredients END AS ingredients_text,
        CASE WHEN p.ingredients_source IN ${OPEN_SOURCE} THEN p.ingredients_source END AS ingredients_source,
        CASE WHEN p.ingredients_source IN ${OPEN_SOURCE} THEN p.ingredients_quality END AS ingredients_quality,
        p.image_url,
        (SELECT array_agg(DISTINCT s.source_name ORDER BY s.source_name) FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.license IN ${OPEN_LICENSE}) AS sources,
        (SELECT array_agg(DISTINCT s.license ORDER BY s.license) FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.license IN ${OPEN_LICENSE}) AS licenses,
        p.extraction, p.quality_flags, p.confidence, p.status, p.evidence IS NOT NULL AS has_evidence,
        p.updated_at
      FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id
      WHERE ${OPEN_PRODUCT} AND p.id > ${after} ORDER BY p.id LIMIT ${PAGE}`,
  },
  {
    name: "ingredients",
    columns: { id: "int", name: "string", normalized_name: "string", taxonomy_id: "string" },
    page: (after) => sql`SELECT i.id, i.name, i.normalized_name, i.taxonomy_id FROM ingredients i
      WHERE i.id IN (SELECT pi.ingredient_id FROM product_ingredients pi WHERE pi.source_name IN ${OPEN_SOURCE} AND pi.product_id IN ${OPEN_PRODUCT_IDS}
          AND pi.extraction IS DISTINCT FROM 'llm'${highOnly ? sql` AND pi.percent_kind IS DISTINCT FROM 'estimated'` : sql``})
        AND i.id > ${after} ORDER BY i.id LIMIT ${PAGE}`,
  },
  {
    name: "product_ingredients",
    key: "product_id", // keyset on product id: one page holds whole lists
    columns: {
      product_id: "int", rank: "int", ingredient_id: "int", ingredient: "string", percent: "float", percent_min: "float", percent_max: "float",
      percent_kind: "string", source: "string", extraction: "string", confidence: "string",
    },
    // An estimated percentage is a calculation, not a label value: never "high".
    derive: (r) => ({ ...r, confidence: rowConfidence({ extraction: r.extraction, percentKind: r.percent_kind, productConfidence: pConf(r.p) }) }),
    keep: keepHigh,
    page: (after) => sql`SELECT pi.product_id, pi.rank, pi.ingredient_id, i.name AS ingredient, pi.percent, pi.percent_min, pi.percent_max, pi.percent_kind,
        pi.source_name AS source, pi.extraction,
        json_build_object('extraction', p.extraction, 'status', p.status, 'quality_flags', p.quality_flags, 'confidence', p.confidence,
          'ingredients_quality', p.ingredients_quality, 'has_evidence', p.evidence IS NOT NULL) AS p
      FROM product_ingredients pi JOIN ingredients i ON i.id = pi.ingredient_id JOIN products p ON p.id = pi.product_id
      WHERE pi.source_name IN ${OPEN_SOURCE} AND pi.product_id IN ${OPEN_PRODUCT_IDS} AND pi.extraction IS DISTINCT FROM 'llm'
        AND pi.product_id IN (SELECT DISTINCT x.product_id FROM product_ingredients x
          WHERE x.source_name IN ${OPEN_SOURCE} AND x.product_id IN ${OPEN_PRODUCT_IDS} AND x.product_id > ${after} ORDER BY x.product_id LIMIT ${PAGE / 10})
      ORDER BY pi.product_id, pi.rank`,
  },
  {
    name: "nutrition",
    key: "product_id",
    columns: {
      product_id: "int", per: "string", energy_kcal: "float", fat: "float", saturated_fat: "float", carbohydrates: "float", sugars: "float",
      fiber: "float", proteins: "float", salt: "float", source: "string", extraction: "string", quality_flags: "list", confidence: "string",
    },
    derive: (r) => ({ ...r, confidence: rowConfidence({ extraction: r.extraction, qualityFlags: list(r.quality_flags), productConfidence: pConf(r.p) }) }),
    keep: keepHigh,
    page: (after) => sql`SELECT n.product_id, n.per, n.energy_kcal, n.fat, n.saturated_fat, n.carbohydrates, n.sugars, n.fiber, n.proteins, n.salt,
        n.source_name AS source, n.extraction, n.quality_flags,
        json_build_object('extraction', p.extraction, 'status', p.status, 'quality_flags', p.quality_flags, 'confidence', p.confidence,
          'ingredients_quality', p.ingredients_quality, 'has_evidence', p.evidence IS NOT NULL) AS p
      FROM nutrition n JOIN products p ON p.id = n.product_id
      WHERE n.source_name IN ${OPEN_SOURCE} AND n.product_id IN ${OPEN_PRODUCT_IDS} AND n.extraction IS DISTINCT FROM 'llm' AND n.product_id > ${after}
      ORDER BY n.product_id LIMIT ${PAGE}`,
  },
  {
    name: "prices",
    columns: {
      id: "int", product_id: "int", price: "float", currency: "string", quantity: "float", unit: "string", price_per_kg_l: "float",
      date: "string", country: "string", source: "string", source_url: "string", license: "string", extraction: "string", quality_flags: "list", confidence: "string",
    },
    derive: (r) => ({ ...r, confidence: rowConfidence({ extraction: r.extraction, qualityFlags: list(r.quality_flags), productConfidence: pConf(r.p) }) }),
    keep: keepHigh,
    page: (after) => sql`SELECT pr.id, pr.product_id, pr.price, pr.currency, pr.quantity, pr.unit, pr.price_per_kg_l, pr.date, pr.country,
        pr.source_name AS source, pr.source_url, pr.license, pr.extraction, pr.quality_flags,
        json_build_object('extraction', p.extraction, 'status', p.status, 'quality_flags', p.quality_flags, 'confidence', p.confidence,
          'ingredients_quality', p.ingredients_quality, 'has_evidence', p.evidence IS NOT NULL) AS p
      FROM prices pr JOIN products p ON p.id = pr.product_id
      WHERE pr.license IN ${OPEN_LICENSE} AND ${OPEN_URL("pr.source_url")} AND pr.product_id IN ${OPEN_PRODUCT_IDS} AND pr.extraction IS DISTINCT FROM 'llm' AND pr.id > ${after}
      ORDER BY pr.id LIMIT ${PAGE}`,
  },
  {
    name: "sources",
    columns: { id: "int", entity_type: "string", entity_id: "int", source: "string", url: "string", license: "string", fetched_at: "timestamp" },
    page: (after) => sql`SELECT s.id, s.entity_type, s.entity_id, s.source_name AS source, s.url, s.license, s.fetched_at
      FROM sources s
      WHERE s.license IN ${OPEN_LICENSE} AND ${OPEN_URL("s.url")} AND s.id > ${after}
        AND ((s.entity_type = 'product' AND s.entity_id IN ${OPEN_PRODUCT_IDS})
          OR (s.entity_type = 'brand' AND s.entity_id IN ${OPEN_BRAND_IDS})
          OR (s.entity_type = 'company' AND s.entity_id IN ${OPEN_COMPANY_IDS})
          OR (s.entity_type = 'flavour' AND s.entity_id IN ${OPEN_FLAVOUR_IDS}))
      ORDER BY s.id LIMIT ${PAGE}`,
  },
  ];
}

export const TABLES = tablesFor();

// --- writers ---------------------------------------------------------------------------------------------------

function cell(value, type) {
  if (value == null) return null;
  switch (type) {
    case "int": return Number.parseInt(value, 10);
    case "float": return Number(value);
    case "bool": return value === true || value === "t" || value === "true";
    case "timestamp": return new Date(value).toISOString();
    case "list": return Array.isArray(value) ? value : parsePgArray(value);
    default: return String(value);
  }
}

// PGlite and Neon return arrays as arrays; this covers a driver handing back the text form '{a,"b c"}'.
function parsePgArray(text) {
  const s = String(text);
  if (!s.startsWith("{")) return [s];
  return [...s.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((m) => (m[1] != null ? m[1].replace(/\\(.)/g, "$1") : m[2]));
}

const csvField = (v) => {
  if (v == null) return "";
  const s = Array.isArray(v) ? v.join("|") : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** A gzip file writer: write() waits when the stream is full, end() waits until the file is on disk. */
function gzipWriter(file) {
  const gz = zlib.createGzip({ level: 9 });
  const out = fs.createWriteStream(file);
  gz.pipe(out);
  return {
    async write(s) { if (!gz.write(s)) await once(gz, "drain"); },
    async end(s) { gz.end(s); await finished(out); },
  };
}

const PARQUET_TYPE = { int: "INT32", float: "DOUBLE", bool: "BOOLEAN", string: "STRING", timestamp: "STRING", list: "JSON" };

/**
 * Writes the open export into `outDir`: <table>.csv, <table>.json.gz (a gzipped array of objects), <table>.parquet, and
 * manifest.json (counts, licences, generation time). Returns the manifest.
 */
export async function exportOpen(db, outDir, { formats = ["csv", "json", "parquet"], highOnly = false, log = () => {} } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const { parquetWriteFile } = formats.includes("parquet") ? await import("hyparquet-writer") : {};
  const manifest = {
    name: highOnly ? "Ice Cream Scout open dataset (high confidence only)" : "Ice Cream Scout open dataset",
    license: "ODbL-1.0",
    selection: highOnly
      ? "high-confidence rows only: API / structured sources, plausible values, declared (not estimated) ingredient percentages; no model-extracted rows"
      : "openly licensed rows; no model-extracted, unverified or proprietary rows; every row has a confidence column",
    generatedAt: new Date().toISOString(),
    includedLicenses: OPEN_LICENSE_LIST,
    formats,
    tables: {},
  };

  for (const table of tablesFor({ highOnly })) {
    const names = Object.keys(table.columns);
    const key = table.key || "id";
    const csv = formats.includes("csv") ? fs.openSync(path.join(outDir, `${table.name}.csv`), "w") : null;
    const json = formats.includes("json") ? gzipWriter(path.join(outDir, `${table.name}.json.gz`)) : null;
    const columns = formats.includes("parquet") ? Object.fromEntries(names.map((n) => [n, []])) : null;
    if (csv != null) fs.writeSync(csv, names.join(",") + "\n");
    if (json != null) await json.write("[");
    let count = 0;
    let after = 0;
    const confidence = {};
    for (;;) {
      const rows = rowsOf(await db.execute(table.page(after)));
      if (!rows.length) break;
      const lines = [];
      const objects = [];
      let kept = 0;
      for (const raw of rows) {
        const r = table.derive ? table.derive(raw) : raw;
        if (table.keep && !table.keep(r)) continue;
        kept++;
        if (r.confidence) confidence[r.confidence] = (confidence[r.confidence] || 0) + 1;
        const row = Object.fromEntries(names.map((n) => [n, cell(r[n], table.columns[n])]));
        if (csv != null) lines.push(names.map((n) => csvField(row[n])).join(","));
        if (json != null) objects.push(JSON.stringify(row));
        if (columns) for (const n of names) columns[n].push(table.columns[n] === "list" && row[n] ? JSON.stringify(row[n]) : row[n]);
      }
      if (csv != null && lines.length) fs.writeSync(csv, lines.join("\n") + "\n");
      if (json != null && objects.length) await json.write((count ? ",\n" : "\n") + objects.join(",\n"));
      count += kept;
      after = Number(rows[rows.length - 1][key]);
      log(`${table.name}: ${count}`);
    }
    if (csv != null) fs.closeSync(csv);
    if (json != null) {
      await json.end(count ? "\n]\n" : "]\n");
    }
    if (columns) {
      parquetWriteFile({
        filename: path.join(outDir, `${table.name}.parquet`),
        columnData: names.map((n) => ({ name: n, data: columns[n], type: PARQUET_TYPE[table.columns[n]] })),
      });
    }
    manifest.tables[table.name] = { rows: count, columns: table.columns, ...(Object.keys(confidence).length ? { confidence } : {}) };
  }

  manifest.sources = rowsOf(await db.execute(sql`SELECT s.source_name AS source, s.license, count(*)::int AS rows FROM sources s
    WHERE s.license IN ${OPEN_LICENSE} GROUP BY 1, 2 ORDER BY 3 DESC`));
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}
