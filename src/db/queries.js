// Read side of the database, behind /api/db/*. Every function takes the drizzle db and returns plain JSON.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { normalizeEntityName, normalizeFlavourName } from "./normalize.js";
import { ingredientLists, nutritionFor, pricesFor } from "./details.js";
import { QUALITY_FLAG } from "./ingredients.js";

/** A brand with fewer stored products than this gets "Only N products found in open sources" + "Search online". */
export const FEW_PRODUCTS = 5;

const q = async (db, query) => rowsOf(await db.execute(query));
const int = (v, def, min, max) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

export class QueryError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function paging({ page, pageSize } = {}) {
  const size = int(pageSize, 20, 1, 100);
  const p = int(page, 1, 1, 10000);
  return { page: p, pageSize: size, offset: (p - 1) * size };
}

// ---------------------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------------------

// Fuzzy: substring of the display name, or trigram-similar normalized name / alias. Best matches first.
function entitySearch(type, key, like, { limit, offset, count = false }) {
  const table = sql.raw(type === "company" ? "companies" : "brands");
  const extra =
    type === "company"
      ? sql`t.country, t.website, t.is_inferred AS inferred, (SELECT count(*)::int FROM brands b WHERE b.company_id = t.id) AS brands,
            (SELECT count(*)::int FROM products p JOIN brands b ON b.id = p.brand_id WHERE b.company_id = t.id AND p.status <> 'unverified') AS products`
      : sql`t.country, t.website, t.company_id, (SELECT name FROM companies c WHERE c.id = t.company_id) AS company,
            (SELECT count(*)::int FROM products p WHERE p.brand_id = t.id AND p.status <> 'unverified') AS products`;
  const match = sql`(t.name ILIKE ${like} OR t.normalized_name % ${key} OR t.normalized_name LIKE ${key + "%"}
       OR EXISTS (SELECT 1 FROM aliases a WHERE a.entity_type = ${type} AND a.entity_id = t.id AND (a.alias % ${key} OR a.alias = ${key})))
       ${type === "brand" ? sql` AND t.status <> 'unverified'` : sql``}`;
  if (count) return sql`SELECT count(*)::int AS n FROM ${table} t WHERE ${match}`;
  return sql`SELECT t.id, t.name, ${extra},
      GREATEST(similarity(t.normalized_name, ${key}), CASE WHEN t.normalized_name = ${key} THEN 2 WHEN t.normalized_name LIKE ${key + "%"} THEN 1 ELSE 0 END) AS score
    FROM ${table} t WHERE ${match} ORDER BY score DESC, products DESC, t.name LIMIT ${limit} OFFSET ${offset}`;
}

function flavourSearch(key, like, { limit, offset, count = false }) {
  const match = sql`(f.name ILIKE ${like} OR f.normalized_name % ${key} OR f.normalized_name LIKE ${"%" + key + "%"}) AND f.status <> 'unverified'`;
  if (count) return sql`SELECT count(*)::int AS n FROM flavours f WHERE ${match}`;
  return sql`SELECT f.id, f.name, f.base_type, f.family, f.verified,
      (SELECT count(*)::int FROM products p WHERE p.flavour_id = f.id AND p.status <> 'unverified') AS products,
      GREATEST(similarity(f.normalized_name, ${key}), CASE WHEN f.normalized_name = ${key} THEN 2 ELSE 0 END) AS score
    FROM flavours f WHERE ${match} ORDER BY score DESC, products DESC, f.name LIMIT ${limit} OFFSET ${offset}`;
}

function productSearch(like, key, { limit, offset, count = false }) {
  const match = sql`(p.product_name ILIKE ${like} OR p.barcode = ${key}) AND p.status <> 'unverified'`;
  if (count) return sql`SELECT count(*)::int AS n FROM products p WHERE ${match}`;
  return sql`SELECT p.id, p.product_name AS name, p.size, p.price, p.currency, p.format, p.barcode, p.image_url,
      b.id AS brand_id, b.name AS brand, f.name AS flavour
    FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id
    WHERE ${match} ORDER BY similarity(p.product_name, ${key}) DESC, p.product_name LIMIT ${limit} OFFSET ${offset}`;
}

const TYPES = ["company", "brand", "flavour", "product"];

/**
 * search({ q, type, page, pageSize }): one type -> { type, items, total, page, pageSize };
 * type "all" -> the first page of each type: { results: { company: {...}, brand: {...}, ... } }.
 */
