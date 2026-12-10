// Golden-set verification of the compare panel: re-fetch the source of every number the panel shows for ten
// comparisons and check it, then recompute each shown cell (median / share / count, n, min, max) from the fresh
// source values with code independent of src/db/compareData.js.
//
//   node scripts/verify-compare.js            fetch (cached in .data/tmp/verify-cache), check, write the CSVs
//   node scripts/verify-compare.js --offline  use only cached pages (no network)
//
// Sources and how each is re-read (robots.txt is honoured by politeFetch for every URL):
//   openfoodfacts  the product's web page world.openfoodfacts.org/product/<code> (robots.txt disallows /api):
//                  top-level ingredient %s ("cream: 58.3% (estimate)" or "fresh cream: 29.2%" when declared),
//                  the "Nutrition facts" table, "Countries where sold".
//   usda           FoodData Central API (api.nal.usda.gov/fdc/v1/foods, DEMO_KEY) -> the importer's own readers.
//   openprices     prices.openfoodfacts.org/api/v1/prices/<id> -> the importer's priceFrom().
//   brandsites / live-scan   the brand page itself, checked with the grounding matcher (name, price, size).
//
// Output: review/compare_verification.csv (one row per shown cell, then one per source value behind it).
import "../src/env.js";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { compareItems, parseItems, parsePack, FIELDS, MIN_N } from "../src/db/compareData.js";
import { inrRates } from "../src/fx.js";
import { politeFetch, configureHttp } from "../src/crawler/http.js";
import { nutritionFromFood } from "../src/crawler/adapters/usda.js";
import { priceFrom, API as PRICES_API } from "../src/crawler/adapters/openprices.js";
import { parseIngredientText } from "../src/db/ingredients.js";
import { ingredientCategory, labelFacts } from "../src/db/ingredientCategories.js";
import { normalizeCountry } from "../src/db/normalize.js";
import { crawlSiteForFlavors } from "../src/fetchSite.js";
import { groundRow, preparePages } from "../src/grounding.js";

export const GOLDEN = "b:392,b:478,b:552,b:239,b:47,b:265,b:224,b:600,f:pistachio,f:kesar pista";
const offline = process.argv.includes("--offline");
const CACHE_DIR = path.resolve(".data/tmp/verify-cache");
const OUT = path.resolve(process.env.VERIFY_OUT || "review/compare_verification.csv");
fs.mkdirSync(CACHE_DIR, { recursive: true });
// Product pages, not searches: Open Food Facts allows 100 product reads a minute; this stays at ~50.
configureHttp({ hostIntervalMs: { "world.openfoodfacts.org": 1200, "prices.openfoodfacts.org": 1000, "api.nal.usda.gov": 2000 } });

const sandbox = { URLSearchParams };
sandbox.window = sandbox;
vm.runInNewContext(fs.readFileSync("public/compare-core.js", "utf8"), sandbox);
const C = sandbox.CompareCore;
const shownDigits = (field) => C.FIELD[field]?.digits ?? 1;

// ------------------------------------------------------------------------------------------- fetching
const cacheFile = (key) => path.join(CACHE_DIR, crypto.createHash("sha1").update(key).digest("hex") + ".json");
async function cached(key, fn) {
  const f = cacheFile(key);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8"));
  if (offline) return { error: "not cached (offline run)" };
  let out;
  try {
    out = { at: new Date().toISOString(), data: await fn() };
  } catch (e) {
    out = { at: new Date().toISOString(), error: String(e.message || e).slice(0, 200) };
  }
  fs.writeFileSync(f, JSON.stringify(out));
  return out;
}

const textOf = (html) => String(html).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const numOf = (s) => {
  const m = /-?\d[\d,]*(?:\.\d+)?/.exec(String(s));
  return m ? Number(m[0].replace(/,/g, "")) : null;
};

