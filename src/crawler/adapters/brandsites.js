// Brand websites found by the other sources (mostly Wikidata's "official website"): their own product pages.
//
// Structured data only, no AI: the crawl must be repeatable and free. Per site, politely (robots.txt, Crawl-delay):
//   1. Shopify stores publish their catalogue at /products.json; used when robots.txt allows it.
//   2. Otherwise product/flavour pages from the sitemap (or, without one, from homepage links), read for
//      schema.org Product data in JSON-LD, which most shop platforms embed for search engines.
// Sites that publish neither are skipped (the site's live "scan" in the web app still covers them with Gemini).
import * as cheerio from "cheerio";
import { sql } from "drizzle-orm";
import { politeFetch, sitemapsFor, CrawlBlockedError } from "../http.js";
import { extractFlavour, detectBaseType, detectFormat, parseSizeMl } from "../../db/normalize.js";
import { rowsOf } from "../../db/client.js";

const MAX_PAGES_PER_SITE = 30;
const SITE_FETCH = { retries: 1, timeoutMs: 15000 }; // small sites go down; don't wait minutes on one
const MAX_FAILED_PAGES = 3; // this many unreachable pages in a row and the site is given up for this run
const MAX_SITEMAPS = 4;
const MAX_VARIANTS = 6;
const PRODUCT_HINT = /flavou?r|product|ice-?cream|tub|cone|cup|pint|kulfi|gelato|sorbet|range|collection|menu|shop/i;
const LOW_VALUE = /blog|news|press|media|stories|article|recipe|career|job|event|video|gallery|author|\/tag\/|faq|contact|privacy|terms|policy|login|account|cart|checkout|store-locator|locations?\b|franchise/i;
const NOT_A_BRAND_SITE = /(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|wikipedia|tiktok|pinterest)\.[a-z.]+$/i;
// Shop catalogues mix ice cream with candy, gifts and merch: a Shopify product must say it's a frozen dessert.
const ICE_WORDS = /ice[- ]?cream|gelato|sorbet|sorbetto|kulfi|frozen (?:custard|yog|dessert|treat)|froyo|\bpints?\b|\bquarts?\b|scoop|sundae|popsicle|ice[- ]?pops?|mochi|soft[- ]serve|non[- ]dairy frozen/i;
const MERCH = /sticker|gift ?card|e-?gift|t-?shirt|\btee\b|hoodie|sweatshirt|tote|\bmug\b|\bhat\b|beanie|candle|cookbook|scooper|socks|enamel pin|keychain|shipping|insulated|cooler bag|subscription box|collection|bundle|sampler|variety pack|gift box|gift set|\d+[- ]?(?:count|pack)\b|\btours?\b|dinner|class(?:es)?\b|voucher|advent|calendar|\bpies?\b|tartare|tuna/i;

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const num = (v) => {
  const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Every schema.org Product in a page's JSON-LD blocks (top level, @graph, ItemList), flattened. */
export function jsonLdProducts(html) {
  const $ = cheerio.load(html);
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const types = asArray(node["@type"]).map(String);
    if (types.includes("Product") || types.includes("ProductGroup")) found.push(node);
    for (const key of ["@graph", "itemListElement", "item", "hasVariant", "mainEntity"]) visit(node[key]);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      visit(JSON.parse($(el).contents().text().trim()));
    } catch {
      // malformed JSON-LD is common; skip the block
    }
  });
  return found;
}

function productFromJsonLd(node, pageUrl) {
  const offer = asArray(node.offers).flatMap((o) => (o?.offers ? asArray(o.offers) : [o]))[0] || {};
  const image = asArray(node.image)[0];
  return {
    productName: String(node.name || "").trim(),
    barcode: String(node.gtin13 || node.gtin12 || node.gtin || node.gtin8 || "").replace(/\D/g, "") || null,
    price: num(offer.price ?? offer.lowPrice),
    currency: offer.priceCurrency || null,
    imageUrl: typeof image === "string" ? image : image?.url || null,
    description: String(node.description || "").replace(/\s+/g, " ").slice(0, 600),
    size: node.size || node.weight?.value ? String(node.size || `${node.weight.value} ${node.weight.unitText || ""}`).trim() : null,
    url: node.url ? new URL(node.url, pageUrl).toString() : pageUrl,
  };
}

// A product/flavour detail page: /products/salted-caramel, /flavours/rajbhog, /ice-cream/mango-tango.
const DETAIL_PAGE = /\/(?:products?|flavou?rs?|ice-?creams?|our-flavou?rs?|range)\/[^/]+\/?$/i;

