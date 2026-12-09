// Open Food Facts (open data, ODbL): packaged ice creams worldwide, with brands, owners, barcodes, sizes,
// ingredients and images.
//
// Its robots.txt closes /api, /cgi and /facets to crawlers, so this adapter never calls the search API. It reads
// the published data exports instead, which robots.txt allows and which the project recommends for bulk use:
//   1. full pass:   the nightly JSONL export (~14 GB gzipped; the only export carrying each ingredient's
//                   percent_estimate / min / max), streamed and filtered to frozen desserts. Stops at --limit and
//                   resumes from the same line next run. Nothing is kept of it but the fields below (no raw JSON).
//   2. afterwards:  only the daily "delta" files (changed products, ~20 MB each) newer than the last one read.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { politeFetch, politeStream } from "../http.js";
import { extractFlavour, detectBaseType, detectFormat, parseSizeMl, normalizeEntityName, words } from "../../db/normalize.js";
import { offIngredients } from "../../db/ingredients.js";

const EXPORT_URL = "https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz";
// The CSV export: same products, no per-ingredient percentages. Only the one-off India pass still reads it.
const CSV_EXPORT_URL = "https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz";
// Bumped when the full pass starts reading fields it didn't before, so every product is read once more.
export const FULL_PASS_SCHEMA = 2;
const DELTA_INDEX_URL = "https://static.openfoodfacts.org/data/delta/index.txt";
const DELTA_BASE = "https://static.openfoodfacts.org/data/delta/";
// Frozen desserts worldwide: ice creams, sorbets, gelato, kulfi, frozen yogurt, ice pops, and the ice cream bar /
// cone / tub / sandwich subcategories (every "en:ice-cream..." tag).
const ICE_CREAM_CATEGORIES = [
  "en:ice-creams-and-sorbets", "en:ice-creams", "en:sorbets", "en:frozen-yogurts", "en:kulfis", "en:kulfi", "en:gelato",
  "en:gelatos", "en:frozen-desserts", "en:ice-pops", "en:ice-lollies", "en:popsicles", "en:water-ices", "en:sherbets",
];
const ICE_CREAM_PREFIX = /^en:ice-cream/;
const CHECKPOINT_EVERY_ROWS = 25000;
const PREFILTER = /ice-cream|sorbet|frozen-yogurt|kulfi|frozen-dessert|gelato|ice-pop|ice-loll|popsicle|water-ice|sherbet/;