/** An Open Food Facts product page -> { found, name, ingredients: [{name, percent, kind}], per, nutrition, countries }. */
export function parseOffPage(html) {
  if (/product not found|produit introuvable/i.test(html.slice(0, 20000)) && !/panel_ingredients|panel_nutrition/.test(html)) return { found: false };
  const title = /<title>([^<]*)/.exec(html)?.[1]?.trim() || "";
  // Ingredients: panel_ingredient_N headings, in label order; leading dashes mark a sub-ingredient ("— ", "—— ").
  // "cream: 58.3% (estimate)", "fresh cream: 29.2%" (declared), "salt: < 2% (estimate)" (a bound only).
  const all = [];
  const ingRe = /id="panel_ingredient_\d+"[\s\S]*?<h4[^>]*>([\s\S]*?)<\/h4>/g;
  for (let m; (m = ingRe.exec(html)); ) {
    let t = textOf(m[1]);
    const dashes = /^([—–-]+)\s/.exec(t);
    const depth = dashes ? dashes[1].length : 0;
    if (dashes) t = t.slice(dashes[0].length);
    const pm = /^(.*?):\s*(<\s*)?([\d.]+)\s*%\s*(\(estimate\))?\s*$/.exec(t);
    if (pm) all.push({ name: pm[1].trim(), depth, percent: pm[2] ? null : Number(pm[3]), below: pm[2] ? Number(pm[3]) : null, kind: pm[4] ? "estimated" : "declared" });
    else all.push({ name: t.replace(/:\s*$/, "").trim(), depth, percent: null, below: null, kind: null });
  }
  all.forEach((x, i) => (x.hasChildren = (all[i + 1]?.depth ?? 0) > x.depth));
  const ingredients = all.filter((x) => x.depth === 0);
  // The first nutrition facts table: header says the basis, rows label -> first value column.
  let per = null;
  const nutrition = {};
  const start = html.indexOf('id="panel_nutrition_facts_table_content"');
  if (start >= 0) {
    const table = html.slice(start, html.indexOf("</table>", start));
    const head = textOf(/<thead>([\s\S]*?)<\/thead>/.exec(table)?.[1] || "");
    per = /estimate/i.test(head) ? "estimate" : /100 g \/ 100 ml/.test(head) ? "100g|100ml" : /100 ml/.test(head) ? "100ml" : /100 g/.test(head) ? "100g" : null;
    for (const row of table.split(/<tr>/).slice(1)) {
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => textOf(m[1]));
      if (cells.length < 2 || !cells[1]) continue;
      const label = cells[0].toLowerCase();
      const v = cells[1];
      if (label === "energy") {
        const kcal = /\(([\d,.]+)\s*kcal\)/.exec(v) || /([\d,.]+)\s*kcal/.exec(v);
        if (kcal) nutrition.kcal = Number(kcal[1].replace(/,/g, ""));
      } else if (label === "fat") nutrition.fat = numOf(v);
      else if (label.startsWith("saturated fat")) nutrition.satfat = numOf(v);
      else if (label === "sugars") nutrition.sugar = numOf(v);
      else if (label === "proteins") nutrition.protein = numOf(v);
    }
  }
  // The label text the page prints (in the page's language).
  const ip = html.indexOf('id="panel_ingredients_content"');
  const labelText = ip >= 0 ? textOf(/<div class="panel_text">([\s\S]*?)<\/div>/.exec(html.slice(ip, ip + 20000))?.[1] || "") || null : null;
  const cm = /id="field_countries_value">([\s\S]*?)<\/span>/.exec(html);
  const countries = cm ? [...cm[1].matchAll(/>([^<]+)<\/a>/g)].map((m) => normalizeCountry(m[1].trim())).filter(Boolean) : [];
  return { found: true, name: title, ingredients, all, labelText, per, nutrition, countries };
}

// Raw pages are kept (gzipped) so a parser change never needs a re-fetch.
async function offPage(url) {
  const f = path.join(CACHE_DIR, "html", crypto.createHash("sha1").update(url).digest("hex") + ".html.gz");
  if (fs.existsSync(f)) {
    const { at, html } = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString("utf8"));
    return { at, data: parseOffPage(html) };
  }
  if (offline) return { error: "not cached (offline run)" };
  try {
    const html = await politeFetch(url);
    const at = new Date().toISOString();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, zlib.gzipSync(JSON.stringify({ at, html })));
    return { at, data: parseOffPage(html) };
  } catch (e) {
    return { error: String(e.message || e).slice(0, 200) };
  }
}

