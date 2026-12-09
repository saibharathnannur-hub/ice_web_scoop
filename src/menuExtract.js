// Menu extraction without an LLM, tried before Gemini (scripts/menus-gemini.js). Reads, in order of trust:
//   1. the Shopify catalogue (/products.json), ice cream products only;
//   2. schema.org Product / ProductGroup / Menu items in JSON-LD;
//   3. menu tables and price lines in the page ("Rajbhog ....... ₹ 120", <tr><td>Mango</td><td>Rs 90</td></tr>),
//      kept only when the name is a known flavour (a flavour family matches), so nav links and prices of toppings
//      don't get in;
//   4. product-detail page headings (/flavours/rajbhog), same known-flavour rule.
// Returns the same shape as extractFlavorsWithGemini, so saveScan stores it the same way.
import * as cheerio from "cheerio";
import { jsonLdProducts, shopifyProducts, headingProduct } from "./crawler/adapters/brandsites.js";
import { parseQuantity, flavourFamily, extractFlavour } from "./db/normalize.js";

/** Local currency by home country, for prices printed without one (Shopify feeds, bare numbers after "Rs"). */
export const COUNTRY_CURRENCY = {
  India: "INR", Japan: "JPY", "South Korea": "KRW", China: "CNY", Singapore: "SGD", Thailand: "THB", Indonesia: "IDR",
  Malaysia: "MYR", Philippines: "PHP", Vietnam: "VND", "United Arab Emirates": "AED", "Saudi Arabia": "SAR",
  "Hong Kong": "HKD", Taiwan: "TWD", "Sri Lanka": "LKR", Pakistan: "PKR",
};

