// Open Food Facts (open data, ODbL): packaged ice creams worldwide, with brands, owners, barcodes, sizes,
// ingredients and images.
//
// Its robots.txt closes /api, /cgi and /facets to crawlers, so this adapter never calls the search API. It reads
// the published data exports instead, which robots.txt allows and which the project recommends for bulk use:
//   1. full pass:   the nightly CSV export (~1.5 GB gzipped), streamed and filtered to ice creams. Stops at
//                   --limit and resumes from the same row next run.
//   2. afterwards:  only the daily "delta" files (changed products, ~20 MB each) newer than the last one read.
import readline from "node:readline";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { politeFetch, politeStream } from "../http.js";
import { extractFlavour, detectBaseType, detectFormat, parseSizeMl, normalizeEntityName, words } from "../../db/normalize.js";

const EXPORT_URL = "https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz";
const DELTA_INDEX_URL = "https://static.openfoodfacts.org/data/delta/index.txt";
const DELTA_BASE = "https://static.openfoodfacts.org/data/delta/";
const ICE_CREAM_CATEGORIES = ["en:ice-creams-and-sorbets", "en:ice-creams", "en:sorbets", "en:frozen-yogurts", "en:kulfis"];
const CHECKPOINT_EVERY_ROWS = 25000;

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

// Indian rules (FSSAI) only allow "ice cream" for milk-fat products: the same products made with vegetable fat
// must be sold as "frozen dessert" (much of Kwality Wall's and Cream Bell), so Open Food Facts files them there.
const FROZEN_DESSERT_COUNTRIES = ["en:india"];

export function isIceCream(categoriesTags, countriesTags = []) {
  const categories = list(categoriesTags);
  if (categories.some((t) => ICE_CREAM_CATEGORIES.includes(t))) return true;
  return categories.includes("en:frozen-desserts") && list(countriesTags).some((t) => FROZEN_DESSERT_COUNTRIES.includes(t));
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
    },
    flavour: flavour ? { ...flavour, baseType } : null,
    raw: {
      code, product_name: productName, brands: p.brands, brand_owner: p.brand_owner || null, quantity: p.quantity || null,
      categories_tags: categories, labels_tags: labels, countries_tags: list(p.countries_tags),
      last_modified_t: Number(p.last_modified_t) || null,
    },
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

/**
 * Reads the whole export. `only(row)` narrows it (the India pass); `onFinished(exportDate)` saves where a
 * finished pass leaves off (by default: switch to the daily delta files).
 */
async function fullPass(ctx, cursor, { only = null, onFinished = null } = {}) {
  const reconnects = 3;
  const reconnectDelayMs = Number(process.env.OFF_RECONNECT_DELAY_MS ?? 30000); // the tests set 0
  let exportDate = null;
  let rowsDone = 0;
  let stopped = false;
  // The export is one multi-gigabyte gzip, which can't be resumed mid-file. When the connection drops,
  // download it again and skip the rows already read, instead of losing the whole batch.
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const res = await politeStream(EXPORT_URL, { signal: controller.signal });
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

    let header = null;
    let row = 0;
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
          await ctx.saveCheckpoint({ mode: "full", exportDate, rowsDone });
          ctx.progress(`row ${row.toLocaleString()}`);
        }
        // Cheap test before splitting 200 columns.
        if (!/ice-cream|sorbet|frozen-yogurt|kulfi|frozen-dessert/.test(line)) continue;
        const cols = line.split("\t");
        const p = Object.fromEntries(header.map((h, i) => [h, cols[i]]));
        if (!isIceCream(p.categories_tags, p.countries_tags) || (only && !only(p))) continue;
        const keepGoing = await ctx.emit(recordFromProduct(p));
        rowsDone = row;
        if (!keepGoing) {
          stopped = true;
          await ctx.saveCheckpoint({ mode: "full", exportDate, rowsDone: row });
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
    await ctx.saveCheckpoint({ mode: "delta", since });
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
        if (!isIceCream(p.categories_tags, p.countries_tags)) continue;
        if (!(await ctx.emit(recordFromProduct(p)))) {
          await ctx.saveCheckpoint({ mode: "delta", since: cursor.since, file: file.name, line: n });
          return true;
        }
      }
    } finally {
      controller.abort();
    }
    cursor = { mode: "delta", since: file.to };
    await ctx.saveCheckpoint(cursor);
  }
  return false;
}

export default {
  name: "openfoodfacts",
  description: "Open Food Facts data exports: packaged ice creams worldwide (brands, owners, barcodes, sizes, ingredients)",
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
      only: (p) => list(p.countries_tags).includes("en:india"),
      onFinished: (exportDate) => ctx.saveCheckpoint({ mode: "done", exportDate }),
    });
  },
};
