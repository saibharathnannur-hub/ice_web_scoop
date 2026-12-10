// GET /api/db/compare?items=b:12,c:5,p:77,f:kesar%20pista  — the numbers behind the compare panel, each with its sources.
//
// Item types: b = brand, c = company, p = product, f = flavour (by name: the flavour search's family / phrase match).
//
// Integrity rules (also on public/methodology.html):
//   * Hidden rows never count: products / brands / flavours with status 'unverified' are left out, and so is any
//     nutrition, price or product row with a plausibility flag (any quality flag at all).
//   * Two views. "verified" (the default) uses only high-confidence rows: an api / structured extraction, no flag,
//     ingredient percentages declared on the pack. "all" also takes medium-confidence rows (regex-parsed text, model
//     extractions that passed the grounding check, Open Food Facts' estimated percentages), labelled as such. Low
//     confidence rows are never used.
//   * Every value is built from per-product contributions, and each contribution carries its source: source name,
//     URL, extraction method, fetch date, confidence, declared / estimated. A metric lists them (`sources`).
//   * Brand, company and flavour values are medians over products. Each shows n and the min–max; below MIN_N
//     products a metric is "insufficient" and has no value. A missing value is null, never 0.
//   * Like for like: price per 100 g and per 100 ml are separate fields, and a price counts only when the pack size
//     and its unit (g or ml) are known and the currency is stated. Nutrition per 100 g and per 100 ml are separate.
//     Prices are converted to rupees at a stored, dated rate (src/fx.js), and the original price stays with each source.
//   * Ingredient group shares follow src/db/ingredientCategories.js (a documented mapping; unmatched names are
//     "unmapped"): a group's share exists only when every ingredient in it has a usable percentage.
//   * Zomato ratings are outlet-level and proprietary: a brand's value is the review-weighted mean over its matched
//     outlets, with the number of outlets and the date they were read.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { QueryError } from "./queries.js";
import { resolveFlavourQuery, flavourMatchCondition } from "./flavourSearch.js";
import { CATEGORIES, categoryShares, ingredientCategory, labelFacts } from "./ingredientCategories.js";
import { normalizeEntityName } from "./normalize.js";
import { isProprietaryUrl, licenseOf } from "./licenses.js";
import { productConfidence, rowConfidence } from "./provenance.js";
import { inrRates, toInr } from "../fx.js";

const q = async (db, query) => rowsOf(await db.execute(query));
export const MAX_ITEMS = 24;
export const MAX_PRODUCTS_PER_ITEM = 1500;
export const MIN_N = 3;
export const MAX_SOURCES = 5; // per metric in the panel's payload; compareSources() returns them all
export const MODES = ["verified", "all"];
const TYPES = { b: "brand", c: "company", p: "product", f: "flavour" };

/** Which confidence levels each view accepts. */
export const allowed = (confidence, mode) => (mode === "verified" ? confidence === "high" : confidence === "high" || confidence === "medium");

// ------------------------------------------------------------------------------------------- fields
// agg: median (over products) | count (distinct things) | sum | wmean (review-weighted mean over outlets)
const NUTRIENTS = [["kcal", "energy_kcal", "kcal"], ["fat", "fat", "g"], ["satfat", "saturated_fat", "g"], ["sugar", "sugars", "g"], ["protein", "proteins", "g"]];
export const FIELDS = {
  products: { agg: "count", unit: "" },
  flavours: { agg: "count", unit: "" },
  countries: { agg: "count", unit: "" },
  brands: { agg: "count", unit: "" },
  ...Object.fromEntries(CATEGORIES.map((c) => [`ing_${c}`, { agg: "median", unit: "%" }])),
  ing_notStated: { agg: "median", unit: "%", productOnly: true },
  milk_pct: { agg: "median", unit: "%" },
  vegfat_listed: { agg: "share", unit: "% of products", digits: 0 }, // the panel shows whole %: round once, here
  additives: { agg: "median", unit: "" },
  ...Object.fromEntries(NUTRIENTS.flatMap(([k, , u]) => [[`${k}_100g`, { agg: "median", unit: u }], [`${k}_100ml`, { agg: "median", unit: u }]])),
  price_100g: { agg: "median", unit: "₹", digits: 2 },
  price_100ml: { agg: "median", unit: "₹", digits: 2 },
  zomato_rating: { agg: "wmean", unit: "★" },
  zomato_reviews: { agg: "sum", unit: "" },
  zomato_outlets: { agg: "count", unit: "" },
};