/**
 * For product-detail pages without JSON-LD: the page heading is the product name. No price or barcode, but it
 * still names a flavour the brand sells, which is the point of this crawl.
 */
export function headingProduct(html, pageUrl) {
  if (!DETAIL_PAGE.test(new URL(pageUrl).pathname)) return null;
  const $ = cheerio.load(html);
  const og = (p) => $(`meta[property="og:${p}"]`).attr("content");
  const name = ($("h1").first().text() || og("title") || "").replace(/\s+/g, " ").split(/\s[|–—-]\s/)[0].trim();
  if (name.length < 3 || name.length > 80) return null;
  return {
    productName: name,
    barcode: null,
    price: null,
    currency: null,
    imageUrl: og("image") || null,
    description: (og("description") || $('meta[name="description"]').attr("content") || "").slice(0, 600),
    size: null,
    url: pageUrl,
  };
}

/** Shopify's /products.json -> ice cream products only (one per size variant). */
export function shopifyProducts(data, origin) {
  const out = [];
  for (const p of data?.products || []) {
    const description = cheerio.load(p.body_html || "").text().replace(/\s+/g, " ").slice(0, 600);
    const labels = [p.product_type, ...(Array.isArray(p.tags) ? p.tags : String(p.tags || "").split(","))].join(" ");
    // Title, type and tags only: a gelato shop's descriptions mention gelato even on its pies and tours.
    if (!ICE_WORDS.test(`${p.title} ${labels}`) || MERCH.test(`${p.title} ${p.product_type}`)) continue;
    for (const v of (p.variants || []).slice(0, MAX_VARIANTS)) {
      const size = v.title && v.title !== "Default Title" ? v.title : null;
      out.push({
        productName: String(p.title || "").trim(),
        barcode: String(v.barcode || "").replace(/\D/g, "") || null,
        price: num(v.price),
        currency: null, // the store's currency isn't in products.json
        imageUrl: p.images?.[0]?.src || null,
        description: `${labels} ${description}`,
        size,
        // Each variant has its own URL, so --stale-days tracks variants separately.
        url: `${origin}/products/${p.handle}${(p.variants || []).length > 1 ? `?variant=${v.id}` : ""}`,
      });
    }
  }
  return out;
}

/** <loc> URLs from a sitemap or sitemap index. */
export function sitemapUrls(xml) {
  const $ = cheerio.load(xml, { xmlMode: true });
  return {
    sitemaps: $("sitemapindex > sitemap > loc").map((_, e) => $(e).text().trim()).get(),
    pages: $("urlset > url > loc").map((_, e) => $(e).text().trim()).get(),
  };
}

function looksLikeProductPage(url, origin) {
  try {
    const u = new URL(url);
    return u.origin === origin && PRODUCT_HINT.test(u.pathname) && !LOW_VALUE.test(u.pathname);
  } catch {
    return false;
  }
}

async function candidatePages(origin, log) {
  const urls = new Set();
  const sitemaps = (await sitemapsFor(origin).catch(() => [])).filter((s) => s.startsWith("http"));
  if (!sitemaps.length) sitemaps.push(`${origin}/sitemap.xml`);
  const queue = [...sitemaps];
  let read = 0;
  while (queue.length && read < MAX_SITEMAPS && urls.size < MAX_PAGES_PER_SITE * 3) {
    const sm = queue.shift();
    read++;
    try {
      const { sitemaps: children, pages } = sitemapUrls(await politeFetch(sm, { ...SITE_FETCH, accept: "application/xml,text/xml,*/*" }));
      // Shop platforms split sitemaps by type: product sitemaps first.
      queue.unshift(...children.filter((c) => /product/i.test(c)));
      queue.push(...children.filter((c) => !/product/i.test(c)));
      pages.filter((p) => looksLikeProductPage(p, origin)).forEach((p) => urls.add(p));
    } catch (err) {
      if (err instanceof CrawlBlockedError) log(`${sm}: ${err.message}`);
    }
  }
  if (!urls.size) {
    try {
      const $ = cheerio.load(await politeFetch(origin + "/", SITE_FETCH));
      $("a[href]").each((_, a) => {
        const href = new URL($(a).attr("href"), origin + "/").toString().split("#")[0];
        if (looksLikeProductPage(href, origin)) urls.add(href);
      });
    } catch {
      // homepage unreachable: nothing to read
    }
  }
  return [...urls].slice(0, MAX_PAGES_PER_SITE);
}

