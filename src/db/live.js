// The site's live lookups, database first. Each one reads its stored result when it is fresh enough and only
// goes to the network (Tavily, Apify, Gemini, news feeds) when it is missing or stale; a fresh result is then
// stored. With no database (no DATABASE_URL on Vercel) these behave exactly like the plain live functions.
// A database error never fails a request: it is logged and the live path runs.
import { getDb } from "./client.js";
import { cacheGet, cachePut, Store } from "./store.js";
import { lookupBrand } from "./queries.js";
import { ingest } from "../crawler/run.js";
import { detectBaseType, normalizeEntityName, extractFlavour, flavourFamily } from "./normalize.js";
import { findBrandLinks } from "../brandSearch.js";
import { lookupZomatoOutlets } from "../zomatoLookup.js";
import { buildNewsReport } from "../news/report.js";
import { fetchCompanySales } from "../companySales.js";
import { scanSite } from "../scan.js";

const DAY = 24 * 60 * 60 * 1000;
export const MAX_AGE = {
  brandlinks: 30 * DAY, // a brand's website and outlets rarely change; each miss costs Tavily credits
  zomato: 7 * DAY, // ratings drift slowly; each miss is a paid Apify run
  sales: 30 * DAY, // annual figures
  news: 60 * 60 * 1000, // news goes stale fast
};

const warn = (what, err) => console.warn(`[db] ${what} skipped: ${String(err?.message || err).slice(0, 200)}`);

async function dbOrNull() {
  try {
    return await getDb();
  } catch (err) {
    warn("database", err);
    return null;
  }
}

/**
 * Runs `fetchLive` unless a fresh stored copy exists; stores what it fetched. Adds `_cache` to the result.
 * `cachedOnly`: never fetch live (no search credits, no Gemini); null when nothing is stored.
 */
export async function cached(source, key, fetchLive, { fresh = false, cachedOnly = false, maxAgeMs = MAX_AGE[source] } = {}) {
  const db = await dbOrNull();
  if (db && !fresh) {
    try {
      const hit = await cacheGet(db, source, key, maxAgeMs);
      if (hit) return { ...hit.payload, _cache: { hit: true, fetchedAt: hit.fetchedAt } };
    } catch (err) {
      warn(`reading ${source} cache`, err);
    }
  }
  if (cachedOnly) return null;
  const result = await fetchLive();
  if (db && result) {
    try {
      await cachePut(db, source, key, result);
    } catch (err) {
      warn(`storing ${source} result`, err);
    }
  }
  return result && typeof result === "object" ? { ...result, _cache: { hit: false, fetchedAt: new Date().toISOString() } } : result;
}

const listKey = (urls) => [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(String))].sort().join(" ");

export const brandLinks = (name, opts) => cached("brandlinks", normalizeEntityName(name) || String(name).toLowerCase(), () => findBrandLinks(name), opts);
export const zomatoOutlets = (urls, opts) => cached("zomato", listKey(urls), () => lookupZomatoOutlets(urls), opts);
export const companySales = (brand, opts) => cached("sales", normalizeEntityName(brand) || String(brand), () => fetchCompanySales(brand), opts);
export function newsReport(params) {
  const { query = "", region = "both", days = 7, deep = false, fresh = false } = params || {};
  const key = JSON.stringify([String(query).trim().toLowerCase(), region, Number(days), Boolean(deep)]);
  return cached("news", key, () => buildNewsReport(params), { fresh });
}

/** The stored table for a typed brand name, or { enabled: false } / { found: false }. */
export async function databaseLookup(name) {
  const db = await dbOrNull();
  if (!db) return { enabled: false };
  try {
    return { enabled: true, ...(await lookupBrand(db, name)) };
  } catch (err) {
    warn("brand lookup", err);
    return { enabled: false };
  }
}

/** A live scan, then its table saved into the permanent tables so the next search for the brand is instant. */
export async function scanAndStore(urls, options = {}) {
  const result = await scanSite(urls, options);
  const db = await dbOrNull();
  if (db) {
    try {
      await saveScan(db, result, { sites: Array.isArray(urls) ? urls : [urls], brand: options.brand });
    } catch (err) {
      warn("saving scan", err);
    }
  }
  return result;
}

/** Writes a scan's table (brand, flavours, sizes, prices) through the same deduplicating store as the crawler. */
export async function saveScan(db, result, { sites = [], brand: typedName } = {}) {
  const brandName = result.brand || typedName;
  if (!brandName || !result.products?.length) return 0;
  const store = new Store(db);
  const site = sites.filter(Boolean)[0] || null;
  let saved = 0;
  for (const p of result.products) {
    if (!p.flavor) continue;
    const ingredients = (p.ingredients || []).join(", ") || null;
    const flavourName = extractFlavour(p.flavor, { brandNames: [brandName] })?.name || p.flavor;
    const family = flavourFamily(flavourName);
    const flavour = {
      name: flavourName,
      family,
      verified: family != null,
      baseType: detectBaseType(p.flavor, p.description, ingredients),
    };
    const sizes = p.sizes?.length ? p.sizes : [{ label: null, ml: null, price: p.price, currency: p.currency }];
    for (const s of sizes) {
      await ingest(store, {
        sourceName: "live-scan",
        url: p.sourcePageUrl || site || `scan:${brandName}`,
        brand: { name: brandName, website: site },
        flavour,
        product: {
          productName: p.flavor,
          size: s.label || (s.ml ? `${s.ml} ml` : null),
          sizeMl: s.ml ?? null,
          price: s.price ?? p.price ?? null,
          currency: s.currency || p.currency || null,
          ingredients,
        },
        raw: { flavor: p.flavor, description: p.description, size: s },
      });
      saved++;
    }
  }
  return saved;
}