// ------------------------------------------------------------------------------------------- items
/** "b:12,f:kesar pista" -> [{ key, type, id | name }]. Unknown or malformed parts are dropped; duplicates once. */
export function parseItems(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text ?? "").split(",")) {
    const m = raw.trim().match(/^([bcpf]):(.+)$/i);
    if (!m) continue;
    const type = TYPES[m[1].toLowerCase()];
    const value = m[2].trim();
    let item;
    if (type === "flavour") {
      const name = value.replace(/\s+/g, " ").slice(0, 80);
      if (name.length < 2) continue;
      item = { key: `f:${name.toLowerCase()}`, type, name };
    } else {
      const id = Number(value);
      if (!Number.isInteger(id) || id <= 0) continue;
      item = { key: `${m[1].toLowerCase()}:${id}`, type, id };
    }
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }
  return out.slice(0, MAX_ITEMS);
}

// ------------------------------------------------------------------------------------------- helpers
export const median = (xs) => {
  const s = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
export const roundTo = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const iso = (d) => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));
const CONF_ORDER = { high: 2, medium: 1, low: 0 };
const worstOf = (list) => list.reduce((w, c) => (w == null || CONF_ORDER[c] < CONF_ORDER[w] ? c : w), null);

/**
 * Pack size from a size text with an explicit metric unit: { quantity, unit: "g" | "ml" } or null. "600 gms",
 * "1 Ltr", "100g", "2 x 90 ml". Ounces are refused (weight or fluid ounces can't be told apart).
 */
export function parsePack(text) {
  const s = String(text ?? "").toLowerCase().replace(/(\d),(\d)/g, "$1.$2");
  if (/\b(oz|ounces?|pints?|quarts?|gallons?|lbs?)\b/.test(s)) return null;
  const m = s.match(/(?:(\d+)\s*[x×]\s*)?(\d+(?:\.\d+)?)\s*(kgs?|kilos?|grams?|gms?|gr|g|ml|millilit(?:re|er)s?|ltrs?|lt|litres?|liters?|l)(?![a-z])/);
  if (!m) return null;
  const count = m[1] ? Number(m[1]) : 1;
  const unit = /^(ml|millilit)/.test(m[3]) || /^(l|lt|ltr|ltrs|litre|litres|liter|liters)$/.test(m[3]) ? "ml" : "g";
  const factor = /^(kg|kgs|kilo|kilos|l|lt|ltr|ltrs|litre|litres|liter|liters)$/.test(m[3]) ? 1000 : 1;
  const quantity = Math.round(count * Number(m[2]) * factor * 100) / 100;
  return quantity >= 10 && quantity <= 20000 ? { quantity, unit } : null;
}

/** The legacy helper some callers use: grams or millilitres, or null. */
export function packSize(p) {
  if (Number(p.size_ml) >= 10) return Number(p.size_ml);
  if (Number(p.quantity) >= 10) return Number(p.quantity);
  return parsePack(p.size)?.quantity ?? null;
}

// ------------------------------------------------------------------------------------------- loading
async function productsOf(db, item) {
  const visible = sql`p.status <> 'unverified' AND b.status <> 'unverified'`;
  let where;
  if (item.type === "product") where = sql`p.id = ${item.id}`;
  else if (item.type === "brand") where = sql`p.brand_id = ${item.id}`;
  else if (item.type === "company") where = sql`b.company_id = ${item.id}`;
  else where = flavourMatchCondition(resolveFlavourQuery(item.name));
  const base = sql`FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id
    WHERE ${where} AND ${visible} AND (f.id IS NULL OR f.status <> 'unverified')`;
  const [{ n }] = await q(db, sql`SELECT count(*)::int AS n ${base}`);
  const rows = await q(db, sql`SELECT p.id, p.product_name, p.brand_id, b.name AS brand, b.country AS brand_country, p.flavour_id,
      f.name AS flavour, f.verified AS flavour_verified, f.extraction AS flavour_extraction,
      p.countries, p.ingredients AS ingredients_text, p.ingredients_source, p.price, p.currency, p.size, p.size_ml, p.quantity, p.quantity_unit, p.extraction, p.status, p.evidence,
      p.quality_flags, p.ingredients_quality, p.created_at, p.updated_at
    ${base} ORDER BY p.id LIMIT ${MAX_PRODUCTS_PER_ITEM}`);
  return { total: n, rows };
}

