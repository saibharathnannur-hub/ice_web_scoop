// GET /api/db/compare?items=b:12,c:5,p:77,f:kesar%20pista  — the numbers behind the compare panel.
//
// Item types: b = brand, c = company, p = product, f = flavour (by name: the same family / phrase matching as the
// flavour search, so "fraise" and "strawberry" are one flavour). For each item, over its visible products only
// (products.status <> 'unverified', brands.status <> 'unverified'; hidden rows are never compared):
//   ingredients  average share of each ingredient group (src/db/ingredientCategories.js) over the products whose
//                percentages cover at least 60 % of the recipe; declared vs estimated and the confidence
//   nutrition    medians per 100 g of kcal, fat, saturated fat, sugars, protein (rows with a hard plausibility flag
//                are left out)
//   price        price per 100 ml / 100 g converted to INR at a stored rate (src/fx.js), with the original currency
//   range        products, flavours, countries;   popularity  Zomato rating, reviews, outlets (brands, companies)
//   brands       (flavours) the brands that make it, each with its price range and ingredient shares
// A value the data doesn't have is null ("no data"), never 0.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { QueryError } from "./queries.js";
import { resolveFlavourQuery, flavourMatchCondition } from "./flavourSearch.js";
import { zomatoOutlets } from "./competitors.js";
import { CATEGORIES, productRatios } from "./ingredientCategories.js";
import { parseQuantity } from "./normalize.js";
import { inrRates, toInr } from "../fx.js";

const q = async (db, query) => rowsOf(await db.execute(query));
export const MAX_ITEMS = 24;
export const MAX_PRODUCTS_PER_ITEM = 1500;
const HARD_NUTRITION = ["nutrient_out_of_range", "macros_over_100"];
const BAD_PRICE = ["price_out_of_range", "size_invalid"];
const TYPES = { b: "brand", c: "company", p: "product", f: "flavour" };
const CONF_RANK = { low: 0, medium: 1, high: 2 };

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