async function usdaFoods(ids) {
  // DEMO_KEY: 30 requests an hour, so batches of 20 ids, each cached on its own.
  const out = {};
  const todo = [];
  for (const id of ids) {
    const f = cacheFile(`fdc:${id}`);
    if (fs.existsSync(f)) out[id] = JSON.parse(fs.readFileSync(f, "utf8"));
    else todo.push(id);
  }
  for (let i = 0; i < todo.length && !offline; i += 20) {
    const chunk = todo.slice(i, i + 20);
    let foods = [];
    let error = null;
    try {
      foods = await politeFetch(`https://api.nal.usda.gov/fdc/v1/foods?api_key=${process.env.FDC_API_KEY || "DEMO_KEY"}`, {
        as: "json", method: "POST", accept: "application/json", headers: { "content-type": "application/json" },
        body: JSON.stringify({ fdcIds: chunk.map(Number), format: "full" }), retries: 0,
      });
    } catch (e) {
      error = String(e.message || e).slice(0, 200);
    }
    if (error) break; // rate-limited (DEMO_KEY): the rest fall back to the release below
    for (const id of chunk) {
      const food = (foods || []).find((f) => String(f.fdcId) === String(id));
      const rec = error ? { error } : food
        ? { at: new Date().toISOString(), data: { found: true, description: food.description, brand: food.brandName || food.brandOwner, nutrition: nutritionFromFood(food), ingredients: food.ingredients || null, country: food.marketCountry && food.marketCountry !== "United States" ? food.marketCountry : "United States" } }
        : { at: new Date().toISOString(), data: { found: false } };
      if (!error) fs.writeFileSync(cacheFile(`fdc:${id}`), JSON.stringify(rec));
      out[id] = rec;
    }
  }
  // Not re-read from the API (rate limit): the FoodData Central release the database was imported from, labelled so.
  for (const id of todo) {
    if (out[id]) continue;
    const rel = cacheFile(`fdcrel:${id}`);
    out[id] = fs.existsSync(rel) ? { ...JSON.parse(fs.readFileSync(rel, "utf8")), release: true } : { error: "FDC API rate-limited and not in the release" };
  }
  return out;
}

async function openPrice(url) {
  const id = /\/prices\/(\d+)/.exec(url)?.[1];
  return cached(url, async () => {
    const raw = await politeFetch(`${PRICES_API}/prices/${id}`, { as: "json", accept: "application/json" });
    return { found: true, ...priceFrom(raw), ownQuantity: raw.product?.product_quantity ?? null, ownUnit: raw.product?.product_quantity_unit ?? null, productName: raw.product?.product_name ?? raw.product_name ?? null };
  });
}

async function brandPage(url) {
  return cached(`page:${url}`, async () => {
    const out = await crawlSiteForFlavors(url, { maxLinkedPages: 0 });
    return { found: out.pages.length > 0, pages: out.pages.map((p) => ({ url: p.url, text: p.text })) };
  });
}

// ------------------------------------------------------------------------------------------- checking
const r2 = (x, d) => (x == null ? null : Math.round(x * 10 ** d + 1e-9) / 10 ** d);
const sameAt = (a, b, d) => a != null && b != null && r2(a, d) === r2(b, d);
const NUTRIENT = { kcal: "kcal", fat: "fat", satfat: "satfat", sugar: "sugar", protein: "protein" };
const USDA_KEYS = { kcal: "energyKcal", fat: "fat", satfat: "saturatedFat", sugar: "sugars", protein: "proteins" };

