// Search by flavour: every brand and product for a flavour, grouped by country, with the newest price and the
// ingredient list. Multilingual through the flavour families: "fraise", "fragola" and "strawberry" are one search.
//
// Database first. "Search online" (or nothing stored) asks Open Prices' copy of the Open Food Facts product list
// (ODbL; prices.openfoodfacts.org allows the API, unlike world.openfoodfacts.org /api and search.openfoodfacts.org),
// saves what it finds through the crawler's deduplicating store, and caches the query in fetch_cache for a week,
// so the same search again reads only the database.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { stripAccents, flavourTerms, FLAVOUR_FAMILIES, normalizeFlavourName } from "./normalize.js";
import { QUALITY_FLAG } from "./ingredients.js";
import { ingredientLists } from "./details.js";
import { QueryError } from "./queries.js";

const q = async (db, query) => rowsOf(await db.execute(query));
const MAX_PRODUCTS = 300;
const MAX_COUNTRIES_PER_PRODUCT = 6;

/**
 * What a typed flavour means: { query, family, terms, mode }. A query that names a family in any language
 * ("fraise", "schoko", "Pistachio") searches the whole family; anything else ("mint choc chip cookie") is a phrase.
 */
export function resolveFlavourQuery(text) {
  const query = String(text ?? "").trim().slice(0, 80);
  const plain = stripAccents(query).toLowerCase().replace(/\s+/g, " ").trim();
  if (plain.length < 2) throw new QueryError("Type at least 2 characters of a flavour.");
  const family = FLAVOUR_FAMILIES.find((f) => f.toLowerCase() === plain || flavourTerms(f).some((t) => t === plain || (plain.length >= 4 && t.startsWith(plain)) || (t.length >= 5 && plain.startsWith(t) && plain.length - t.length <= 3 && !plain.slice(t.length).includes(" ")) || (t.length >= 4 && plain === `${t}s`)));
  if (family) return { query, family, terms: flavourTerms(family), mode: "family" };
  return { query, family: null, terms: [plain], mode: "phrase" };
}

/** The SQL condition a product must meet for this flavour. */
export function flavourMatchCondition({ family, terms }) {
  // Terms of 3 letters or fewer ("ube", "gur", "aam", "fig") match whole words only: as substrings they hit
  // "tube", "yogurt", "Haagen". Longer ones match anywhere ("erdbeer" in "erdbeereis").
  const nameMatch = sql.join(
    terms.flatMap((t) => {
      if (t.length <= 3) {
        const word = `\\m${t.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")}\\M`;
        return [sql`f.normalized_name ~* ${word}`, sql`p.product_name ~* ${word}`];
      }
      const like = `%${t.replace(/[%_\\]/g, "\\$&")}%`;
      return [sql`f.normalized_name LIKE ${like}`, sql`p.product_name ILIKE ${like}`];
    }),
    sql` OR `
  );
  return family ? sql`(f.family = ${family} OR ${nameMatch})` : sql`(${nameMatch})`;
}

/**
 * The stored answer: { query, family, terms, mode, total, countries: [{ country, products, brands: [...] }],
 * lastUpdated, online }. `country` narrows it to one country.
 */