/** Everything about a set of products that the metrics read, keyed by product id. */
async function loadFacts(db, ids) {
  const facts = new Map(ids.map((id) => [id, { sources: [], ingredients: [], nutrition: null, prices: [] }]));
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    for (const r of await q(db, sql`SELECT entity_id, url, source_name, fetched_at, license FROM sources
        WHERE entity_type = 'product' AND entity_id IN ${chunk} ORDER BY fetched_at DESC`)) {
      facts.get(r.entity_id).sources.push({ url: r.url, source: r.source_name, fetched: iso(r.fetched_at), license: r.license });
    }
    for (const r of await q(db, sql`SELECT pi.product_id, pi.rank, i.name, i.taxonomy_id, pi.percent, pi.percent_kind, pi.source_name, pi.extraction
        FROM product_ingredients pi JOIN ingredients i ON i.id = pi.ingredient_id
        WHERE pi.product_id IN ${chunk} ORDER BY pi.product_id, pi.rank`)) {
      facts.get(r.product_id).ingredients.push({
        rank: r.rank, name: r.name, taxonomyId: r.taxonomy_id, percent: num(r.percent), percentKind: r.percent_kind,
        source: r.source_name, extraction: r.extraction,
      });
    }
    for (const r of await q(db, sql`SELECT * FROM nutrition WHERE product_id IN ${chunk}`)) facts.get(r.product_id).nutrition = r;
    for (const r of await q(db, sql`SELECT id, product_id, price, currency, quantity, unit, date, country, source_name, source_url, extraction,
        quality_flags, created_at FROM prices WHERE product_id IN ${chunk}`)) {
      facts.get(r.product_id).prices.push(r);
    }
  }
  return facts;
}

/** The product's page at a given source (its most recent fetch), else its most recent source of any kind. */
function sourceOf(fact, sourceName = null) {
  return (sourceName && fact.sources.find((s) => s.source === sourceName)) || fact.sources[0] || null;
}

// ------------------------------------------------------------------------------------------- contributions
// A contribution: one product's value for one field, with its provenance.
//   { pid, product, brand, value, source, url, extraction, fetched, confidence, kind, note, detail }