/** Ingredient members as the panel lists them: "cream 58.33% (estimated)" -> { name, percent, kind }. */
const members = (detail) => (detail || []).map((d) => /^(.*) ([\d.]+)% \((declared|estimated|\?)\)$/.exec(d)).filter(Boolean).map((m) => ({ name: m[1], percent: Number(m[2]), kind: m[3] }));
/** From the page's ingredient lines (all levels): vegetable fats, and distinct additives (a class heading with members doesn't count). */
const CLASS = /^(stabili[sz]|emulsi|[ée]mulsi|thicken|[ée]paiss|gelling|g[ée]lifi|emulgator|verdickung)/i;
const keyOf = (n) => n.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");
function pageAdditives(lines) {
  const vegFat = [];
  const stabilisers = [];
  for (const l of lines || []) {
    const cat = ingredientCategory(l.name, null);
    if (cat === "vegFat" && !vegFat.some((x) => keyOf(x) === keyOf(l.name))) vegFat.push(l.name);
    if (cat === "stabilisers" && !(l.hasChildren && CLASS.test(l.name)) && !stabilisers.some((x) => keyOf(x) === keyOf(l.name))) stabilisers.push(l.name);
  }
  return { vegFat, stabilisers };
}

/**
 * One contribution against its fresh source: { value (the source's), match, note }. value is what the
 * contribution would be computed as from the fresh source; null when the source can't say.
 */
