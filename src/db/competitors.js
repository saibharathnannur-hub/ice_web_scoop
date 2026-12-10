// The Competitors view: brands of one country (India by default), filtered by city and market segment, with how
// many flavours each sells, its price range per 100 ml and its Zomato rating where a cached outlet lookup has one.
//
// Segment and cities come from the hand-classified seed lists (brands.segment / brands.cities, "All India" =
// sold nationally) and discovery; a brand with Zomato outlets in a city also counts as present there.
// Price per 100 ml: shelf prices with a price per kg / L (Open Prices), else the product's own price and pack size
// (brand sites, scans). A kg and a litre are treated alike (labelled "per 100 ml / 100 g").
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { normalizeEntityName } from "./normalize.js";
import { QueryError } from "./queries.js";

export const SEGMENTS = ["mass", "premium", "artisanal", "kulfi", "d2c"];
export const NATIONAL = "All India";

// Zomato and older spellings -> the city names used in brands.cities.
const CITY_ALIASES = {
  bangalore: "Bengaluru", bengaluru: "Bengaluru", bombay: "Mumbai", mumbai: "Mumbai", thane: "Mumbai", "navi mumbai": "Mumbai",
  delhi: "Delhi NCR", "new delhi": "Delhi NCR", "delhi ncr": "Delhi NCR", ncr: "Delhi NCR", gurgaon: "Delhi NCR", gurugram: "Delhi NCR",
  noida: "Delhi NCR", ghaziabad: "Delhi NCR", faridabad: "Delhi NCR", calcutta: "Kolkata", kolkata: "Kolkata", madras: "Chennai",
  chennai: "Chennai", cochin: "Kochi", kochi: "Kochi", ernakulam: "Kochi", mangalore: "Mangaluru", mangaluru: "Mangaluru",
  hyderabad: "Hyderabad", secunderabad: "Hyderabad", pune: "Pune", ahmedabad: "Ahmedabad", chandigarh: "Chandigarh", mohali: "Chandigarh",
  jaipur: "Jaipur", lucknow: "Lucknow", trivandrum: "Thiruvananthapuram", thiruvananthapuram: "Thiruvananthapuram",
};
export function canonicalCity(name) {
  const s = String(name ?? "").trim();
  return CITY_ALIASES[s.toLowerCase()] || s;
}

/** Zomato outlets from every cached lookup: [{ name, key, city, rating, reviews }]. */
export async function zomatoOutlets(db) {
  const rows = rowsOf(await db.execute(sql`SELECT payload FROM fetch_cache WHERE source = 'zomato'`));
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    for (const o of r.payload?.outlets || []) {
      if (!o?.name || seen.has(o.url)) continue;
      seen.add(o.url);
      const overall = (o.ratings || []).find((x) => /overall|dining|delivery/i.test(x.type || "")) || (o.ratings || [])[0];
      out.push({ name: o.name, key: normalizeEntityName(o.name), city: canonicalCity(o.city), rating: Number(overall?.rating) || null, reviews: Number(overall?.reviewCount) || 0 });
    }
  }
  return out;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

/**
 * { country, city, segment, cities: [{ city, brands }], segments: [{ segment, brands }], total, brands: [{ id, name,
 * segment, cities, national, flavours, products, price100: { min, median, max, currency, n } | null,
 * zomato: { rating, outlets, reviews } | null, website }] }
 */