/** Every candidate contribution of one product, before a view filters them: [{ field, ... , confidence }]. */
export function productContributions(p, fact, fx) {
  const out = [];
  const pconf = productConfidence({ extraction: p.extraction, status: p.status, evidence: p.evidence, qualityFlags: p.quality_flags || [], ingredientsQuality: p.ingredients_quality });
  const flags = p.quality_flags || [];
  const base = { pid: p.id, product: p.product_name, brand: p.brand };
  const own = sourceOf(fact, ["live-scan", "brandsites", "openfoodfacts", "usda"].find((s) => fact.sources.some((x) => x.source === s)));
  const prov = (src, extraction, confidence) => ({ source: src?.source ?? null, url: src?.url ?? null, fetched: src?.fetched ?? null, extraction, confidence });

  // The product itself (counts: products, flavours, countries).
  out.push({ field: "products", ...base, value: 1, ...prov(own, p.extraction, pconf), kind: null });
  if (p.flavour_id) {
    const fconf = p.flavour_extraction === "llm" ? "medium" : p.flavour_verified ? pconf : worstOf([pconf, "medium"]);
    out.push({ field: "flavours", ...base, value: p.flavour_id, label: p.flavour, ...prov(own, p.flavour_extraction || p.extraction, fconf), kind: null });
  }
  for (const c of p.countries || []) out.push({ field: "countries", ...base, value: c, label: c, ...prov(own, p.extraction, pconf), kind: null });
  out.push({ field: "brands", ...base, value: p.brand_id, label: p.brand, ...prov(own, p.extraction, pconf), kind: null });

  // Ingredient group shares, per view (declared only / declared + estimated), and the stabiliser count.
  const ing = fact.ingredients; // model-extracted (llm) rows are low confidence: listed, never usable
  if (ing.length) {
    const src = sourceOf(fact, ing[0].source);
    const listExtraction = ing.some((r) => r.extraction === "llm") ? "llm" : ing.some((r) => r.extraction === "regex") ? "regex" : ing[0].extraction || "api";
    const rowsWith = (mode) =>
      ing.map((r) => {
        const conf = rowConfidence({ extraction: r.extraction, qualityFlags: flags, percentKind: r.percentKind, productConfidence: pconf });
        // Estimates below 2 % are left out: Open Food Facts itself shows them only as "< 2 %" (an ingredient on the
        // label is never 0 %), so the group they belong to is "not stated" rather than a made-up figure.
        const usable = r.percent != null && allowed(conf, mode) && (r.percentKind === "declared" || (mode === "all" && r.percentKind === "estimated" && r.percent >= 2));
        return { ...r, category: ingredientCategory(r.name, r.taxonomyId), usable, conf };
      });
    for (const mode of MODES) {
      const rows = rowsWith(mode);
      const shares = categoryShares(rows);
      const listConf = worstOf([rowConfidence({ extraction: listExtraction, qualityFlags: flags, productConfidence: pconf })]);
      if (!shares) {
        out.push({ field: "_ingredients_inconsistent", mode, ...base, value: null, ...prov(src, listExtraction, "low") });
        continue;
      }
      for (const c of CATEGORIES) {
        if (shares.shares[c] == null) continue;
        const used = shares.members[c];
        const conf = shares.kinds[c] === "none" ? listConf : worstOf(used.map((r) => r.conf));
        out.push({
          field: `ing_${c}`, mode, ...base, value: shares.shares[c], ...prov(src, listExtraction, conf),
          kind: shares.kinds[c] === "none" ? "none listed" : shares.kinds[c], none: shares.kinds[c] === "none",
          detail: used.map((r) => `${r.name}${r.percent != null ? ` ${r.percent}% (${r.percentKind || "?"})` : ""}`),
        });
      }
      const known = CATEGORIES.filter((c) => shares.shares[c] != null);
      out.push({
        field: "ing_notStated", mode, ...base, value: shares.notStated, ...prov(src, listExtraction, worstOf(known.flatMap((c) => shares.members[c].map((r) => r.conf)).concat(listConf))),
        kind: "remainder", detail: [`100 − ${shares.total} (groups with a usable % for every ingredient)`],
      });
      if (shares.shares.dairy != null && shares.shares.milkFat != null && shares.members.dairy.length + shares.members.milkFat.length > 0) {
        const used = [...shares.members.dairy, ...shares.members.milkFat];
        out.push({
          field: "milk_pct", mode, ...base, value: Math.round((shares.shares.dairy + shares.shares.milkFat) * 10) / 10,
          ...prov(src, listExtraction, used.length ? worstOf(used.map((r) => r.conf)) : listConf),
          kind: used.length ? (used.every((r) => r.percentKind === "declared") ? "declared" : "estimated") : "none listed",
          detail: used.map((r) => `${r.name} ${r.percent}% (${r.percentKind})`),
        });
      }
      // Read from the whole label text (compound ingredients included) when we have it, else from the listed rows.
      const label = p.ingredients_text ? labelFacts(p.ingredients_text) : null;
      const vegFat = label ? label.vegFat : shares.members.vegFat.map((r) => r.name);
      const stabilisers = label ? label.stabilisers : shares.members.stabilisers.map((r) => r.name);
      const from = label ? "the label text, compound ingredients included" : "the listed ingredients";
      // The label text can come from another source than the ingredient rows (USDA's statement is preferred).
      const labelSrc = (label && fact.sources.find((x) => x.source === p.ingredients_source)) || src;
      const labelExtraction = label && labelSrc !== src ? (["usda", "openfoodfacts"].includes(labelSrc?.source) ? "api" : listExtraction) : listExtraction;
      out.push({
        field: "vegfat_listed", mode, ...base, value: vegFat.length ? 100 : 0, ...prov(labelSrc, labelExtraction, listConf),
        kind: "on the label", detail: vegFat.length ? [...vegFat, `(from ${from})`] : [`no vegetable fat in ${from}`],
      });
      out.push({
        field: "additives", mode, ...base, value: stabilisers.length, ...prov(labelSrc, labelExtraction, listConf),
        kind: "count on the label", detail: [...stabilisers, `(distinct, from ${from}; a class name such as “stabilisers (E412, E410)” counts its members)`],
      });
    }
  }

  // Nutrition per 100 g or per 100 ml (never mixed); a flagged row is never used.
  const n = fact.nutrition;
  if (n && !(n.quality_flags || []).length) {
    const per = n.per === "100ml" ? "100ml" : "100g";
    const src = sourceOf(fact, n.source_name);
    const conf = rowConfidence({ extraction: n.extraction, qualityFlags: [], productConfidence: pconf });
    for (const [k, col] of NUTRIENTS) {
      const v = num(n[col]);
      if (v != null) out.push({ field: `${k}_${per}`, ...base, value: v, ...prov(src, n.extraction, conf), fetched: iso(n.updated_at) || src?.fetched || null, kind: "per " + per.replace("100", "100 ") });
    }
  }

  // Price per 100 g / 100 ml: shelf prices (with their own source) and the product's listed price.
  const observations = [];
  // A pack size counts only when it is certain. A shelf price without its own pack size was stored with the product's;
  // that is used only when the product's size text says exactly the same ("9 FL OZ/200 ml" says two things: no).
  const labelPack = parsePack(p.size);
  const confirmed = (q, u) => !p.size || (labelPack && labelPack.quantity === q && labelPack.unit === u);
  const unconfirmed = (url) => out.push({ field: "_price pack size not confirmed by the product's size text", ...base, value: null, url });
  for (const r of fact.prices) {
    if ((r.quality_flags || []).length) continue;
    if (!["g", "ml"].includes(r.unit) || !(num(r.quantity) > 0) || !(num(r.price) > 0) || !r.currency) continue;
    const borrowed = num(p.quantity) > 0 && num(r.quantity) === num(p.quantity) && r.unit === p.quantity_unit;
    if (borrowed && !confirmed(num(r.quantity), r.unit)) {
      unconfirmed(r.source_url);
      continue;
    }
    observations.push({
      packNote: borrowed ? `pack size ${num(r.quantity)} ${r.unit} from the product${p.size ? ` (“${p.size}”)` : ""}` : null,
      price: num(r.price), currency: r.currency, quantity: num(r.quantity), unit: r.unit, date: r.date || iso(r.created_at)?.slice(0, 10),
      source: r.source_name, url: r.source_url, extraction: r.extraction || "api", fetched: iso(r.created_at),
      confidence: rowConfidence({ extraction: r.extraction || "api", qualityFlags: [], productConfidence: pconf }), note: r.country ? `seen in ${r.country}` : null,
    });
  }
  if (num(p.price) > 0 && p.currency && !flags.some((f) => f === "price_out_of_range" || f === "size_invalid")) {
    let pack = null;
    let packFrom = null;
    if (num(p.quantity) > 0 && ["g", "ml"].includes(p.quantity_unit)) [pack, packFrom] = [{ quantity: num(p.quantity), unit: p.quantity_unit }, "stored"];
    else if (num(p.size_ml) > 0) [pack, packFrom] = [{ quantity: num(p.size_ml), unit: "ml" }, "stored"];
    else if (parsePack(p.size)) [pack, packFrom] = [parsePack(p.size), "parsed"];
    if (pack && !confirmed(pack.quantity, pack.unit)) {
      unconfirmed(own?.url);
      pack = null;
    }
    if (pack) {
      const conf = packFrom === "parsed" ? worstOf([pconf, "medium"]) : pconf;
      observations.push({
        price: num(p.price), currency: p.currency, quantity: pack.quantity, unit: pack.unit, date: iso(p.updated_at)?.slice(0, 10),
        source: own?.source, url: own?.url, extraction: p.extraction, fetched: own?.fetched || iso(p.updated_at), confidence: conf,
        note: `listed price, pack “${p.size || `${pack.quantity} ${pack.unit}`}”${packFrom === "parsed" ? " (size read from the text)" : ""}`,
      });
    }
  }
  for (const o of observations) {
    const rate = fx.perCurrency?.[String(o.currency).toUpperCase()] || null;
    const per100 = (o.price / o.quantity) * 100;
    const inr = toInr(per100, o.currency, fx);
    if (inr == null) continue; // a currency without a rate is no data
    out.push({
      field: `price_100${o.unit}`, ...base, value: inr, source: o.source, url: o.url, extraction: o.extraction, fetched: o.fetched,
      confidence: o.confidence, kind: null, note: [o.note, o.packNote].filter(Boolean).join("; ") || null, observed: o.date,
      price: { amount: o.price, currency: o.currency, quantity: o.quantity, unit: o.unit, per100: Math.round(per100 * 10000) / 10000, rate: rate?.rate ?? null, rateDate: rate?.date ?? null, rateSource: rate?.source ?? null },
    });
  }
  return { confidence: pconf, contributions: out };
}