// A price as menus print it: symbol or code, then a number ("₹ 120", "Rs.90/-", "S$6.50", "RM 12", "AED 25").
const PRICE_RE = /(₹|rs\.?|inr|s\$|us\$|\$|rm|฿|thb|¥|円|₩|₱|php|aed|sar|hk\$|nt\$|rp\.?|lkr|pkr|vnd|đ)\s*(\d{1,3}(?:[,.]\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:\/-)?/i;
const SYMBOL_CURRENCY = {
  "₹": "INR", rs: "INR", "rs.": "INR", inr: "INR", "s$": "SGD", "us$": "USD", rm: "MYR", "฿": "THB", thb: "THB",
  "¥": "JPY", 円: "JPY", "₩": "KRW", "₱": "PHP", php: "PHP", aed: "AED", sar: "SAR", "hk$": "HKD", "nt$": "TWD",
  rp: "IDR", "rp.": "IDR", lkr: "LKR", pkr: "PKR", vnd: "VND", đ: "VND",
};
const NOT_A_FLAVOUR = /\b(add[- ]?on|topping|cone only|delivery|gift card|voucher|t-?shirt|merch|cutlery|spoon|box charge|packing|drink|beverage|lassi|buttermilk|ghee|paneer|curd|cheese|yog(?:h)?urt|milk powder|flavou?red milk)\b/i;
// "This is ice cream", in the languages of the brands read: needed for JSON-LD products that aren't a known flavour,
// and for price lines on pages that aren't about ice cream (a dairy's full price list sells milk and sweets too).
export const ICE_RE = /ice[- ]?creams?|gelato|sorbet|kulfi|frozen (?:dessert|yog|treat)|popsicle|ice[- ]?(?:pop|lolly|candy|bar)|sundae|softy|soft[- ]serve|\bkem\b|aiskrim|es krim|sorbetes|アイス|ジェラート|ソフトクリーム|아이스|젤라또|빙수|冰淇淋|雪糕|冰激凌|冰棒|ไอศกรีม|ไอติม|آيس كريم|بوظة|مثلجات/i;

function priceFrom(text, currencyHint) {
  const m = PRICE_RE.exec(text);
  if (!m) return null;
  const sym = m[1].toLowerCase();
  const currency = sym === "$" ? (currencyHint && /USD|SGD|HKD|TWD/.test(currencyHint) ? currencyHint : "USD") : SYMBOL_CURRENCY[sym] || currencyHint || null;
  // "1,200" and "1.200" (thousands) vs "6.50" (decimals).
  const raw = m[2];
  const value = /[,.]\d{3}$/.test(raw) && !/\.\d{1,2}$/.test(raw) ? Number(raw.replace(/[,.]/g, "")) : Number(raw.replace(/,/g, ""));
  return value > 0 ? { price: value, currency, match: m[0] } : null;
}

function sizeFrom(text) {
  const q = parseQuantity(text);
  return q?.unit === "ml" ? q.quantity : null;
}

/** "Rajbhog Kulfi 500 ml ₹ 120" -> "Rajbhog Kulfi": price, pack size and filler words stripped. */
export function cleanMenuName(text) {
  return String(text)
    .replace(PRICE_RE, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ml|l|ltr|litre|liter|g|gm|kg|oz)\b/gi, " ")
    .replace(/\b(?:mrp|price|only|each|per|scoop|cup|tub|pack|qty)\b\.?/gi, " ")
    .replace(/[|•·:–—\-_*]+/g, " ")
    .replace(/\.{2,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const isKnownFlavour = (name) => name.length >= 3 && name.length <= 60 && !NOT_A_FLAVOUR.test(name) && flavourFamily(name) != null;

/** Menu tables and short price lines whose name is a known flavour. */
export function menuLines(html, pageUrl, { currencyHint = null } = {}) {
  const $ = cheerio.load(html);
  let path = new URL(pageUrl).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the raw path
  }
  const pageIsIce = ICE_RE.test(`${path} ${$("title").text()} ${$("h1").first().text()}`);
  $("script, style, noscript, svg, nav, header, footer").remove();
  const out = [];
  const consider = (text) => {
    const t = text.replace(/\s+/g, " ").trim();
    if (t.length < 4 || t.length > 120) return;
    const p = priceFrom(t, currencyHint);
    if (!p) return;
    if (!pageIsIce && !ICE_RE.test(t)) return;
    const name = cleanMenuName(t);
    if (!isKnownFlavour(name)) return;
    out.push({ flavor: name, sizes: [{ label: sizeFrom(t) ? `${sizeFrom(t)} ml` : null, ml: sizeFrom(t), price: p.price, currency: p.currency }], sourcePageUrl: pageUrl });
  };
  $("tr").each((_, tr) => consider($(tr).find("td, th").map((__, c) => $(c).text()).get().join(" ")));
  // Leaf-ish blocks: list items, cards and paragraphs without nested blocks of their own.
  $("li, p, div, span").each((_, el) => {
    const $el = $(el);
    if ($el.find("li, p, div, tr").length > 2) return;
    consider($el.text());
  });
  return out;
}

/** Folds rows of one flavour into one product with all its sizes (first description / ingredients kept). */
export function mergeProducts(rows) {
  const by = new Map();
  for (const r of rows) {
    const key = r.flavor.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key) continue;
    const p = by.get(key) || { flavor: r.flavor, description: null, ingredients: [], sizes: [], price: null, currency: null, sourcePageUrl: r.sourcePageUrl || null };
    p.description ??= r.description || null;
    if (!p.ingredients.length && r.ingredients?.length) p.ingredients = r.ingredients;
    for (const s of r.sizes || []) {
      if (!p.sizes.some((x) => x.ml === s.ml && x.price === s.price && x.label === s.label)) p.sizes.push(s);
    }
    by.set(key, p);
  }
  // A product whose only "size" is an empty one keeps no sizes.
  return [...by.values()].map((p) => ({ ...p, sizes: p.sizes.filter((s) => s.ml != null || s.price != null || s.label) }));
}

/**
 * pages: [{ url, html?, shop? }] from crawlSiteForFlavors. Returns { products, methods } where methods counts the
 * rows each reader found (shopify, jsonld, menu, heading).
 */
export function extractMenuWithoutLLM(pages, { brand = null, currencyHint = null } = {}) {
  const rows = [];
  const methods = { shopify: 0, jsonld: 0, menu: 0, heading: 0 };
  const flavourName = (name) => extractFlavour(name, { brandNames: brand ? [brand] : [] })?.name || name;
  for (const page of pages) {
    if (page.shop) {
      for (const r of shopifyProducts(page.shop, new URL(page.url).origin)) {
        const ml = sizeFrom(r.size || r.productName);
        rows.push({
          flavor: flavourName(r.productName), description: r.description?.trim() || null,
          sizes: [{ label: r.size, ml, price: r.price, currency: currencyHint }], sourcePageUrl: r.url,
        });
        methods.shopify++;
      }
    }
    if (!page.html) continue;
    for (const node of jsonLdProducts(page.html)) {
      const name = String(node.name || "").trim();
      if (!name || NOT_A_FLAVOUR.test(name)) continue;
      // Shops list everything they sell: keep ice cream (named so, or by category) and known flavours only.
      const category = [node.category, node["@type"]].flat().filter(Boolean).join(" ");
      if (!ICE_RE.test(`${name} ${category}`) && !isKnownFlavour(cleanMenuName(name))) continue;
      const offers = [node.offers].flat().filter(Boolean).flatMap((o) => (o.offers ? [o.offers].flat() : [o]));
      const sizes = offers.length
        ? offers.map((o) => {
            const label = o.name || node.size || null;
            const price = Number(String(o.price ?? o.lowPrice ?? "").replace(/[^0-9.]/g, "")) || null;
            return { label, ml: sizeFrom(`${label || ""} ${name}`), price, currency: o.priceCurrency || currencyHint };
          })
        : [{ label: node.size || null, ml: sizeFrom(`${node.size || ""} ${name}`), price: null, currency: null }];
      rows.push({ flavor: flavourName(name), description: String(node.description || "").replace(/\s+/g, " ").slice(0, 400) || null, sizes, sourcePageUrl: node.url ? new URL(node.url, page.url).toString() : page.url });
      methods.jsonld++;
    }
    for (const r of menuLines(page.html, page.url, { currencyHint })) {
      rows.push({ ...r, flavor: flavourName(r.flavor) });
      methods.menu++;
    }
    const h = headingProduct(page.html, page.url);
    const iceDetail = /\/(?:flavou?rs?|ice-?creams?|gelato|kulfi)/i.test(new URL(page.url).pathname) || ICE_RE.test(`${h?.productName || ""} ${h?.description || ""}`);
    if (h && iceDetail && isKnownFlavour(h.productName)) {
      rows.push({ flavor: flavourName(h.productName), description: h.description || null, sizes: [], sourcePageUrl: page.url });
      methods.heading++;
    }
  }
  return { brand, products: mergeProducts(rows), methods };
}