const median = (xs) => {
  const s = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

/** Products of one item: [{ id, brand_id, flavour_id, countries, ... }] and how many there are in all. */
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
      p.countries, p.price, p.currency, p.size, p.size_ml, p.quantity, p.quantity_unit, p.confidence, p.quality_flags
    ${base} ORDER BY p.id LIMIT ${MAX_PRODUCTS_PER_ITEM}`);
  return { total: n, rows };
}

/** Per-product facts for a set of products: ingredient ratios, nutrition, price per 100 (original currency). */
async function productFacts(db, ids) {
  const facts = new Map(ids.map((id) => [id, { ratios: null, nutrition: null, price: null }]));
  if (!ids.length) return facts;
  for (let i = 0; i < ids.length; i += 2000) {
    const chunk = ids.slice(i, i + 2000);
    const ing = await q(db, sql`SELECT pi.product_id, i.name, i.taxonomy_id, pi.percent, pi.percent_kind
      FROM product_ingredients pi JOIN ingredients i ON i.id = pi.ingredient_id
      WHERE pi.product_id IN ${chunk} AND pi.extraction IS DISTINCT FROM 'llm' ORDER BY pi.product_id, pi.rank`);
    const byProduct = new Map();
    for (const r of ing) {
      const list = byProduct.get(r.product_id) || [];
      list.push({ name: r.name, taxonomyId: r.taxonomy_id, percent: r.percent == null ? null : Number(r.percent), percentKind: r.percent_kind });
      byProduct.set(r.product_id, list);
    }
    for (const [id, rows] of byProduct) facts.get(id).ratios = productRatios(rows);

    const nut = await q(db, sql`SELECT product_id, per, energy_kcal, fat, saturated_fat, sugars, proteins, quality_flags FROM nutrition
      WHERE product_id IN ${chunk} AND NOT (COALESCE(quality_flags, '{}') && ${`{${HARD_NUTRITION.join(",")}}`}::text[])`);
    for (const r of nut) {
      facts.get(r.product_id).nutrition = {
        per: r.per, kcal: num(r.energy_kcal), fat: num(r.fat), satFat: num(r.saturated_fat), sugar: num(r.sugars), protein: num(r.proteins),
        flags: r.quality_flags || [],
      };
    }

    const pr = await q(db, sql`SELECT DISTINCT ON (product_id) product_id, price, currency, quantity, price_per_kg_l, date FROM prices
      WHERE product_id IN ${chunk} AND NOT (COALESCE(quality_flags, '{}') && ${`{${BAD_PRICE.join(",")}}`}::text[])
        AND (price_per_kg_l > 0 OR quantity > 0)
      ORDER BY product_id, date DESC NULLS LAST, id DESC`);
    for (const r of pr) {
      const per100 = Number(r.price_per_kg_l) > 0 ? Number(r.price_per_kg_l) / 10 : (Number(r.price) / Number(r.quantity)) * 100;
      if (per100 > 0) facts.get(r.product_id).price = { per100, currency: r.currency, date: r.date, source: "shelf price" };
    }
  }
  return facts;
}
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// A brand site's price without a currency symbol is in its home country's currency (marked as inferred).
const HOME_CURRENCY = {
  India: "INR", "United States": "USD", Singapore: "SGD", Malaysia: "MYR", Canada: "CAD", France: "EUR", Germany: "EUR", Italy: "EUR",
  Spain: "EUR", Netherlands: "EUR", Belgium: "EUR", Austria: "EUR", Ireland: "EUR", Portugal: "EUR", Finland: "EUR", Greece: "EUR",
  "United Kingdom": "GBP", Australia: "AUD", "New Zealand": "NZD", Japan: "JPY", "South Korea": "KRW", China: "CNY", Thailand: "THB",
  Indonesia: "IDR", Philippines: "PHP", Vietnam: "VND", "United Arab Emirates": "AED", "Saudi Arabia": "SAR", "Hong Kong": "HKD",
  Taiwan: "TWD", "Sri Lanka": "LKR", Pakistan: "PKR", Switzerland: "CHF", Sweden: "SEK", Norway: "NOK", Denmark: "DKK", Poland: "PLN",
  Mexico: "MXN", Brazil: "BRL", "South Africa": "ZAR",
};

/** Pack size in g or ml from the stored size_ml / quantity, else the size text ("600 gms", "1 Ltr", "100g"). */
export function packSize(p) {
  if (Number(p.size_ml) >= 20) return Number(p.size_ml);
  if (Number(p.quantity) >= 20) return Number(p.quantity);
  const q2 = parseQuantity(p.size);
  if (q2?.quantity >= 20) return q2.quantity;
  const m = String(p.size || "").toLowerCase().replace(/(\d),(\d)/g, "$1.$2").match(/(\d+(?:\.\d+)?)\s*(kgs?|kilo|grams?|gms?|gr|g|ml|ltr|lt|litres?|liters?|l)(?![a-z])/);
  if (!m) return null;
  const v = Number(m[1]) * (/^(kg|kgs|kilo|l|lt|ltr|litre|litres|liter|liters)$/.test(m[2]) ? 1000 : 1);
  return v >= 20 && v <= 20000 ? v : null;
}

/** A product's own listed price (brand sites, scans) per 100 ml / g, when no shelf price is stored. */
function ownPrice(p) {
  if (!(Number(p.price) > 0) || (p.quality_flags || []).some((f) => BAD_PRICE.includes(f))) return null;
  const currency = p.currency || HOME_CURRENCY[p.brand_country] || null;
  const qty = packSize(p);
  if (!currency || !qty) return null;
  return { per100: (Number(p.price) / qty) * 100, currency, date: null, source: p.currency ? "listed price" : "listed price (currency of the brand's country)" };
}

/** Aggregates over a list of products (with their facts). */
function aggregate(products, facts, fx) {
  const withRatios = [];
  const nutrition = [];
  const prices = [];
  let worst = "high";
  for (const p of products) {
    const f = facts.get(p.id) || {};
    if (f.ratios) {
      withRatios.push(f.ratios);
      const c = f.ratios.kind === "declared" ? p.confidence || "high" : (p.confidence === "low" ? "low" : "medium");
      if (CONF_RANK[c] < CONF_RANK[worst]) worst = c;
    }
    if (f.nutrition) nutrition.push(f.nutrition);
    const price = f.price || ownPrice(p);
    if (price) {
      const inr = toInr(price.per100, price.currency, fx);
      if (inr != null) prices.push({ ...price, inr });
    }
  }

  let ingredients = null;
  if (withRatios.length) {
    const ratios = Object.fromEntries(CATEGORIES.map((c) => [c, round(withRatios.reduce((s, r) => s + r.ratios[c], 0) / withRatios.length)]));
    const declared = withRatios.filter((r) => r.kind === "declared").length;
    ingredients = {
      ratios,
      products: withRatios.length,
      kind: declared === withRatios.length ? "declared" : declared === 0 ? "estimated" : "mixed",
      declaredShare: round(declared / withRatios.length, 2),
      confidence: worst,
    };
  }

  const nut = nutrition.length
    ? {
        per: nutrition.every((n) => n.per === "100ml") ? "100 ml" : "100 g",
        kcal: round(median(nutrition.map((n) => n.kcal))),
        fat: round(median(nutrition.map((n) => n.fat))),
        satFat: round(median(nutrition.map((n) => n.satFat))),
        sugar: round(median(nutrition.map((n) => n.sugar))),
        protein: round(median(nutrition.map((n) => n.protein))),
        products: nutrition.length,
        flagged: nutrition.filter((n) => n.flags.length).length,
      }
    : null;

  let price = null;
  if (prices.length) {
    const byCur = new Map();
    for (const x of prices) byCur.set(x.currency, [...(byCur.get(x.currency) || []), x.per100]);
    const original = [...byCur.entries()].sort((a, b) => b[1].length - a[1].length).map(([currency, list]) => ({
      currency, median: round(median(list), 2), products: list.length, rate: fx.perCurrency?.[currency]?.rate ?? null,
      rateDate: fx.perCurrency?.[currency]?.date ?? null, rateSource: fx.perCurrency?.[currency]?.source ?? null,
    }));
    price = {
      inrPer100: round(median(prices.map((x) => x.inr)), 2),
      min: round(Math.min(...prices.map((x) => x.inr)), 2),
      max: round(Math.max(...prices.map((x) => x.inr)), 2),
      products: prices.length,
      original,
    };
  }
  return { ingredients, nutrition: nut, price };
}

const countriesOf = (products) => new Set(products.flatMap((p) => [...(p.countries || []), p.brand_country].filter(Boolean)));

/** Zomato rating over the outlets trading under these brand names: { rating, reviews, outlets } or null. */
function zomatoFor(names, outlets) {
  const keys = names.map((n) => n.normalized_name).filter((k) => k && k.length >= 4);
  const mine = outlets.filter((o) => o.rating && keys.some((k) => o.key.includes(k)));
  if (!mine.length) return null;
  const reviews = mine.reduce((s, o) => s + (o.reviews || 0), 0);
  const rating = reviews ? mine.reduce((s, o) => s + o.rating * (o.reviews || 0), 0) / reviews : mine.reduce((s, o) => s + o.rating, 0) / mine.length;
  return { rating: round(rating), reviews, outlets: mine.length };
}

/** { fx, items: [...] } for the parsed items (missing ones come back with `missing: true`). */
export async function compareItems(db, items, { fx = null } = {}) {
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
    const facts = await productFacts(db, rows.map((r) => r.id));
    const agg = aggregate(rows, facts, rates);
    const result = {
      key: item.key,
      type: item.type,
      id: item.id ?? null,
      ...head,
      products: total,
      sampled: total > rows.length ? rows.length : null,
      ...agg,
      range: {
        products: total,
        flavours: new Set(rows.map((r) => r.flavour_id).filter(Boolean)).size || null,
        countries: countriesOf(rows).size || null,
        brands: item.type === "flavour" || item.type === "company" ? new Set(rows.map((r) => r.brand_id)).size : null,
      },
      popularity: null,
    };
    if (item.type === "brand" || item.type === "company") {
      outlets ??= await zomatoOutlets(db);
      const names = item.type === "brand"
        ? await q(db, sql`SELECT normalized_name FROM brands WHERE id = ${item.id}`)
        : await q(db, sql`SELECT normalized_name FROM brands WHERE company_id = ${item.id} AND status <> 'unverified'`);
      result.popularity = { zomato: zomatoFor(names, outlets), countries: result.range.countries };
    } else {
      result.popularity = { zomato: null, countries: result.range.countries };
    }
    if (item.type === "flavour") {
      // Side by side: each brand that makes it (most products first), with its price range and ingredient shares.
      const byBrand = new Map();
      for (const r of rows) byBrand.set(r.brand_id, [...(byBrand.get(r.brand_id) || []), r]);
      result.brands = [...byBrand.entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 15)
        .map(([id, list]) => {
          const a = aggregate(list, facts, rates);
          return { id, name: list[0].brand, products: list.length, price: a.price, ingredients: a.ingredients, nutrition: a.nutrition };
        });
    }
    out.push(result);
  }
  return {
    fx: { base: "INR", date: rates.date, source: rates.source, note: "Prices per 100 ml / 100 g in rupees at the rate stated per currency." },
    items: out,
  };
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