export async function search(db, { q: text, type = "all", page, pageSize } = {}) {
  const raw = String(text ?? "").trim().slice(0, 80);
  if (raw.length < 2) throw new QueryError("Type at least 2 characters to search.");
  if (type !== "all" && !TYPES.includes(type)) throw new QueryError(`type must be all, ${TYPES.join(", ")}.`);
  const like = `%${raw.replace(/[%_\\]/g, "\\$&")}%`;
  const entityKey = normalizeEntityName(raw) || raw.toLowerCase();
  const flavourKey = normalizeFlavourName(raw) || raw.toLowerCase();

  const run = async (t, opts) => {
    const build = (o) =>
      t === "flavour" ? flavourSearch(flavourKey, like, o) : t === "product" ? productSearch(like, raw, o) : entitySearch(t, entityKey, like, o);
    const [items, [{ n }]] = await Promise.all([q(db, build(opts)), q(db, build({ ...opts, count: true }))]);
    return { type: t, items: items.map(({ score, ...rest }) => rest), total: n, page: opts.page, pageSize: opts.limit };
  };

  if (type !== "all") {
    const p = paging({ page, pageSize });
    return run(type, { limit: p.pageSize, offset: p.offset, page: p.page });
  }
  const size = int(pageSize, 8, 1, 25);
  const results = {};
  for (const t of TYPES) results[t] = await run(t, { limit: size, offset: 0, page: 1 });
  return { query: raw, results };
}

// ---------------------------------------------------------------------------------------------------------
// One company
// ---------------------------------------------------------------------------------------------------------

export async function getCompany(db, id) {
  const companyId = int(id, NaN, 1, 2 ** 31 - 1);
  if (!Number.isFinite(companyId)) throw new QueryError("Give a company id.");
  const [company] = await q(
    db,
    sql`SELECT c.*, p.name AS parent_name FROM companies c LEFT JOIN companies p ON p.id = c.parent_company_id WHERE c.id = ${companyId}`
  );
  if (!company) throw new QueryError("No company with that id.", 404);

  // A parent's view includes its direct subsidiaries' brands (Unilever -> Kwality Wall's -> its products).
  const family = sql`(SELECT ${companyId}::int UNION SELECT id FROM companies WHERE parent_company_id = ${companyId})`;
  const [subsidiaries, brands, products, flavours, sources] = await Promise.all([
    q(db, sql`SELECT id, name, country FROM companies WHERE parent_company_id = ${companyId} ORDER BY name`),
    q(db, sql`SELECT b.id, b.name, b.website, b.country, b.company_id, (SELECT count(*)::int FROM products p WHERE p.brand_id = b.id AND p.status <> 'unverified') AS products
              FROM brands b WHERE b.company_id IN ${family} AND b.status <> 'unverified' ORDER BY products DESC, b.name`),
    q(db, sql`SELECT p.id, p.product_name, p.format, p.size, p.size_ml, p.price, p.currency, p.barcode, p.image_url, p.ingredients,
                     p.ingredients_quality, p.quantity, p.quantity_unit,
                     p.countries, b.name AS brand, f.id AS flavour_id, f.name AS flavour, f.base_type, f.verified,
                     pr.price AS seen_price, pr.currency AS seen_currency, pr.price_per_kg_l AS seen_per_kg_l, pr.date AS seen_date, pr.country AS seen_country,
                     (SELECT s.url FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id ORDER BY s.fetched_at DESC LIMIT 1) AS source_url
              FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id
              LEFT JOIN LATERAL (SELECT price, currency, price_per_kg_l, date, country FROM prices x WHERE x.product_id = p.id
                                 ORDER BY x.date DESC NULLS LAST, x.id DESC LIMIT 1) pr ON TRUE
              WHERE b.company_id IN ${family} AND p.status <> 'unverified' ORDER BY b.name, f.name NULLS LAST, p.product_name LIMIT 1000`),
    q(db, sql`SELECT f.id, f.name, f.base_type, f.family, f.verified, count(p.id)::int AS products
              FROM flavours f JOIN products p ON p.flavour_id = f.id JOIN brands b ON b.id = p.brand_id
              WHERE b.company_id IN ${family} AND p.status <> 'unverified' AND f.status <> 'unverified' GROUP BY f.id ORDER BY products DESC, f.name`),
    q(db, sql`SELECT source_name, url, fetched_at FROM sources WHERE entity_type = 'company' AND entity_id = ${companyId} ORDER BY fetched_at DESC LIMIT 20`),
  ]);
  // Ranked ingredients and nutrition, for the expandable details under each product.
  const ids = products.map((p) => p.id);
  const [lists, nutrients] = await Promise.all([ingredientLists(db, ids), nutritionFor(db, ids)]);
  for (const p of products) {
    p.ingredient_list = lists.get(p.id) || null;
    p.nutrition = nutrients.get(p.id) || null;
    p.ingredients_flagged = p.ingredients_quality != null && p.ingredients_quality < QUALITY_FLAG;
  }
  return { company, subsidiaries, brands, flavours, products, sources };
}