export async function competitors(db, { country = "India", city = null, segment = null } = {}) {
  const ctry = String(country || "India").slice(0, 60);
  const seg = segment ? String(segment).toLowerCase() : null;
  if (seg && !SEGMENTS.includes(seg)) throw new QueryError(`segment must be one of: ${SEGMENTS.join(", ")}.`);
  const wantCity = city ? canonicalCity(String(city).slice(0, 60)) : null;

  const brands = rowsOf(
    await db.execute(sql`
      SELECT b.id, b.name, b.normalized_name, b.segment, b.cities, b.website,
             count(DISTINCT p.flavour_id)::int AS flavours, count(DISTINCT p.id)::int AS products
      FROM brands b LEFT JOIN products p ON p.brand_id = b.id AND p.status <> 'unverified'
      WHERE b.country ILIKE ${ctry} AND b.status <> 'unverified'
      GROUP BY b.id`)
  );
  const ids = brands.map((b) => b.id);
  const priceRows = ids.length
    ? rowsOf(
        await db.execute(sql`
          SELECT p.brand_id, (pr.price_per_kg_l / 10)::float AS per100, pr.currency
          FROM prices pr JOIN products p ON p.id = pr.product_id
          WHERE p.brand_id IN ${ids} AND pr.price_per_kg_l > 0 AND p.status <> 'unverified'
          UNION ALL
          SELECT p.brand_id, (p.price / p.size_ml * 100)::float AS per100, p.currency
          FROM products p
          WHERE p.brand_id IN ${ids} AND p.price > 0 AND p.size_ml >= 20 AND p.currency IS NOT NULL AND p.status <> 'unverified'
            AND NOT EXISTS (SELECT 1 FROM prices x WHERE x.product_id = p.id AND x.price_per_kg_l > 0)`)
      )
    : [];
  const prices = new Map();
  for (const r of priceRows) {
    if (!(r.per100 > 0) || r.per100 > 100000) continue;
    const list = prices.get(r.brand_id) || [];
    list.push(r);
    prices.set(r.brand_id, list);
  }

  const outlets = await zomatoOutlets(db);
  const result = [];
  const cityCount = new Map();
  const segCount = new Map();
  for (const b of brands) {
    const mine = b.normalized_name.length >= 4 ? outlets.filter((o) => o.key.includes(b.normalized_name)) : [];
    const cities = [...new Set([...(b.cities || []).map(canonicalCity), ...mine.map((o) => o.city).filter(Boolean)])].sort();
    for (const c of cities) cityCount.set(c, (cityCount.get(c) || 0) + 1);
    if (b.segment) segCount.set(b.segment, (segCount.get(b.segment) || 0) + 1);
    const national = cities.includes(NATIONAL);
    if (wantCity && !(cities.includes(wantCity) || (national && wantCity !== NATIONAL))) continue;
    if (seg && b.segment !== seg) continue;

    // Price range in the brand's most used currency.
    const list = prices.get(b.id) || [];
    const byCur = new Map();
    for (const r of list) byCur.set(r.currency, [...(byCur.get(r.currency) || []), r.per100]);
    const [currency, values] = [...byCur.entries()].sort((a, b2) => b2[1].length - a[1].length)[0] || [];
    const round = (x) => Math.round(x * 100) / 100;
    const price100 = values?.length ? { min: round(Math.min(...values)), median: round(median(values)), max: round(Math.max(...values)), currency, n: values.length } : null;

    const rated = mine.filter((o) => o.rating && (!wantCity || o.city === wantCity || wantCity === NATIONAL));
    const reviews = rated.reduce((s, o) => s + (o.reviews || 0), 0);
    const zomato = rated.length
      ? {
          rating: Math.round((reviews ? rated.reduce((s, o) => s + o.rating * (o.reviews || 0), 0) / reviews : rated.reduce((s, o) => s + o.rating, 0) / rated.length) * 10) / 10,
          outlets: rated.length,
          reviews,
        }
      : null;

    result.push({ id: b.id, name: b.name, segment: b.segment, cities, national, flavours: b.flavours, products: b.products, price100, zomato, website: b.website });
  }
  result.sort((a, b) => b.flavours - a.flavours || b.products - a.products || a.name.localeCompare(b.name));
  return {
    country: ctry,
    city: wantCity,
    segment: seg,
    total: result.length,
    cities: [...cityCount.entries()].map(([c, n]) => ({ city: c, brands: n })).sort((a, b) => b.brands - a.brands || a.city.localeCompare(b.city)),
    segments: SEGMENTS.map((s) => ({ segment: s, brands: segCount.get(s) || 0 })),
    brands: result,
  };
}