const list = (v) => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((s) => String(s).trim()).filter(Boolean);
const tagName = (tag) => String(tag).replace(/^[a-z]{2}:/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

const LEGAL_FORM = /\b(inc|llc|ltd|limited|corp|corporation|gmbh|b\.?v|s\.?a|plc|pvt|co)\b\.?/i;

/**
 * The brand a product is sold under. Open Food Facts' brands field often mixes in the owner
 * ("Blue Bunny, Wells Enterprises Inc." or even "Blue Bunny Wells Enterprises Inc."), so owner names and
 * names with a legal form are passed over, and an owner name glued onto the brand is cut off.
 */
export function pickBrand(brandNames, owner) {
  const ownerKey = owner ? normalizeEntityName(owner) : "";
  const isOwnerish = (b) => (ownerKey && normalizeEntityName(b) === ownerKey) || LEGAL_FORM.test(b);
  let brand = brandNames.find((b) => !isOwnerish(b)) || brandNames[0];
  if (owner && brand) {
    const ownerWords = words(owner).filter((w) => !["inc", "llc", "ltd", "co", "corp", "the"].includes(w));
    const brandWords = words(brand);
    const at = ownerWords.length ? brandWords.findIndex((w, i) => i > 0 && ownerWords.every((ow, j) => brandWords[i + j] === ow)) : -1;
    if (at > 0) brand = brand.split(/\s+/).slice(0, at).join(" ");
  }
  return brand;
}

// Frozen desserts count everywhere now (they used to count only in India, where FSSAI makes vegetable-fat ice
// creams say "frozen dessert"). Frozen cakes and frozen fruit are filed under frozen desserts too: those aren't.
const NOT_ICE_CREAM = ["en:frozen-cakes", "en:frozen-fruits", "en:frozen-vegetables", "en:frozen-pastries", "en:cheesecakes", "en:frozen-pies"];

export function isIceCream(categoriesTags) {
  const categories = list(categoriesTags);
  const listed = (t) => ICE_CREAM_CATEGORIES.includes(t) || ICE_CREAM_PREFIX.test(t);
  if (!categories.some(listed)) return false;
  // An ice cream cake is filed under ice creams as well as frozen cakes; a plain frozen cake only under the latter.
  const strong = categories.some((t) => t !== "en:frozen-desserts" && listed(t));
  return strong || !categories.some((t) => NOT_ICE_CREAM.includes(t));
}

const NUTRIMENT_KEYS = {
  energyKcal: "energy-kcal_100g", fat: "fat_100g", saturatedFat: "saturated-fat_100g", carbohydrates: "carbohydrates_100g",
  sugars: "sugars_100g", fiber: "fiber_100g", proteins: "proteins_100g", salt: "salt_100g",
};

/**
 * Newer exports (2026) leave nutriments{} empty and keep the label in nutrition.input_sets[]: one set per source
 * ("packaging", "manufacturer", ... or "estimate", computed from the ingredients). Only a declared, as-sold set per
 * 100 g / 100 ml is used: estimates are not label facts.
 */
function nutritionFromInputSets(p) {
  const sets = Array.isArray(p.nutrition?.input_sets) ? p.nutrition.input_sets : [];
  const set = sets.find((s) => s && s.source !== "estimate" && (s.preparation ?? "as_sold") === "as_sold" &&
    (s.per === "100g" || s.per === "100ml") && s.nutrients && typeof s.nutrients === "object");
  if (!set) return null;
  const get = (name) => {
    const e = set.nutrients[name];
    const v = e && e.value != null && e.value !== "" ? Number(e.value) : NaN;
    if (!Number.isFinite(v)) return null;
    return e.unit === "mg" ? v / 1000 : e.unit === "µg" || e.unit === "mcg" ? v / 1e6 : v;
  };
  const out = { per: set.per };
  let any = false;
  for (const k of Object.keys(NUTRIMENT_KEYS)) {
    let v = get(k === "energyKcal" ? "energy-kcal" : NUTRIMENT_KEYS[k].replace(/_100g$/, ""));
    if (k === "energyKcal" && v == null) {
      const kj = get("energy-kj") ?? get("energy");
      if (kj != null) v = (set.nutrients["energy-kj"] ? "kJ" : set.nutrients.energy?.unit) === "kcal" ? kj : kj / 4.184;
    }
    out[k] = v != null && v >= 0 && v < 10000 ? Math.round(v * 100) / 100 : null;
    if (out[k] != null) any = true;
  }
  return any ? out : null;
}

/** Nutrition per 100 g / ml from a JSON product (nutriments{}) or a CSV row (flat columns), or null. */
export function nutritionFrom(p) {
  const fromSets = nutritionFromInputSets(p);
  if (fromSets) return fromSets;
  const n = p.nutriments && typeof p.nutriments === "object" ? p.nutriments : p;
  const out = { per: p.nutrition_data_per === "100ml" ? "100ml" : "100g" };
  let any = false;
  for (const [k, col] of Object.entries(NUTRIMENT_KEYS)) {
    let v = n[col];
    // Energy only in kJ: convert.
    if (k === "energyKcal" && (v == null || v === "") && n["energy_100g"] != null && n["energy_100g"] !== "") v = Number(n["energy_100g"]) / 4.184;
    const num = v == null || v === "" ? NaN : Number(v);
    out[k] = Number.isFinite(num) && num >= 0 && num < 10000 ? Math.round(num * 100) / 100 : null;
    if (out[k] != null) any = true;
  }
  return any ? out : null;
}

/**
 * One Open Food Facts product (a CSV row object or a delta JSON object; same field names) as a crawl record,
 * or null when it has no brand or no name to file it under.
 */
export function recordFromProduct(p) {
  const brandNames = list(p.brands);
  const productName = String(p.product_name || p.generic_name || p.abbreviated_product_name || "").trim();
  const code = String(p.code || "").trim();
  if (!brandNames.length || !productName || !code) return null;

  const categories = list(p.categories_tags);
  const labels = list(p.labels_tags);
  // "en:non-vegan" also contains the word vegan, so only the positive tags count.
  const analysis = list(p.ingredients_analysis_tags).filter((t) => t === "en:vegan");
  const countries = list(p.countries_tags).filter((t) => t !== "en:world").map(tagName);
  const onlyCountry = countries.length === 1 ? countries[0] : null;

  const flavour = extractFlavour(productName, { brandNames });
  const baseType = detectBaseType(productName, categories, labels, analysis);
  const unit = String(p.product_quantity_unit || "").toLowerCase();
  const qty = Number(p.product_quantity);
  const quantity = qty > 0 && qty < 100000 && (unit === "g" || unit === "ml") ? { quantity: Math.round(qty * 10) / 10, quantityUnit: unit } : {};

  return {
    sourceName: "openfoodfacts",
    url: `https://world.openfoodfacts.org/product/${code}`,
    company: p.brand_owner ? { name: String(p.brand_owner).trim() } : null,
    brand: { name: pickBrand(brandNames, p.brand_owner), country: onlyCountry },
    product: {
      productName,
      barcode: code,
      size: p.quantity ? String(p.quantity).trim().replace(/[\s,;:.]+$/, "") || null : null, // "118 ml," -> "118 ml"
      sizeMl: parseSizeMl(p.quantity),
      format: detectFormat(productName, categories, list(p.packaging_tags)),
      ingredients: p.ingredients_text ? String(p.ingredients_text).replace(/\s+/g, " ").trim() : null,
      imageUrl: p.image_url || p.image_front_url || null,
      countries,
      ...quantity,
    },
    flavour: flavour ? { ...flavour, baseType } : null,
    ingredients: offIngredients(p.ingredients),
    nutrition: nutritionFrom(p),
    raw: null, // a bulk source: the product URL and fetch time find it again, so no raw JSON is kept
  };
}

export async function* lines(response) {
  const download = Readable.fromWeb(response.body);
  const body = download.pipe(zlib.createGunzip());
  // An early stop (--limit) aborts the download mid-stream. pipe() doesn't forward errors, so without a
  // listener on the download itself that abort crashed the whole process before the run was recorded.
  // A real network error is passed on so the adapter stops (and the run is logged as partial).
  download.on("error", (err) => {
    if (err?.name !== "AbortError") body.destroy(err);
  });
  body.on("error", () => {}); // reported through readline below
  const rl = readline.createInterface({ input: body, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } catch (err) {
    err.downloadFailed = true; // the connection dropped, as opposed to an error while saving a row
    throw err;
  } finally {
    rl.close();
    body.destroy();
  }
}

// A downloaded copy of the JSONL export (scripts/fetch-off-export.sh, resumable): read from disk when it is complete and
// is the export being served, so a dropped connection costs nothing. Without one, the export is streamed.
const EXPORT_DIR = () => process.env.OFF_DIR || path.join(".data", "off");

/** { file, date } of a complete local copy of the export at `url`, or null. Asks the server only if a copy exists. */
export async function localExport(url) {
  const dir = EXPORT_DIR();
  if (!fs.existsSync(dir) || !fs.readdirSync(dir).some((f) => f.endsWith(".jsonl.gz"))) return null;
  const head = await politeStream(url, { method: "HEAD" });
  const date = head.headers.get("last-modified");
  const size = Number(head.headers.get("content-length"));
  if (!date || !size) return null;
  const file = path.join(dir, `openfoodfacts-products-${new Date(date).toISOString().slice(0, 10)}.jsonl.gz`);
  return fs.existsSync(file) && fs.statSync(file).size === size ? { file, date } : null;
}

/**
 * Reads the whole export. `only(row)` narrows it (the India pass); `onFinished(exportDate)` saves where a
 * finished pass leaves off (by default: switch to the daily delta files).
 */
async function fullPass(ctx, cursor, { only = null, onFinished = null, format = "jsonl" } = {}) {
  const url = format === "csv" ? CSV_EXPORT_URL : EXPORT_URL;
  const reconnects = 3;
  const reconnectDelayMs = Number(process.env.OFF_RECONNECT_DELAY_MS ?? 30000); // the tests set 0
  let exportDate = null;
  let rowsDone = 0;
  let stopped = false;
  const local = format === "jsonl" ? await localExport(url) : null;
  if (local) ctx.log(`Reading the export from ${local.file}.`);
  // The export is one multi-gigabyte gzip, which can't be resumed mid-file. When the connection drops,
  // download it again and skip the rows already read, instead of losing the whole batch.
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const res = local
      ? { headers: new Headers({ "last-modified": local.date }), body: Readable.toWeb(fs.createReadStream(local.file, { signal: controller.signal })) }
      : await politeStream(url, { signal: controller.signal });
    const date = res.headers.get("last-modified");
    if (attempt === 0) {
      rowsDone = cursor.exportDate === date ? cursor.rowsDone || 0 : 0;
      if (cursor.exportDate && cursor.exportDate !== date) ctx.log(`A newer export (${date}) replaced the one being read: starting it from the top.`);
      else if (rowsDone) ctx.log(`Resuming the export at row ${rowsDone.toLocaleString()}.`);
    } else if (date !== exportDate) {
      // Published a new export between attempts: stop; the next run starts it from the top.
      controller.abort();
      throw new Error(`The export changed while reconnecting (${date}); the next run starts the new one.`);
    }
    exportDate = date;

    let header = format === "csv" ? null : [];
    let row = 0;
    const checkpoint = (rows) => ctx.saveCheckpoint({ mode: "full", schema: FULL_PASS_SCHEMA, exportDate, rowsDone: rows });
    try {
      for await (const line of lines(res)) {
        if (!header) {
          header = line.split("\t");
          continue;
        }
        row++;
        if (row <= rowsDone) continue;
        rowsDone = row - 1;
        if (row % CHECKPOINT_EVERY_ROWS === 0) {
          await checkpoint(rowsDone);
          ctx.progress(`row ${row.toLocaleString()}`);
        }
        // Cheap test before splitting 200 columns or parsing a 20 kB JSON object.
        if (!PREFILTER.test(line)) continue;
        let p;
        if (format === "csv") {
          const cols = line.split("\t");
          p = Object.fromEntries(header.map((h, i) => [h, cols[i]]));
        } else {
          try {
            p = JSON.parse(line);
          } catch {
            continue;
          }
        }
        if (!isIceCream(p.categories_tags) || (only && !only(p))) continue;
        const keepGoing = await ctx.emit(recordFromProduct(p));
        rowsDone = row;
        if (!keepGoing) {
          stopped = true;
          await checkpoint(row);
          break;
        }
      }
      break; // read to the end, or stopped at the limit
    } catch (err) {
      if (!err?.downloadFailed || attempt >= reconnects) throw err;
      ctx.log(`Download dropped at row ${row.toLocaleString()} (${err.cause?.code || err.message}); reconnecting in ${Math.round(reconnectDelayMs / 1000)}s and skipping the rows already read.`);
      await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs));
    } finally {
      controller.abort();
    }
  }
  if (!stopped && onFinished) await onFinished(exportDate);
  else if (!stopped) {
    // Whole export read: from now on only daily deltas newer than this export are needed.
    const since = Math.floor(new Date(exportDate || Date.now()).getTime() / 1000);
    await ctx.saveCheckpoint({ mode: "delta", schema: FULL_PASS_SCHEMA, since });
    ctx.log("Finished the full export; later runs read only the daily delta files.");
  }
  return stopped;
}