function recordFor(brand, p) {
  if (!p.productName || MERCH.test(p.productName)) return null;
  const text = `${p.productName} ${p.description || ""}`;
  const flavour = extractFlavour(p.productName, { brandNames: [brand.name] });
  return {
    sourceName: "brandsites",
    url: p.url,
    brandId: brand.id,
    product: {
      productName: p.productName,
      barcode: p.barcode,
      size: p.size,
      sizeMl: parseSizeMl(p.size || p.productName),
      format: detectFormat(p.productName, p.size),
      price: p.price,
      currency: p.currency,
      imageUrl: p.imageUrl,
    },
    flavour: flavour ? { ...flavour, baseType: detectBaseType(text) } : null,
    raw: { ...p, description: p.description?.slice(0, 300) },
  };
}

/** India and the Asian markets of the 2026-12 push (brands.country, the brand's home country). */
export const ASIA_COUNTRIES = ["India", "Japan", "South Korea", "China", "Singapore", "Thailand", "Indonesia", "Malaysia", "Philippines",
  "Vietnam", "United Arab Emirates", "Saudi Arabia", "Pakistan", "Sri Lanka", "Bangladesh", "Taiwan", "Hong Kong"];

/**
 * The brand-site crawl, over every brand with a website or (countries) only brands from those countries. Each
 * variant keeps its own checkpoint; all of them cite "brandsites" (proprietary: shown on the site, never exported).
 */
export function makeBrandsites({ name = "brandsites", description, countries = null, manual = false } = {}) {
  return {
  name,
  manual,
  description: description ?? "Brand websites named by the other sources: Shopify catalogues and schema.org product data",
  async run(ctx) {
    const after = ctx.checkpoint?.lastBrandId ?? 0;
    const only = countries ? sql` AND country IN ${countries}` : sql``;
    const brands = rowsOf(
      await ctx.db.execute(sql`SELECT id, name, website FROM brands WHERE website IS NOT NULL AND id > ${after}${only} ORDER BY id`)
    );
    ctx.log(`${brands.length} brands with a website to visit${after ? ` (resuming after brand #${after})` : ""}.`);

    for (const brand of brands) {
      let origin;
      try {
        origin = new URL(brand.website).origin;
      } catch {
        continue;
      }
      if (NOT_A_BRAND_SITE.test(new URL(origin).hostname)) continue;
      if ((await ctx.store.freshUrls("brandsites", [origin], ctx.staleDays)).size) continue; // visited recently

      let products = [];
      try {
        const shop = await politeFetch(`${origin}/products.json?limit=250`, { ...SITE_FETCH, as: "json" }).catch(() => null);
        if (Array.isArray(shop?.products)) products = shopifyProducts(shop, origin);
        if (!products.length) {
          let failures = 0;
          for (const page of await candidatePages(origin, ctx.log)) {
            try {
              const html = await politeFetch(page, SITE_FETCH);
              failures = 0;
              const found = jsonLdProducts(html).map((n) => productFromJsonLd(n, page));
              const fallback = found.length ? null : headingProduct(html, page);
              products.push(...found, ...(fallback ? [fallback] : []));
            } catch (err) {
              if (err instanceof CrawlBlockedError) ctx.log(err.message);
              else if (++failures >= MAX_FAILED_PAGES) {
                ctx.log(`${origin}: ${failures} pages in a row unreachable, moving on`);
                break;
              }
            }
          }
        }
      } catch (err) {
        ctx.log(`${origin}: ${err.message}`);
      }
      ctx.log(`${brand.name} (${origin}): ${products.length} products`);

      for (const p of products) {
        if (!(await ctx.emit(recordFor(brand, p)))) {
          // Stop inside this site: it'll be revisited from the top next run (its products dedupe by name/size).
          await ctx.saveCheckpoint({ lastBrandId: brand.id - 1 });
          return true;
        }
      }
      // Mark the site itself as visited, so --stale-days skips it even when it had nothing to read.
      await ctx.store.source("brand", brand.id, { url: origin, sourceName: "brandsites", raw: { products: products.length } });
      await ctx.saveCheckpoint({ lastBrandId: brand.id });
    }
    await ctx.saveCheckpoint({ lastBrandId: 0 });
    return false;
  },
  };
}

export default makeBrandsites();

export const brandsitesAsia = makeBrandsites({
  name: "brandsites-asia",
  description: "Brand websites of Indian and Asian brands only (same reading as brandsites)",
  countries: ASIA_COUNTRIES,
  manual: true,
});