// ---------------------------------------------------------------------------------------------------------
// Flavours with filters
// ---------------------------------------------------------------------------------------------------------

export async function listFlavours(db, { country, base_type: baseType, brand, verified, q: text, page, pageSize } = {}) {
  const p = paging({ page, pageSize });
  // Unverified (ungrounded LLM) flavours and products are hidden from the site.
  const filters = [sql`f.status <> 'unverified'`];
  if (baseType) filters.push(sql`f.base_type = ${String(baseType)}`);
  if (verified === "true" || verified === "false") filters.push(sql`f.verified = ${verified === "true"}`);
  if (text) filters.push(sql`(f.name ILIKE ${"%" + String(text).slice(0, 60) + "%"} OR f.family ILIKE ${"%" + String(text).slice(0, 60) + "%"})`);
  // Country and brand narrow the products a flavour must appear in.
  const productFilters = [sql`p.flavour_id = f.id`, sql`p.status <> 'unverified'`];
  if (country) {
    const c = String(country).slice(0, 60);
    productFilters.push(sql`(b.country ILIKE ${c} OR EXISTS (SELECT 1 FROM unnest(p.countries) x WHERE x ILIKE ${c}))`);
  }
  if (brand) {
    const asId = Number(brand);
    productFilters.push(
      Number.isInteger(asId) && asId > 0 ? sql`b.id = ${asId}` : sql`b.normalized_name = ${normalizeEntityName(String(brand)) || String(brand)}`
    );
  }
  const scoped = country || brand;
  const productWhere = sql.join(productFilters, sql` AND `);
  if (scoped) filters.push(sql`EXISTS (SELECT 1 FROM products p JOIN brands b ON b.id = p.brand_id WHERE ${productWhere})`);
  const where = sql.join(filters, sql` AND `);

  const [items, [{ n }]] = await Promise.all([
    q(db, sql`SELECT f.id, f.name, f.base_type, f.family, f.verified,
                (SELECT count(*)::int FROM products p JOIN brands b ON b.id = p.brand_id WHERE ${productWhere}) AS products,
                (SELECT array_agg(DISTINCT b.name) FROM (SELECT b.name FROM products p JOIN brands b ON b.id = p.brand_id WHERE ${productWhere} LIMIT 6) b) AS brands
              FROM flavours f WHERE ${where} ORDER BY products DESC, f.name LIMIT ${p.pageSize} OFFSET ${p.offset}`),
    q(db, sql`SELECT count(*)::int AS n FROM flavours f WHERE ${where}`),
  ]);
  return { items, total: n, page: p.page, pageSize: p.pageSize };
}

// ---------------------------------------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------------------------------------

export async function stats(db) {
  const [totals] = await q(
    db,
    sql`SELECT (SELECT count(*)::int FROM companies) AS companies,
               (SELECT count(*)::int FROM companies WHERE NOT is_inferred) AS companies_confirmed,
               (SELECT count(*)::int FROM brands) AS brands,
               (SELECT count(*)::int FROM flavours) AS flavours,
               (SELECT count(*)::int FROM flavours WHERE verified) AS flavours_verified,
               (SELECT count(*)::int FROM products) AS products,
               (SELECT count(*)::int FROM sources) AS sources,
               (SELECT count(DISTINCT country)::int FROM brands WHERE country IS NOT NULL) AS countries`
  );
  const [lastCrawl, bySource, baseTypes] = await Promise.all([
    q(db, sql`SELECT id, source, status, started_at, finished_at, items_found, items_new, errors FROM crawl_runs
              WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`),
    q(db, sql`SELECT DISTINCT ON (source) source, status, finished_at, items_found, items_new
              FROM crawl_runs WHERE finished_at IS NOT NULL ORDER BY source, finished_at DESC`),
    q(db, sql`SELECT base_type, count(*)::int AS n FROM flavours GROUP BY base_type ORDER BY n DESC`),
  ]);
  return { totals, lastCrawl: lastCrawl[0] ?? null, sources: bySource, baseTypes };
}

// ---------------------------------------------------------------------------------------------------------
// The brand scanner's database-first lookup
// ---------------------------------------------------------------------------------------------------------

/**
 * The stored data for a typed brand name, in the same shape /api/scan returns, or { found: false }.
 * Exact name or alias first; otherwise a close trigram match (similarity >= 0.6) so typos still hit.
 */