async function deltaPass(ctx, cursor) {
  const index = await politeFetch(DELTA_INDEX_URL, { accept: "text/plain" });
  const files = index
    .split(/\s+/)
    .map((name) => ({ name, m: /_(\d+)_(\d+)\.json\.gz$/.exec(name) }))
    .filter((f) => f.m && Number(f.m[2]) > (cursor.since || 0))
    .map((f) => ({ name: f.name, to: Number(f.m[2]) }))
    .sort((a, b) => a.to - b.to);
  if (!files.length) {
    ctx.log("No new delta files since the last run.");
    return false;
  }

  for (const file of files) {
    const skipLines = cursor.file === file.name ? cursor.line || 0 : 0;
    const controller = new AbortController();
    const res = await politeStream(DELTA_BASE + file.name, { signal: controller.signal });
    let n = 0;
    try {
      for await (const line of lines(res)) {
        n++;
        if (n <= skipLines || !line.trim()) continue;
        let p;
        try {
          p = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isIceCream(p.categories_tags)) continue;
        if (!(await ctx.emit(recordFromProduct(p)))) {
          await ctx.saveCheckpoint({ mode: "delta", schema: cursor.schema, since: cursor.since, file: file.name, line: n });
          return true;
        }
      }
    } finally {
      controller.abort();
    }
    cursor = { mode: "delta", schema: cursor.schema, since: file.to };
    await ctx.saveCheckpoint(cursor);
  }
  return false;
}

