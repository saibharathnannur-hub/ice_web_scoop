// The site's live lookups, database first. Each one reads its stored result when it is fresh enough and only
// goes to the network (Tavily, Apify, Gemini, news feeds) when it is missing or stale; a fresh result is then
// stored. With no database (no DATABASE_URL on Vercel) these behave exactly like the plain live functions.
// A database error never fails a request: it is logged and the live path runs.
import { sql } from "drizzle-orm";
import { getDb } from "./client.js";
import { groundRow, preparePages } from "../grounding.js";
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
import { searchFlavourStored, searchFlavourOnline, onlineCacheKey } from "./flavourSearch.js";
import { findFlavourBrandPages } from "../flavourWeb.js";
import { recordFromProduct } from "../crawler/adapters/openfoodfacts.js";
import { politeFetch } from "../crawler/http.js";
import { QueryError } from "./queries.js";

const DAY = 24 * 60 * 60 * 1000;
export const MAX_AGE = {
  brandlinks: 30 * DAY, // a brand's website and outlets rarely change; each miss costs Tavily credits
  zomato: 7 * DAY, // ratings drift slowly; each miss is a paid Apify run
  sales: 30 * DAY, // annual figures
  news: 60 * 60 * 1000, // news goes stale fast
  scan: 7 * DAY, // a brand site's flavour list: "Refresh live" forces a new scan
  flavour: 7 * DAY, // an online flavour search: what it found is in the tables; the cache only says "already asked"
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
  let pagesRead = null;
  // The same sites scanned within a week come from the cache (no fetches); "Refresh live" passes fresh.
  const scanKey = JSON.stringify([listKey(urls), normalizeEntityName(options.brand || "") || null, listKey(options.zomatoUrls || [])]);
  try {
    // The page texts travel to saveScan for the grounding check, but are neither cached nor sent to the browser.
    result = await cached(
      "scan",
      scanKey,
      async () => {
        const { _pages, ...rest } = await scanSite(urls, options);
        pagesRead = _pages || [];
        return rest;
      },
      { fresh: Boolean(options.fresh) }
    );
  } catch (err) {
    failure = err;
  }
  const db = await dbOrNull();
  if (db && result && !result._cache?.hit) {
    try {
      await saveScan(db, result, { sites: Array.isArray(urls) ? urls : [urls], brand: options.brand, pages: pagesRead });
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

/**
 * Search by flavour, database first. Goes online (Open Prices' product list) only when asked (`online`) or when
 * nothing is stored, and then only if this query hasn't been searched online within MAX_AGE.flavour, unless
 * `fresh` forces it. What it finds is saved (source openfoodfacts, ODbL) and the answer re-read from the database.
 * `online` in the answer says when the query last went online and what that found.
 */
export async function flavourSearch(text, { country = null, online = false, fresh = false, fetchJson = null } = {}) {
  const db = await dbOrNull();
  if (!db) throw new QueryError("The database isn't set up on this deployment yet (no DATABASE_URL).", 503);
  let result = await searchFlavourStored(db, text, { country });
  const key = onlineCacheKey(result);
  let onlineInfo = null;
  if (online || fresh || result.total === 0) {
    try {
      const searched = await cached(
        "flavour",
        key,
        async () => {
          const store = new Store(db);
          const r = await searchFlavourOnline(result, {
            fetchJson: fetchJson || ((url) => politeFetch(url, { as: "json", accept: "application/json", retries: 1 })),
            save: (rec) => ingest(store, rec),
            recordFromProduct,
          });
          return { found: r.found, saved: r.saved, terms: r.terms };
        },
        { fresh }
      );
      onlineInfo = { ...pickOnline(searched), searchedAt: searched._cache?.fetchedAt ?? null, fromCache: Boolean(searched._cache?.hit) };
      if (!searched._cache?.hit && searched.saved) result = await searchFlavourStored(db, text, { country });
    } catch (err) {
      warn("online flavour search", err);
      onlineInfo = { error: "The online search didn't answer; showing what is stored." };
    }
  } else {
    const hit = await cacheGet(db, "flavour", key, Infinity).catch(() => null);
    if (hit) onlineInfo = { ...pickOnline(hit.payload), searchedAt: hit.fetchedAt, fromCache: true };
  }
  return { ...result, online: onlineInfo && { ...onlineInfo, source: "Open Prices product list (Open Food Facts data, ODbL)" } };
}

/**
 * Flavour web search, for a flavour the database has nothing (or little) on: Tavily finds brand pages that mention
 * it, Gemini picks up to three brand-owned ones (from the results only), and each is scanned with scanAndStore, so
 * its rows pass the same grounding check as a brand scan before they are shown. The answer is the stored flavour
 * search re-read afterwards, plus `web`: { searchedAt, fromCache, query, sites: [{ brand, url, rows, grounded, error }] }.
 * A query searched within MAX_AGE.flavourweb is answered from the tables without new searches unless `fresh`.
 */
export async function flavourWebSearch(text, { country = null, fresh = false, find = findFlavourBrandPages, scan = scanAndStore } = {}) {
  const db = await dbOrNull();
  if (!db) throw new QueryError("The database isn't set up on this deployment yet (no DATABASE_URL).", 503);
  const before = await searchFlavourStored(db, text, { country });
  const key = `${onlineCacheKey(before)}|${String(country || "").toLowerCase()}`;
  const searched = await cached(
    "flavourweb",
    key,
    async () => {
      const found = await find(String(text), { country });
      const sites = await Promise.all(
        found.picks.map(async ({ brand, url }) => {
          try {
            const r = await scan([url], { brand });
            // rows = product-size rows checked against the page (a cached scan was checked when it was first read)
            return { brand: r?.brand || brand, url, rows: r?._grounding?.checked ?? r?.products?.length ?? 0, grounded: r?._grounding?.grounded ?? null };
          } catch (err) {
            return { brand, url, rows: 0, grounded: null, error: String(err?.message || err).slice(0, 200) };
          }
        })
      );
      return { query: found.query, candidates: found.candidates, sites };
    },
    { fresh }
  );
  const result = searched._cache?.hit ? before : await searchFlavourStored(db, text, { country });
  return {
    ...result,
    web: {
      searchedAt: searched._cache?.fetchedAt ?? null,
      fromCache: Boolean(searched._cache?.hit),
      query: searched.query,
      candidates: searched.candidates ?? 0,
      sites: searched.sites || [],
      source: "brand websites found by web search, read live; only rows whose name, price and size are on the page are shown",
    },
  };
}

const pickOnline = (p) => ({ found: p?.found ?? 0, saved: p?.saved ?? 0, terms: p?.terms ?? [] });

/** Writes a scan's table (brand, flavours, sizes, prices) through the same deduplicating store as the crawler. */
/**
 * Stores a scan's products (source "live-scan", proprietary). Rows a model extracted (extraction "llm", the default)
 * are grounded first (src/grounding.js): name, price and size must appear together in one of `pages`, the pages the
 * model read. Grounded rows keep the matching snippet as evidence; the rest are stored as status "unverified" and
 * hidden from the site by default. `extraction: "structured"` (src/menuExtract.js, no model) skips the check.
 */
export async function saveScan(db, result, { sites = [], brand: typedName, pages = null, extraction = "llm" } = {}) {
  const brandName = result.brand || typedName;
  if (!brandName || !result.products?.length) return 0;
  const store = new Store(db);
  const site = sites.filter(Boolean)[0] || null;
  const prepared = preparePages(pages || []);
  const flavourIds = new Set();
  let saved = 0;
  let grounded = 0;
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
      const price = s.price ?? p.price ?? null;
      const check = extraction === "llm" ? groundRow({ name: p.flavor, price, sizeMl: s.ml, sizeLabel: s.label }, prepared) : null;
      if (check?.ok) grounded++;
      const out = await ingest(store, {
        sourceName: "live-scan",
        extraction,
        status: !check || check.ok ? "ok" : "unverified",
        evidence: check?.ok ? check.evidence : null,
        url: p.sourcePageUrl || site || `scan:${brandName}`,
        brand: { name: brandName, website: site },
        flavour,
        product: {
          productName: p.flavor,
          size: s.label || (s.ml ? `${s.ml} ml` : null),
          sizeMl: s.ml ?? null,
          price,
          currency: s.currency || p.currency || null,
          ingredients,
        },
        flavourExtraction: extraction === "llm" ? "llm" : "regex",
        raw: { flavor: p.flavor, description: p.description, size: s, grounding: check?.checks ?? null },
      });
      if (out.flavourId) flavourIds.add(out.flavourId);
      saved++;
    }
  }
  await refreshFlavourStatus(db, [...flavourIds]);
  result._grounding = { checked: extraction === "llm" ? saved : 0, grounded };
  return saved;
}

/** A flavour is hidden (unverified) only when every product that names it is unverified. */
export async function refreshFlavourStatus(db, ids) {
  if (!ids.length) return;
  await db.execute(sql`UPDATE flavours f SET status = CASE
      WHEN EXISTS (SELECT 1 FROM products p WHERE p.flavour_id = f.id AND p.status <> 'unverified') THEN 'ok'
      WHEN EXISTS (SELECT 1 FROM products p WHERE p.flavour_id = f.id) THEN 'unverified' ELSE f.status END
    WHERE f.id IN ${ids}`);
}
