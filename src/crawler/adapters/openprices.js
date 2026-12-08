// Open Prices (prices.openfoodfacts.org, ODbL): shelf prices people record from receipts and price tags, by barcode,
// with the shop's country and the date. Its robots.txt allows the API.
//
// Two passes, both paging the public API politely (one request a second):
//   1. categories: every price whose product Open Food Facts files under frozen desserts (~7,000 prices, ~75 pages).
//   2. barcodes:   the list of every product that has a price (~150,000, ~1,500 pages), matched against the
//                  barcodes we store; prices for the matches the first pass didn't cover are fetched one barcode at
//                  a time. So every barcode in the database gets its prices, without a request per stored barcode.
// Only prices for products already in the database are kept. Each price is upserted by its Open Prices id.
import { sql } from "drizzle-orm";
import { politeFetch } from "../http.js";
import { rowsOf } from "../../db/client.js";
import { barcodeVariants, normalizeCountry } from "../../db/normalize.js";

export const API = "https://prices.openfoodfacts.org/api/v1";
const PAGE_SIZE = 100;
const CATEGORIES = ["en:frozen-desserts", "en:ice-creams-and-sorbets", "en:ice-creams", "en:sorbets", "en:frozen-yogurts"];

/** One Open Prices price -> the prices-table shape, or null for a category-only or unusable price. */
export function priceFrom(p) {
  if (!p || p.type === "CATEGORY" || !p.product_code || !(Number(p.price) > 0) || !p.currency) return null;
  const per = String(p.price_per || "UNIT").toUpperCase();
  const unit = String(p.product?.product_quantity_unit || "").toLowerCase();
  const qty = Number(p.product?.product_quantity);
  const quantity = per === "UNIT" && qty > 0 && (unit === "g" || unit === "ml") ? qty : null;
  const online = p.location?.type === "ONLINE";
  const country = online ? null : p.location?.osm_address_country ? normalizeCountry(p.location.osm_address_country) || p.location.osm_address_country : null;
  return {
    code: String(p.product_code),
    price: Number(p.price),
    currency: String(p.currency).toUpperCase(),
    quantity,
    unit: quantity ? unit : per === "KILOGRAM" ? "g" : per === "LITER" ? "ml" : null,
    // Priced by weight / volume: the price already is per kg / L.
    pricePerKgL: per === "KILOGRAM" || per === "LITER" ? Number(p.price) : undefined,
    date: p.date ? String(p.date).slice(0, 10) : null,
    country,
    sourceUrl: `https://prices.openfoodfacts.org/prices/${p.id}`,
    externalId: String(p.id),
  };
}

async function page(path, params) {
  const qs = new URLSearchParams({ ...params, size: String(PAGE_SIZE) });
  return politeFetch(`${API}/${path}?${qs}`, { as: "json", accept: "application/json" });
}

/** Every barcode in the database, keyed by each spelling it may have elsewhere -> product id. */
async function storedBarcodes(db) {
  const rows = rowsOf(await db.execute(sql`SELECT id, barcode FROM products WHERE barcode IS NOT NULL`));
  const map = new Map();
  for (const r of rows) for (const v of barcodeVariants(r.barcode)) if (!map.has(v)) map.set(v, r.id);
  return map;
}

const productFor = (barcodes, code) => barcodeVariants(code).map((v) => barcodes.get(v)).find(Boolean) ?? null;

export default {
  name: "openprices",
  description: "Open Prices (ODbL): shelf prices with shop country and date for every barcode in the database",
  async run(ctx) {
    const barcodes = await storedBarcodes(ctx.db);
    ctx.log(`${barcodes.size.toLocaleString()} barcode spellings to match.`);
    let cursor = ctx.checkpoint || { phase: "categories", category: 0, page: 1 };
    if (cursor.phase === "done") cursor = { phase: "categories", category: 0, page: 1 }; // a new round: prices keep coming
    const byCode = new Map(); // code -> prices, gathered before emitting so one product's prices go in together

    const flush = async () => {
      for (const [code, prices] of byCode) {
        const productId = productFor(barcodes, code);
        if (!productId) continue;
        const keepGoing = await ctx.emit({
          sourceName: "openprices",
          url: `https://prices.openfoodfacts.org/products/${code}`,
          productId,
          prices,
        });
        if (!keepGoing) return false;
      }
      byCode.clear();
      return true;
    };

    // 1. Frozen dessert categories.
    if (cursor.phase === "categories") {
      for (let c = cursor.category; c < CATEGORIES.length; c++) {
        for (let pg = c === cursor.category ? cursor.page : 1; ; pg++) {
          const res = await page("prices", { product__categories_tags__contains: CATEGORIES[c], order_by: "id", page: String(pg) });
          for (const raw of res.items || []) {
            const pr = priceFrom(raw);
            if (pr) byCode.set(pr.code, [...(byCode.get(pr.code) || []), pr]);
          }
          ctx.progress(`${CATEGORIES[c]} page ${pg}/${res.pages}`);
          if (!(await flush())) {
            await ctx.saveCheckpoint({ phase: "categories", category: c, page: pg + 1 });
            return true;
          }
          await ctx.saveCheckpoint({ phase: "categories", category: c, page: pg + 1 });
          if (pg >= (res.pages || 0)) break;
        }
      }
      cursor = { phase: "list", page: 1, matched: [] };
      await ctx.saveCheckpoint(cursor);
    }

    // 2a. Which of our barcodes have prices at all.
    if (cursor.phase === "list") {
      const matched = new Set(cursor.matched || []);
      for (let pg = cursor.page; ; pg++) {
        const res = await page("products", { price_count__gte: "1", order_by: "id", page: String(pg) });
        for (const p of res.items || []) if (p.code && productFor(barcodes, p.code)) matched.add(String(p.code));
        if (pg % 20 === 0) await ctx.saveCheckpoint({ phase: "list", page: pg + 1, matched: [...matched] });
        ctx.progress(`product list page ${pg}/${res.pages}, ${matched.size} of ours have prices`);
        if (pg >= (res.pages || 0)) break;
      }
      cursor = { phase: "codes", index: 0, codes: [...matched].sort() };
      await ctx.saveCheckpoint(cursor);
      ctx.log(`${cursor.codes.length.toLocaleString()} stored barcodes have Open Prices prices.`);
    }

    // 2b. Their prices, one barcode at a time (the categories pass already brought most frozen desserts'; a re-fetch
    // inside --stale-days is skipped by the runner).
    if (cursor.phase === "codes") {
      for (let i = cursor.index; i < cursor.codes.length; i++) {
        const code = cursor.codes[i];
        const res = await page("prices", { product_code: code, order_by: "id", page: "1" });
        const prices = (res.items || []).map(priceFrom).filter(Boolean);
        if (prices.length) byCode.set(code, prices);
        if (!(await flush())) {
          await ctx.saveCheckpoint({ ...cursor, index: i + 1 });
          return true;
        }
        if (i % 25 === 0) await ctx.saveCheckpoint({ ...cursor, index: i + 1 });
      }
    }
    await ctx.saveCheckpoint({ phase: "done", finishedAt: new Date().toISOString() });
    return false;
  },
};