// ------------------------------------------------------------------------------------------- metrics
/**
 * One metric from its contributions (already filtered to a view): { value, status, n, min, max, unit, agg, kind,
 * confidence, sources, sourcesTotal }. status: ok | insufficient (aggregate with n < MIN_N) | no_data.
 */
export function buildMetric(field, contributions, { single = false, full = false } = {}) {
  const def = FIELDS[field];
  const digits = def.digits ?? 1;
  const list = contributions;
  const base = { field, unit: def.unit, agg: single ? "value" : def.agg };
  // Each source says its licence: open (ODbL / CC0 / public domain, in the open export) or proprietary (Zomato,
  // Google Shopping, brand sites, live scans: shown here, never exported).
  const sources = (full ? list : list.slice(0, MAX_SOURCES)).map((c) => ({ ...c, license: c.license && !isProprietaryUrl(c.url) ? c.license : licenseOf(c.source, c.url) }));
  const meta ={ confidence: worstOf(list.map((c) => c.confidence)), kind: kindOf(list), sources, sourcesTotal: list.length };
  if (def.agg === "count") {
    const distinct = new Set(list.map((c) => c.value));
    if (field === "products") return { ...base, ...meta, status: list.length ? "ok" : "no_data", value: list.length, n: list.length };
    return { ...base, ...meta, status: list.length ? "ok" : "no_data", value: list.length ? distinct.size : null, n: new Set(list.map((c) => c.pid ?? c.url)).size, labels: [...new Set(list.map((c) => c.label).filter(Boolean))].slice(0, 60) };
  }
  if (!single && def.productOnly) return { ...base, ...meta, sources: [], sourcesTotal: 0, status: "no_data", value: null, n: 0, min: null, max: null };
  if (!single && field.startsWith("ing_")) {
    // Brand / company / flavour shares: among the products that list the group (a "none listed" 0 would mostly
    // pick sorbets for dairy, and so on).
    const present = list.filter((c) => !c.none);
    if (present.length !== list.length) return buildMetric(field, present, { single, full });
  }
  if (!list.length) return { ...base, ...meta, status: "no_data", value: null, n: 0, min: null, max: null };
  const values = list.map((c) => c.value);
  const n = def.agg === "wmean" || def.agg === "sum" ? list.length : new Set(list.map((c) => c.pid)).size;
  if (!single && n < MIN_N) return { ...base, ...meta, status: "insufficient", value: null, n, min: null, max: null };
  let value;
  if (single) value = values[0];
  else if (def.agg === "median") value = median(values);
  else if (def.agg === "share") value = values.reduce((a, v) => a + v, 0) / values.length;
  else if (def.agg === "sum") value = values.reduce((s, v) => s + v, 0);
  else {
    const w = list.reduce((s, c) => s + (c.weight || 0), 0);
    value = w ? list.reduce((s, c) => s + c.value * (c.weight || 0), 0) / w : median(values);
  }
  return { ...base, ...meta, status: "ok", value: roundTo(value, digits), n, min: roundTo(Math.min(...values), digits), max: roundTo(Math.max(...values), digits) };
}
const kindOf = (list) => {
  const kinds = new Set(list.map((c) => c.kind).filter((k) => k === "declared" || k === "estimated"));
  return kinds.size === 2 ? "mixed" : kinds.size ? [...kinds][0] : null;
};