export async function lookupBrand(db, name) {
  const key = normalizeEntityName(name);
  if (!key) return { found: false };
  let [brand] = await q(
    db,
    sql`SELECT b.* FROM brands b WHERE (b.normalized_name = ${key}
        OR b.id IN (SELECT entity_id FROM aliases WHERE entity_type = 'brand' AND alias = ${key})) AND b.status <> 'unverified' LIMIT 1`
  );
  if (!brand) {
    [brand] = await q(
      db,
      sql`SELECT b.* FROM brands b WHERE b.normalized_name % ${key} AND similarity(b.normalized_name, ${key}) >= 0.6 AND b.status <> 'unverified'
          ORDER BY similarity(b.normalized_name, ${key}) DESC LIMIT 1`
    );
  }
  if (!brand) return { found: false };

  const rows = await q(
    db,
    sql`SELECT p.id, p.product_name, p.size, p.size_ml, p.price, p.currency, p.ingredients, p.ingredients_quality, p.ingredients_source,
               p.barcode, p.quantity, p.quantity_unit, f.name AS flavour,
               (SELECT max(s.fetched_at) FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id) AS fetched_at,
               (SELECT s.url FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id ORDER BY s.fetched_at DESC LIMIT 1) AS source_url
        FROM products p LEFT JOIN flavours f ON f.id = p.flavour_id WHERE p.brand_id = ${brand.id} AND p.status <> 'unverified'
        ORDER BY f.name NULLS LAST, p.product_name LIMIT 500`
  );
  const [company] = brand.company_id ? await q(db, sql`SELECT id, name, is_inferred FROM companies WHERE id = ${brand.company_id}`) : [];
  const ids = rows.map((r) => r.id);
  const [lists, nutrition, prices] = await Promise.all([ingredientLists(db, ids), nutritionFor(db, ids), pricesFor(db, ids)]);

  // One table row per flavour, with every pack size / price under it (the scanner's table shape), plus the
  // details the brand page shows: ranked ingredients with percentages, nutrition, observed prices per kg / L.
  const byFlavour = new Map();
  for (const r of rows) {
    const flavor = r.flavour || r.product_name;
    const row = byFlavour.get(flavor) || {
      flavor, description: null, ingredients: [], sizes: [], price: null, currency: null, sourcePageUrl: r.source_url,
      productIds: [], ingredientList: null, ingredientsQuality: null, ingredientsFlagged: false, ingredientsSource: null,
      nutrition: null, prices: [],
    };
    row.productIds.push(r.id);
    if (r.flavour && r.product_name !== r.flavour && !row.description) row.description = r.product_name;
    // The row's ingredients come from its cleanest product text.
    if (r.ingredients && (row.ingredientsQuality == null || (r.ingredients_quality ?? 0.8) > row.ingredientsQuality)) {
      row.ingredients = r.ingredients.split(/,\s*(?![^()]*\))/).slice(0, 20).map((s) => s.trim());
      row.ingredientsQuality = r.ingredients_quality ?? 0.8;
      row.ingredientsFlagged = r.ingredients_quality != null && r.ingredients_quality < QUALITY_FLAG;
      row.ingredientsSource = r.ingredients_source;
      if (lists.has(r.id)) row.ingredientList = lists.get(r.id);
    }
    if (!row.ingredientList && lists.has(r.id) && !row.ingredientsFlagged) row.ingredientList = lists.get(r.id);
    if (!row.nutrition && nutrition.has(r.id)) row.nutrition = nutrition.get(r.id);
    for (const p of prices.get(r.id) || []) if (row.prices.length < 6) row.prices.push({ ...p, size: r.size });
    // Observed shelf prices (Open Prices) fill sizes the source listed without one.
    const shelf = (prices.get(r.id) || [])[0];
    const price = r.price != null ? { price: Number(r.price), currency: r.currency } : shelf ? { price: shelf.price, currency: shelf.currency } : null;
    if (r.size || r.size_ml) {
      row.sizes.push({ label: r.size, ml: r.size_ml ? Math.round(r.size_ml) : null, price: price?.price ?? null, currency: price?.currency ?? null, perKgL: shelf?.perKgL ?? null, per: shelf?.per ?? null });
    } else if (price && row.price == null) {
      row.price = price.price;
      row.currency = price.currency;
    }
    byFlavour.set(flavor, row);
  }
  const fetched = rows.map((r) => r.fetched_at).filter(Boolean).map((d) => new Date(d).getTime());
  const sources = [...new Set(rows.map((r) => r.source_url).filter(Boolean))].slice(0, 20);
  return {
    found: true,
    brandId: brand.id,
    company: company && !company.is_inferred ? { id: company.id, name: company.name } : null,
    website: brand.website,
    brand: brand.name,
    notes: null,
    products: [...byFlavour.values()],
    _meta: {
      fromDatabase: true,
      productCount: rows.length,
      // Under FEW_PRODUCTS the page says so and offers "Search online".
      fewProducts: rows.length < FEW_PRODUCTS,
      lastUpdated: fetched.length ? new Date(Math.max(...fetched)).toISOString() : null,
      sources,
      pagesScanned: sources, // the scanner's "Pages scanned" list shows them
    },
  };
}