export async function searchFlavourStored(db, text, { country = null } = {}) {
  const resolved = resolveFlavourQuery(text);
  const where = flavourMatchCondition(resolved);
  const countryFilter = country
    ? sql`AND (b.country ILIKE ${String(country)} OR EXISTS (SELECT 1 FROM unnest(p.countries) x WHERE x ILIKE ${String(country)}))`
    : sql``;
  const [{ n: total }] = await q(
    db,
    sql`SELECT count(*)::int AS n FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id
        WHERE ${where} ${countryFilter} AND p.status <> 'unverified'`
  );
  const rows = await q(
    db,
    sql`SELECT p.id, p.product_name, p.size, p.quantity, p.quantity_unit, p.barcode, p.image_url, p.countries,
               p.ingredients, p.ingredients_quality, p.ingredients_source, p.format,
               b.id AS brand_id, b.name AS brand, b.country AS brand_country,
               f.name AS flavour, f.family, f.base_type,
               pr.price, pr.currency, pr.price_per_kg_l, pr.date AS price_date, pr.country AS price_country, pr.source_name AS price_source,
               (SELECT max(s.fetched_at) FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id) AS fetched_at,
               (SELECT s.url FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id ORDER BY s.fetched_at DESC LIMIT 1) AS source_url
        FROM products p
        JOIN brands b ON b.id = p.brand_id
        LEFT JOIN flavours f ON f.id = p.flavour_id
        LEFT JOIN LATERAL (
          SELECT price, currency, price_per_kg_l, date, country, source_name FROM prices x WHERE x.product_id = p.id
          ORDER BY x.date DESC NULLS LAST, x.id DESC LIMIT 1
        ) pr ON TRUE
        WHERE ${where} ${countryFilter} AND p.status <> 'unverified'
        ORDER BY (pr.price IS NOT NULL) DESC, (p.ingredients IS NOT NULL) DESC, b.name, p.product_name
        LIMIT ${MAX_PRODUCTS}`
  );
  const ingredients = await ingredientLists(db, rows.map((r) => r.id));

  // Group: country -> brand -> products. A product sold in several countries is listed under each.
  const byCountry = new Map();
  for (const r of rows) {
    // Asked for one country: list the product under that country only (spelled as stored).
    const asked = country ? String(country).toLowerCase() : null;
    const countries = asked
      ? [[...(r.countries || []), r.brand_country].find((c) => c && c.toLowerCase() === asked) || String(country)]
      : (r.countries?.length ? r.countries : [r.brand_country || "Unknown"]).slice(0, MAX_COUNTRIES_PER_PRODUCT);
    const product = {
      id: r.id,
      name: r.product_name,
      flavour: r.flavour,
      family: r.family,
      baseType: r.base_type,
      format: r.format,
      size: r.size,
      quantity: r.quantity,
      unit: r.quantity_unit,
      barcode: r.barcode,
      imageUrl: r.image_url,
      price: r.price == null ? null : {
        price: Number(r.price), currency: r.currency, perKgL: r.price_per_kg_l == null ? null : Number(r.price_per_kg_l),
        unit: r.quantity_unit === "g" ? "kg" : "L", date: r.price_date, country: r.price_country, source: r.price_source,
      },
      ingredients: ingredients.get(r.id) || null,
      ingredientsText: ingredients.has(r.id) ? null : r.ingredients,
      ingredientsQuality: r.ingredients_quality,
      ingredientsFlagged: r.ingredients_quality != null && r.ingredients_quality < QUALITY_FLAG,
      ingredientsSource: r.ingredients_source,
      sourceUrl: r.source_url,
    };
    for (const c of countries) {
      const group = byCountry.get(c) || { country: c, products: 0, brands: new Map() };
      const brand = group.brands.get(r.brand_id) || { id: r.brand_id, name: r.brand, products: [] };
      brand.products.push(product);
      group.brands.set(r.brand_id, brand);
      group.products++;
      byCountry.set(c, group);
    }
  }
  const countries = [...byCountry.values()]
    .map((g) => ({ country: g.country, products: g.products, brands: [...g.brands.values()].sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => (a.country === "Unknown") - (b.country === "Unknown") || b.products - a.products || a.country.localeCompare(b.country));
  const fetched = rows.map((r) => r.fetched_at).filter(Boolean).map((d) => new Date(d).getTime());
  return {
    ...resolved,
    total,
    shown: rows.length,
    countries,
    lastUpdated: fetched.length ? new Date(Math.max(...fetched)).toISOString() : null,
  };
}

export const OPEN_PRICES_PRODUCTS = "https://prices.openfoodfacts.org/api/v1/products";
const ONLINE_TERMS = 4; // requests per online search (one per term, a second apart)
const ONLINE_PAGE_SIZE = 100;

/**
 * Asks Open Prices' product list for frozen desserts whose name has one of the flavour's words, and saves them.
 * Returns { found, saved, terms }. `fetchJson(url)` and `save(record)` are injected (politeFetch and the store).
 */
export async function searchFlavourOnline(resolved, { fetchJson, save, recordFromProduct }) {
  const terms = [...new Set([resolved.mode === "phrase" ? resolved.terms[0] : resolved.query.toLowerCase(), ...resolved.terms])]
    .filter((t) => t.length >= 3)
    .slice(0, ONLINE_TERMS);
  const seen = new Set();
  let saved = 0;
  for (const term of terms) {
    const params = new URLSearchParams({ categories_tags__contains: "en:frozen-desserts", product_name__like: term, size: String(ONLINE_PAGE_SIZE) });
    const res = await fetchJson(`${OPEN_PRICES_PRODUCTS}?${params}`);
    for (const p of res?.items || []) {
      if (!p?.code || seen.has(p.code)) continue;
      seen.add(p.code);
      const rec = recordFromProduct({ ...p, countries_tags: p.countries_tags || [] });
      if (!rec) continue;
      await save(rec);
      saved++;
    }
  }
  return { found: seen.size, saved, terms };
}

/** The fetch_cache key of an online flavour search: the family when there is one, else the phrase. */
export const onlineCacheKey = (resolved) => (resolved.family ? `family:${resolved.family}` : `phrase:${normalizeFlavourName(resolved.terms[0]) || resolved.terms[0]}`);