/** For each view: the contributions it accepts, per field. Price: one observation per product and unit (the latest). */
function byView(prods, mode) {
  const fields = {};
  const excluded = {};
  const push = (f, c) => (fields[f] ||= []).push(c);
  for (const { row, confidence, contributions } of prods) {
    // A plausibility-flagged product is never used, in either view (its flags are on the database page).
    if ((row?.quality_flags || []).length) {
      excluded["plausibility-flagged product"] = (excluded["plausibility-flagged product"] || 0) + 1;
      continue;
    }
    if (!allowed(confidence, mode)) {
      excluded[`product confidence ${confidence}`] = (excluded[`product confidence ${confidence}`] || 0) + 1;
      continue;
    }
    const latest = {};
    for (const c of contributions) {
      if (c.mode && c.mode !== mode) continue;
      if (c.field.startsWith("_")) {
        excluded[c.field.slice(1)] = (excluded[c.field.slice(1)] || 0) + 1;
        continue;
      }
      if (!allowed(c.confidence, mode)) {
        const k = `${c.field}: ${c.confidence} confidence`;
        excluded[k] = (excluded[k] || 0) + 1;
        continue;
      }
      if (c.field.startsWith("price_")) {
        const prev = latest[c.field];
        if (!prev || String(c.observed || "") > String(prev.observed || "")) latest[c.field] = c;
        continue;
      }
      push(c.field, c);
    }
    for (const [f, c] of Object.entries(latest)) push(f, c);
  }
  return { fields, excluded };
}

