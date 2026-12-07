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
import { scanSite, ScanError } from "../scan.js";
import { compareWithMyBrand } from "../compare.js";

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

/**
 * A live scan, then its table saved into the permanent tables so the next search for the brand is instant.
 * When a brand site refuses the crawler (robots.txt, 401/403, login wall), the table is filled from what is
 * already stored instead (crawled products, Open Food Facts included) plus the last cached Zomato menu, and
 * `_meta.fallback` says so for the UI.
 */
export async function scanAndStore(urls, options = {}) {
  let result = null;
  let failure = null;
  try {
    result = await scanSite(urls, options);
  } catch (err) {
    failure = err;
  }
  const db = await dbOrNull();
  if (db && result) {
    try {
      await saveScan(db, result, { sites: Array.isArray(urls) ? urls : [urls], brand: options.brand });
    } catch (err) {
      warn("saving scan", err);
    }
  }
  const blocked = result?._meta?.blocked ?? failure?.blocked ?? [];
  if (!blocked.length) {
    if (failure) throw failure;
    return result;
  }
  const filled = db ? await withStoredFallback(db, result, { ...options, blocked }).catch((err) => (warn("fallback", err), null)) : null;
  if (filled) return filled;
  if (failure) {
    const sites = blocked.map((b) => new URL(b.url).hostname).join(", ");
    throw new ScanError(`${sites}: ${blocked[0].message}, and nothing is stored for this brand yet.`, failure.status || 502, blocked);
  }
  return result;
}

const flavourKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Adds stored rows and the cached Zomato menu to a scan whose site refused us. `result` may be null (nothing
 * read live at all). Returns null when there is nothing stored to show either.
 */
export async function withStoredFallback(db, result, { brand, zomatoUrls = [], blocked = [] } = {}) {
  const name = result?.brand || brand;
  const stored = name ? await lookupBrand(db, name) : { found: false };
  const zomatoHit = zomatoUrls?.length ? await cacheGet(db, "zomato", listKey(zomatoUrls), Infinity) : null;
  const menu = (zomatoHit?.payload?.outlets || []).flatMap((o) => (o.menu || []).map((m) => ({ ...m, url: o.url })));

  const products = [...(result?.products || [])];
  const seen = new Set(products.map((p) => flavourKey(p.flavor)));
  let storedRows = 0;
  for (const p of stored.found ? stored.products : []) {
    if (seen.has(flavourKey(p.flavor))) continue;
    seen.add(flavourKey(p.flavor));
    products.push(p);
    storedRows++;
  }
  let menuRows = 0;
  for (const m of menu) {
    if (!m.name || seen.has(flavourKey(m.name))) continue;
    seen.add(flavourKey(m.name));
    products.push({ flavor: m.name, description: m.description || null, ingredients: [], sizes: [], price: null, currency: null, sourcePageUrl: m.url });
    menuRows++;
  }
  if (!products.length) return null;

  const sources = stored.found ? stored._meta.sources : [];
  const base = result || { brand: stored.brand || name, notes: null, products: [] };
  const filled = { ...base, brand: base.brand || stored.brand || name, products };
  return {
    ...filled,
    comparison: compareWithMyBrand(filled),
    _meta: {
      ...(result?._meta || { sitesScanned: [], pagesScanned: [], pageFetchErrors: [] }),
      pagesScanned: [...(result?._meta?.pagesScanned || []), ...sources],
      blocked,
      fallback: {
        blocked,
        storedRows,
        storedLastUpdated: stored.found ? stored._meta.lastUpdated : null,
        openFoodFacts: Boolean(result?._meta?.usedProductLabels) || sources.some((u) => u.includes("openfoodfacts.org")),
        zomatoMenuRows: menuRows,
        zomatoFetchedAt: zomatoHit?.fetchedAt ?? null,
      },
    },
  };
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