function checkContribution(c, src, ctx) {
  const f = c.field;
  if (!src || src.error) return { value: null, match: "unverifiable", note: `source not re-read: ${src?.error || "no URL"}` };
  let d = src.data;
  if (!d.found) return { value: 0, match: "no", note: "no longer at the source" };
  const nut = /^(kcal|fat|satfat|sugar|protein)_100(g|ml)$/.exec(f);

  if (c.source === "openfoodfacts") {
    if (["products", "brands", "flavours"].includes(f)) return { value: c.value, match: "yes", note: "product page found" };
    if (f === "countries") return d.countries.some((x) => keyOf(x) === keyOf(c.label)) ? { value: c.label, match: "yes" } : { value: d.countries.join("; ") || null, match: "no", note: "country not on the page's 'Countries where sold'" };
    if (nut) {
      if (d.per === "estimate") return { value: null, match: "no", note: "the page shows only an estimated nutrition table" };
      if (d.per && d.per !== "100g|100ml" && d.per !== `100${nut[2]}`) return { value: d.nutrition[nut[1]], match: "no", note: `page basis ${d.per}` };
      const v = d.nutrition[nut[1]];
      if (v == null) return { value: null, match: "no", note: "not in the page's nutrition table" };
      // The page prints whole kcal; other values are compared at the precision the panel shows.
      // The page prints whole kcal; other values are stored to 0.01, so the stored value is the page's rounded to 0.01.
      const ok = nut[1] === "kcal" ? Math.abs(v - c.value) <= 0.5 + 1e-9 : Math.abs(v - c.value) <= 0.005 + 1e-9;
      return { value: v, match: ok ? "yes" : "no", note: nut[1] === "kcal" ? "page prints whole kcal" : v !== c.value ? "stored rounded to 0.01" : null };
    }
    if (f === "vegfat_listed" || f === "additives") {
      // The label text the page prints, read by the documented rule (tested on its own in test/compare.mjs);
      // Open Food Facts' own parse of it is given for reference.
      const lang = ctx.langPage?.get(c.url);
      if (lang) d = { ...d, labelText: lang.labelText, all: lang.all };
      const k = d.labelText ? labelFacts(d.labelText) : pageAdditives(d.all);
      const off = pageAdditives(d.all);
      const list = f === "additives" ? k.stabilisers : k.vegFat;
      const v = f === "additives" ? list.length : list.length ? 100 : 0;
      return {
        value: v, match: v === c.value ? "yes" : "no",
        note: `page label${lang ? ` (${lang.lc}., the stored text's language)` : ""}${d.labelText ? "" : " (no text; Open Food Facts' parse)"}: ${list.join(", ") || "none"}; Open Food Facts' parse: ${(f === "additives" ? off.stabilisers : off.vegFat).join(", ") || "none"}`,
      };
    }
    if (f.startsWith("ing_") || f === "milk_pct") {
      if (c.none) {
        // "none listed": the group's ingredients are absent from the label.
        const cat = f.slice(4);
        const has = d.ingredients.some((i) => ingredientCategory(i.name, null) === cat);
        return { value: has ? null : 0, match: has ? "no" : "yes", note: has ? "the page lists an ingredient of this group" : "none of the group on the page" };
      }
      const want = members(c.detail);
      const used = new Set();
      let sum = 0;
      const missing = [];
      for (const m of want) {
        const i = d.ingredients.findIndex((x, ix) => !used.has(ix) && x.percent != null && Math.abs(x.percent - m.percent) <= 0.05 + 1e-9 && x.kind === m.kind);
        if (i < 0) missing.push(`${m.name} ${m.percent}% ${m.kind}`);
        else {
          used.add(i);
          sum += d.ingredients[i].percent;
        }
      }
      if (missing.length) return { value: null, match: "no", note: `not on the page: ${missing.join("; ")}` };
      const tol = 0.05 * want.length + 0.05 + 1e-9; // the page rounds each % to 0.1
      return { value: Math.round(sum * 10) / 10, match: Math.abs(sum - c.value) <= tol ? "yes" : "no", note: want.length > 1 ? `sum of ${want.length} ingredients; page rounds each to 0.1%` : "page rounds to 0.1%" };
    }
  }

  if (c.source === "usda") {
    if (["products", "brands", "flavours"].includes(f)) return { value: c.value, match: "yes", note: "food found in FoodData Central" };
    if (f === "countries") return { value: d.country, match: d.country === c.label ? "yes" : "no" };
    if (nut) {
      const n = d.nutrition;
      if (!n) return { value: null, match: "no", note: "no nutrients in FoodData Central" };
      if (n.per !== `100${nut[2]}`) return { value: null, match: "no", note: `FDC basis ${n.per}` };
      const v = n[USDA_KEYS[nut[1]]];
      const ok = v != null && Math.abs(v - c.value) <= 0.005 + 1e-9;
      const how = src.release ? "FDC release 2026-10-29 (API rate-limited)" : "FDC API";
      return { value: v, match: ok ? "yes" : "no", note: v !== c.value && v != null ? `${how}; equal at the ${shownDigits(f)} decimal(s) shown` : how };
    }
    if (f === "vegfat_listed" || f === "additives" || f.startsWith("ing_") || f === "milk_pct") {
      const list = parseIngredientText(d.ingredients);
      const k = labelFacts(d.ingredients);
      const how = `FDC ingredient statement${src.release ? " (release 2026-10-29; API rate-limited)" : ""}`;
      if (f === "additives") return { value: k.stabilisers.length, match: k.stabilisers.length === c.value ? "yes" : "no", note: `${how}: ${k.stabilisers.join(", ") || "none"}` };
      if (f === "vegfat_listed") { const v = k.vegFat.length ? 100 : 0; return { value: v, match: v === c.value ? "yes" : "no", note: `${how}: ${k.vegFat.join(", ") || "none"}` }; }
      const want = members(c.detail);
      const ok = want.every((m) => list.some((x) => x.percent != null && Math.abs(x.percent - m.percent) < 0.01));
      return { value: ok ? c.value : null, match: ok ? "yes" : "no", note: "declared % on the FDC ingredient statement" };
    }
  }

  if (c.source === "openprices") {
    const o = d;
    const want = c.price;
    if (!want) return { value: null, match: "no", note: "no price detail" };
    // The pack size: the price's own product record when it has one, else the product's size text (what the panel used).
    const row = ctx.productRow(c.pid);
    const label = parsePack(row?.size);
    const pack = Number(o.ownQuantity) > 0 && ["g", "ml"].includes(String(o.ownUnit).toLowerCase())
      ? { quantity: Number(o.ownQuantity), unit: String(o.ownUnit).toLowerCase(), from: "Open Prices' product record" }
      : label ? { ...label, from: `the product's size text “${row.size}”` } : null;
    if (!pack) return { value: null, match: "no", note: `Open Prices has no pack size and the product's size text (“${row?.size ?? ""}”) gives none` };
    o.quantity = pack.quantity;
    o.unit = pack.unit;
    const same = o.price === want.amount && o.currency === want.currency && pack.quantity === want.quantity && pack.unit === want.unit;
    const per100 = (o.price / pack.quantity) * 100;
    const rate = ctx.rateOf(o.currency);
    const v = per100 != null && rate ? per100 * rate : null;
    const r = ctx.fx.perCurrency?.[o.currency];
    return {
      value: v == null ? null : r2(v, 4), match: same && v != null && sameAt(v, c.value, 2) ? "yes" : "no",
      note: `${o.currency} ${o.price} (Open Prices) for ${o.quantity} ${o.unit} (from ${pack.from})${o.currency !== "INR" ? ` × ₹${rate} per ${o.currency} (${r?.source}, ${r?.date})` : ""}${same ? "" : `; stored ${want.currency} ${want.amount} for ${want.quantity} ${want.unit}`}`,
    };
  }

  if (c.source === "brandsites" || c.source === "live-scan") {
    const row = ctx.productRow(c.pid);
    const want = c.field.startsWith("price_") ? { name: row?.product_name || c.product, price: row?.price, sizeMl: row?.size_ml, sizeLabel: row?.size } : { name: row?.product_name || c.product };
    // A bot check served instead of the page is not evidence either way (and is never worked around).
    const text = (d.pages || []).map((pg) => pg.text).join(" ");
    if (text.length < 300 || /verifying (?:you are human|your request)|just a moment|captcha|正在验证|attention required/i.test(text.slice(0, 2000))) {
      return { value: null, match: "unverifiable", note: "the site served a bot check instead of the page" };
    }
    const g = groundRow(want, preparePages(d.pages));
    if (!g.ok || g.checks.name === false) return { value: null, match: "no", note: "name not found on the page" };
    if (c.field.startsWith("price_")) {
      const p = c.price;
      const v = p ? (p.amount / p.quantity) * 100 * (p.currency === "INR" ? 1 : ctx.rateOf(p.currency)) : null;
      const ok = g.checks.price !== false && g.checks.size !== false;
      return { value: v == null ? null : r2(v, 4), match: ok && sameAt(v, c.value, 2) ? "yes" : "no", note: `price ${g.checks.price ? "and" : "but not"} size ${g.checks.size ? "found" : "missing"} next to the name` };
    }
    return { value: c.value, match: "yes", note: "name found on the brand page" };
  }
  return { value: null, match: "unverifiable", note: `no checker for ${c.source} / ${f}` };
}