export default {
  name: "openfoodfacts",
  description: "Open Food Facts data exports: frozen desserts worldwide (brands, owners, barcodes, sizes, ingredients with %, nutrition)",
  /** Returns true when it stopped at the limit (more to do), false when it reached the end of its data. */
  async run(ctx) {
    const cursor = ctx.checkpoint || { mode: "full" };
    return cursor.mode === "delta" ? deltaPass(ctx, cursor) : fullPass(ctx, cursor);
  },
};

/**
 * A one-off pass over the export for products sold in India, so Indian frozen desserts the main pass skipped
 * (before isIceCream knew them) are read. Run by hand: `npm run crawl -- --source=openfoodfacts-india`.
 * It keeps its own checkpoint, so the main source's delta position is untouched.
 */
export const openfoodfactsIndia = {
  name: "openfoodfacts-india",
  manual: true,
  description: "One-off pass over the Open Food Facts export for ice creams and frozen desserts sold in India",
  async run(ctx) {
    const cursor = ctx.checkpoint || { mode: "full" };
    if (cursor.mode === "done") {
      ctx.log(`Already read the ${cursor.exportDate} export; use --restart to read it again.`);
      return false;
    }
    return fullPass(ctx, cursor, {
      format: "csv",
      only: (p) => list(p.countries_tags).includes("en:india"),
      onFinished: (exportDate) => ctx.saveCheckpoint({ mode: "done", exportDate }),
    });
  },
};

/**
 * A one-off re-read of the whole JSONL export, for databases filled before the adapter stored ingredient lists
 * with percentages, nutrition and quantities, and before frozen desserts counted outside India. Run by hand
 * (`npm run crawl -- --source=openfoodfacts-backfill --stale-days=0 --limit=1000000`). Its own checkpoint, so the
 * daily crawl's delta position is untouched while it runs.
 */
export const openfoodfactsBackfill = {
  name: "openfoodfacts-backfill",
  manual: true,
  description: "One-off re-read of the Open Food Facts JSONL export: ingredient percentages, nutrition, quantities, all frozen desserts",
  async run(ctx) {
    const cursor = ctx.checkpoint || { mode: "full" };
    if (cursor.mode === "done") {
      ctx.log(`Already read the ${cursor.exportDate} export; use --restart to read it again.`);
      return false;
    }
    return fullPass(ctx, cursor, { onFinished: (exportDate) => ctx.saveCheckpoint({ mode: "done", exportDate }) });
  },
};