export const BRAND_ROW_FIELDS = ["products", "milk_pct", "vegfat_listed", "additives", "sugar_100g", "price_100g", "price_100ml", ...CATEGORIES.map((c) => `ing_${c}`)];
function metricsFor(prods, { single = false, full = false, extra = {}, only = null } = {}) {
  const out = {};
  for (const mode of MODES) {
    const { fields, excluded } = byView(prods, mode);
    for (const [f, list] of Object.entries(extra)) fields[f] = list.filter((c) => allowed(c.confidence, mode));
    const metrics = {};
    for (const f of only || Object.keys(FIELDS)) metrics[f] = buildMetric(f, fields[f] || [], { single: single && FIELDS[f].agg !== "count" && !f.startsWith("zomato"), full });
    out[mode] = { metrics, excluded };
  }
  return out;
}

// ------------------------------------------------------------------------------------------- Zomato
const GENERIC = /(icecreams?|icecreamparlou?r|parlou?r|cafe|creamery|dairy|kulfi|gelato|desserts?|outlet|shop|store|the)$/;
const stripGeneric = (k) => {
  let s = k;
  for (let i = 0; i < 3; i++) s = s.replace(GENERIC, "");
  return s;
};
/** Zomato outlets with their pages and read dates (fetch_cache source "zomato"). */
async function zomatoOutletRows(db) {
  const rows = await q(db, sql`SELECT payload, fetched_at FROM fetch_cache WHERE source = 'zomato'`);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    for (const o of r.payload?.outlets || []) {
      if (!o?.name || !o.url || seen.has(o.url)) continue;
      seen.add(o.url);
      const overall = (o.ratings || []).find((x) => /overall|dining|delivery/i.test(x.type || "")) || (o.ratings || [])[0];
      out.push({ name: o.name, city: o.city || null, url: o.url, key: normalizeEntityName(o.name), rating: num(overall?.rating), reviews: num(overall?.reviewCount) || 0, fetched: iso(r.fetched_at) });
    }
  }
  return out;
}
/** Contributions for zomato_* fields: an outlet counts when its name is the brand's (high) or starts with it (medium). */
export function zomatoContributions(brandNames, outlets) {
  const out = { zomato_rating: [], zomato_reviews: [], zomato_outlets: [] };
  for (const o of outlets) {
    const match = brandNames.find((b) => b.key && b.key.length >= 3 && (stripGeneric(o.key) === stripGeneric(b.key) || o.key.startsWith(b.key)));
    if (!match) continue;
    const exact = stripGeneric(o.key) === stripGeneric(match.key);
    const c = {
      pid: null, product: `${o.name}${o.city ? `, ${o.city}` : ""}`, brand: match.name, source: "Zomato (outlet page; proprietary, outlet-level)",
      url: o.url, extraction: "structured", fetched: o.fetched, confidence: exact ? "high" : "medium", kind: null,
      note: exact ? "outlet trades under the brand's name" : "outlet name starts with the brand's name",
    };
    out.zomato_outlets.push({ ...c, value: o.url, label: c.product });
    if (o.rating != null) {
      out.zomato_rating.push({ ...c, value: o.rating, weight: o.reviews, note: `${c.note}; ${o.reviews} reviews` });
      out.zomato_reviews.push({ ...c, value: o.reviews });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------- compare
/**
 * { fx, minN, items: [...] }. Each item: { key, type, id, name, subtitle, segment, country, website, products,
 * sampled, views: { verified: { metrics, excluded }, all: { ... } }, brands? } or { key, missing: true }.
 * `full`: every source of every metric (compareSources), not just the first MAX_SOURCES.
 */
export async function compareItems(db, items, { fx = null, full = false } = {}) {
  if (!items.length) throw new QueryError("Nothing to compare: pass items=b:<brand id>,c:<company id>,p:<product id>,f:<flavour name>.");
  const rates = fx || (await inrRates());
  let outlets = null;
  const out = [];
  for (const item of items) {
    const head = await header(db, item);
    if (!head) {
      out.push({ ...item, missing: true, name: item.name || `${item.type} ${item.id}` });
      continue;
    }
    const { total, rows } = await productsOf(db, item);
    const facts = await loadFacts(db, rows.map((r) => r.id));
    const prods = rows.map((r) => ({ row: r, ...productContributions(r, facts.get(r.id), rates) }));
    let extra = {};
    if (item.type === "brand" || item.type === "company") {
      outlets ??= await zomatoOutletRows(db);
      const names = item.type === "brand"
        ? await q(db, sql`SELECT name, normalized_name FROM brands WHERE id = ${item.id}`)
        : await q(db, sql`SELECT name, normalized_name FROM brands WHERE company_id = ${item.id} AND status <> 'unverified'`);
      extra = zomatoContributions(names.map((b) => ({ name: b.name, key: b.normalized_name })), outlets);
    }
    const result = {
      key: item.key, type: item.type, id: item.id ?? null, ...head,
      products: total, sampled: total > rows.length ? rows.length : null,
      views: metricsFor(prods, { single: item.type === "product", full, extra }),
    };
    if (item.type === "flavour") {
      const byBrand = new Map();
      for (const p of prods) byBrand.set(p.row.brand_id, [...(byBrand.get(p.row.brand_id) || []), p]);
      result.brands = [...byBrand.entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 15)
        .map(([id, list]) => ({ id, key: `b:${id}`, name: list[0].row.brand, views: metricsFor(list, { full, only: full ? null : BRAND_ROW_FIELDS }) }));
    }
    out.push(result);
  }
  return {
    fx: { base: "INR", date: rates.date, source: rates.source, url: "https://api.frankfurter.dev/v1/latest?base=INR" },
    minN: MIN_N,
    items: out,
  };
}

/** Every source behind one metric: { key, field, mode, metric } (the panel's "show all sources"). */
export async function compareSources(db, { item, field, mode = "verified", brand = null }) {
  const [it] = parseItems(item);
  if (!it) throw new QueryError("item must be b:<id>, c:<id>, p:<id> or f:<flavour>.");
  if (!FIELDS[field]) throw new QueryError(`Unknown field. Use one of: ${Object.keys(FIELDS).join(", ")}.`);
  if (!MODES.includes(mode)) throw new QueryError("mode must be verified or all.");
  const res = await compareItems(db, [it], { full: true });
  const one = res.items[0];
  if (one.missing) throw new QueryError("Not found, or hidden as unverified.", 404);
  const views = brand ? one.brands?.find((b) => String(b.id) === String(brand))?.views : one.views;
  if (!views) throw new QueryError("That brand isn't part of this flavour's comparison.", 404);
  return { key: one.key, name: one.name, field, mode, fx: res.fx, metric: views[mode].metrics[field] };
}

/** Name, subtitle and type-specific facts (segment, company), or null when the item doesn't exist or is hidden. */
async function header(db, item) {
  if (item.type === "brand") {
    const [b] = await q(db, sql`SELECT b.id, b.name, b.country, b.segment, b.website, c.name AS company FROM brands b LEFT JOIN companies c ON c.id = b.company_id
      WHERE b.id = ${item.id} AND b.status <> 'unverified'`);
    return b ? { name: b.name, subtitle: [b.company && b.company !== b.name ? b.company : null, b.country].filter(Boolean).join(" · "), segment: b.segment || null, country: b.country, website: b.website } : null;
  }
  if (item.type === "company") {
    const [c] = await q(db, sql`SELECT c.id, c.name, c.country, c.website,
        (SELECT array_agg(DISTINCT b.segment) FROM brands b WHERE b.company_id = c.id AND b.segment IS NOT NULL AND b.status <> 'unverified') AS segments
      FROM companies c WHERE c.id = ${item.id}`);
    return c ? { name: c.name, subtitle: c.country || "", segment: (c.segments || []).join(", ") || null, country: c.country, website: c.website } : null;
  }
  if (item.type === "product") {
    const [p] = await q(db, sql`SELECT p.id, p.product_name, p.size, b.name AS brand, b.segment, b.country, f.name AS flavour FROM products p
      JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id
      WHERE p.id = ${item.id} AND p.status <> 'unverified' AND b.status <> 'unverified'`);
    return p ? { name: p.product_name, subtitle: [p.brand, p.size, p.flavour].filter(Boolean).join(" · "), segment: p.segment || null, country: p.country } : null;
  }
  const resolved = resolveFlavourQuery(item.name);
  return { name: resolved.family || item.name, subtitle: resolved.family && resolved.family.toLowerCase() !== item.name.toLowerCase() ? `searched as “${item.name}”` : resolved.mode === "family" ? "flavour family" : "flavour", segment: null };
}