/** The shown cell recomputed from fresh source values, independently of compareData.buildMetric. */
function recompute(field, metric, checked) {
  const def = FIELDS[field];
  // A contribution whose source no longer supports it drops out; one that couldn't be re-read keeps the stored value.
  const live = checked.filter((x) => x.check.match !== "no" || (x.check.value != null && !["products", "brands", "flavours", "countries"].includes(field)));
  const vals = live.map((x) => (x.check.match !== "no" ? x.c.value : x.check.value));
  if (def.agg === "count") {
    if (field === "products") return { value: live.length, n: live.length };
    return { value: new Set(vals).size, n: new Set(live.map((x) => x.c.pid)).size };
  }
  const nums = live.filter((x, i) => vals[i] != null).map((x) => (x.check.match !== "no" ? x.c.value : x.check.value));
  let list = nums;
  if (field.startsWith("ing_")) list = live.filter((x) => !x.c.none).map((x) => (x.check.match !== "no" ? x.c.value : x.check.value)).filter((v) => v != null);
  const n = list.length;
  if (metric.agg === "value") return { value: list[0] ?? null, n, min: list[0] ?? null, max: list[0] ?? null };
  if (n < MIN_N) return { value: null, n, insufficient: true };
  const s = [...list].sort((a, b) => a - b);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const value = def.agg === "share" ? list.reduce((a, v) => a + v, 0) / n : def.agg === "sum" ? list.reduce((a, v) => a + v, 0) : med;
  return { value, n, min: s[0], max: s[s.length - 1] };
}

// ------------------------------------------------------------------------------------------- run
const csvCell = (v) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const { db } = await openDb();
  const fx = await inrRates();
  const res = JSON.parse(JSON.stringify(await compareItems(db, parseItems(GOLDEN), { fx, full: true })));
  const rateOf = (cur) => fx.perCurrency?.[String(cur).toUpperCase()]?.rate ?? null;

  // Every shown cell: item x view x field (+ flavour brand rows).
  const cells = [];
  for (const it of res.items) {
    if (it.missing) continue;
    const blocks = [{ brand: "", views: it.views }, ...(it.brands || []).map((b) => ({ brand: b.name, views: b.views, only: true }))];
    for (const b of blocks) {
      for (const mode of ["verified", "all"]) {
        for (const [field, m] of Object.entries(b.views[mode].metrics)) {
          if (b.only && !["products", "milk_pct", "vegfat_listed", "additives", "sugar_100g", "price_100g", "price_100ml"].includes(field) && !field.startsWith("ing_")) continue;
          if (m.status === "no_data") continue;
          cells.push({ item: it.name, key: it.key, brand: b.brand, mode, field, m });
        }
      }
    }
  }

  // Re-read every source once.
  const contribs = cells.flatMap((x) => x.m.sources || []);
  const urls = (src) => [...new Set(contribs.filter((c) => c.source === src && c.url).map((c) => c.url))];
  const pids = [...new Set(contribs.filter((c) => ["brandsites", "live-scan", "openprices"].includes(c.source) || c.field === "vegfat_listed" || c.field === "additives").map((c) => c.pid))];
  const prodRows = [];
  for (let i = 0; i < pids.length; i += 1000) prodRows.push(...rowsOf(await db.execute(sql`SELECT id, product_name, price, size, size_ml, ingredients FROM products WHERE id IN ${pids.slice(i, i + 1000)}`)));
  const productRow = (id) => prodRows.find((r) => r.id === id);
  const fresh = new Map();
  console.log(`cells ${cells.length}; sources: off ${urls("openfoodfacts").length}, usda ${urls("usda").length}, openprices ${urls("openprices").length}, brand pages ${urls("brandsites").length + urls("live-scan").length}`);

  const fdcIds = urls("usda").map((u) => /food-details\/(\d+)/.exec(u)?.[1]).filter(Boolean);
  const usda = await usdaFoods(fdcIds);
  for (const u of urls("usda")) fresh.set(u, usda[/food-details\/(\d+)/.exec(u)?.[1]]);

  const queue = [
    ...urls("openfoodfacts").map((u) => [u, offPage]),
    ...urls("openprices").map((u) => [u, openPrice]),
    ...[...urls("brandsites"), ...urls("live-scan")].map((u) => [u, brandPage]),
  ];
  let done = 0;
  const byHost = new Map();
  for (const q of queue) {
    const h = new URL(q[0]).host;
    byHost.set(h, [...(byHost.get(h) || []), q]);
  }
  // Up to 3 requests in flight per host; politeFetch still spaces their starts by the host's interval.
  await Promise.all([...byHost.values()].flatMap((list) => {
    let next = 0;
    return [0, 1, 2].map(async () => {
      while (next < list.length) {
        const [u, fn] = list[next++];
        fresh.set(u, await fn(u));
        if (++done % 100 === 0) console.log(`  re-read ${done}/${queue.length}`);
      }
    });
  }));

  if (process.argv.includes("--fetch-only")) { console.log("fetched"); process.exit(0); }
  // Check and write.
  // Label language: we store one language's label text; the world page prints English when it has it. Where the
  // two texts differ and the vegetable-fat / additive check disagrees, read the page in the stored text's language.
  const ctx = { fx, rateOf, productRow, langPage: new Map() };
  const norm = (t) => String(t || "").toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "").slice(0, 80);
  const LANGS = ["fr", "de", "it", "es", "nl", "pt", "sv", "da", "no", "fi", "pl", "cs", "en"];
  for (const c of contribs) {
    if (c.source !== "openfoodfacts" || (c.field !== "vegfat_listed" && c.field !== "additives") || ctx.langPage.has(c.url)) continue;
    const row = productRow(c.pid);
    const page = fresh.get(c.url)?.data;
    if (!row?.ingredients || !page?.found || norm(page.labelText) === norm(row.ingredients)) continue;
    if (checkContribution(c, fresh.get(c.url), ctx).match !== "no") continue;
    ctx.langPage.set(c.url, null);
    const code = /\/product\/(\d+)/.exec(c.url)?.[1];
    for (const lc of LANGS) {
      const alt = await offPage(`https://${lc}.openfoodfacts.org/product/${code}`);
      if (alt.data?.found && norm(alt.data.labelText) === norm(row.ingredients)) {
        ctx.langPage.set(c.url, { lc, labelText: alt.data.labelText, all: alt.data.all });
        break;
      }
    }
  }
  const header = ["level", "item", "brand_row", "view", "field", "product", "shown_value", "source_value", "source_url", "source_name", "fetched_for_check", "match", "note"];
  const rows = [];
  const tally = { cells: 0, cellMismatch: 0, sources: 0, sourceMismatch: 0, unverifiable: 0 };
  const seenSource = new Set();
  for (const x of cells) {
    const d = shownDigits(x.field);
    const checked = (x.m.sources || []).map((c) => ({ c, check: checkContribution(c, fresh.get(c.url), ctx) }));
    const re = recompute(x.field, x.m, checked);
    // Decimal-safe rounding first (7.1 and 7.8 average to 7.45, which floating point holds as 7.4499…).
    const show = (v, dd = d) => (v == null ? null : C.fmt(r2(v, Math.max(0, dd)), dd));
    let shown;
    let source;
    if (x.m.status === "insufficient") {
      shown = `insufficient data (n=${x.m.n})`;
      source = re.insufficient || re.n < MIN_N ? `insufficient data (n=${re.n})` : `${show(re.value)} (n=${re.n})`;
    } else if (x.m.agg === "count" || x.m.agg === "value") {
      shown = show(x.m.value);
      source = show(re.value);
    } else {
      shown = `${show(x.m.value)} (n=${x.m.n}, ${show(x.m.min)}–${show(x.m.max)})`;
      source = re.insufficient ? `insufficient data (n=${re.n})` : `${show(re.value)} (n=${re.n}, ${show(re.min)}–${show(re.max)})`;
    }
    const match = shown === source ? "yes" : "no";
    tally.cells++;
    if (match === "no") tally.cellMismatch++;
    const api = `/api/db/compare-sources?item=${encodeURIComponent(x.key)}&field=${x.field}&mode=${x.mode}`;
    rows.push(["cell", x.item, x.brand, x.mode, x.field, "", shown, source, api, `${x.m.sourcesTotal} source value(s)`, "", match, x.m.kind ? `kind: ${x.m.kind}` : ""]);
    for (const { c, check } of checked) {
      const k = `${c.url}|${c.field}|${c.pid}|${c.mode || ""}|${c.label || ""}`;
      if (!seenSource.has(k)) {
        seenSource.add(k);
        tally.sources++;
        if (check.match === "no") tally.sourceMismatch++;
        if (check.match === "unverifiable") tally.unverifiable++;
      }
      const sd = Math.max(2, d);
      const sv = typeof c.value === "number" && x.m.agg !== "count" ? show(c.value, sd) : c.label ?? c.value;
      const fv = typeof check.value === "number" && x.m.agg !== "count" ? show(check.value, sd) : check.value;
      rows.push(["source", x.item, x.brand, x.mode, x.field, c.product, sv, fv, c.url, c.source, fresh.get(c.url)?.at || "", check.match, [c.kind, check.note].filter(Boolean).join("; ")]);
    }
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
  console.log(JSON.stringify(tally));
  const bad = rows.filter((r) => r[11] === "no");
  const why = {};
  for (const r of bad) {
    const k = `${r[0]} ${r[9]} ${r[4].replace(/_100(g|ml)$/, "_100$1")}: ${String(r[12]).replace(/[\d.]+%?/g, "#").slice(0, 70)}`;
    why[k] = (why[k] || 0) + 1;
  }
  console.log(Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, v]) => `${v}\t${k}`).join("\n"));
  process.exit(0);
}

if (/verify-compare\.js$/.test(process.argv[1] || "")) await main();
