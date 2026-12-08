// USDA FoodData Central, Branded Foods (public domain, US government work): ice creams and frozen desserts sold
// in the US, with the label's ingredient text, nutrition per 100 g / ml, pack size and UPC barcode.
//
// Reads the bulk JSON download (fdc.nal.usda.gov/download-datasets: robots.txt allows everything), a ~200 MB zip
// holding one ~3 GB JSON file with one food per line. The zip is inflated as it streams (one deflated entry, no
// unzip library), and the run resumes at the same line. When a newer release appears, it is read from the top.
//
// A product Open Food Facts already has (same barcode, any leading zeros) keeps its name, brand and flavour:
// USDA only fills blanks, adds nutrition, and replaces the ingredient text when its label scores cleaner.
import readline from "node:readline";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { politeFetch, politeStream } from "../http.js";
import { extractFlavour, detectBaseType, detectFormat, parseQuantity, parseSizeMl } from "../../db/normalize.js";

export const DOWNLOADS_PAGE = "https://fdc.nal.usda.gov/download-datasets/";
const FILE_BASE = "https://fdc.nal.usda.gov/fdc-datasets/";
const CHECKPOINT_EVERY_LINES = 20000;

// brandedFoodCategory values that are frozen desserts, as counted in the 2026-10-29 release: "Ice Cream & Frozen
// Yogurt" (12,929 foods), "Other Frozen Desserts" (1,840), and a few dozen under the GDSN-style names below.
export const FROZEN_DESSERT_CATEGORIES = new Set([
  "Ice Cream & Frozen Yogurt",
  "Other Frozen Desserts",
  "Frozen Desserts",
  "Ice Cream/Ice Novelties (Shelf Stable)",
  "Ice-Cream Take Home",
  "Ice-Cream/Ice-Block Multi Pack",
  "Ice-Cream/Block Single",
]);
// The line pre-filter (cheap, before JSON.parse): any of those category names.
const CATEGORY_HINT = /Ice Cream|Ice-Cream|Frozen Desserts/;
// Filed with frozen desserts but not one: cones and toppings sold for ice cream, frozen pies and cakes.
const NOT_A_DESSERT = /\b(?:cones?|waffle bowls?|toppings?|syrup|sprinkles|pies?|cakes?|cheesecakes?|cobbler|strudel|pastry|tarts?|whipped)\b/i;
const IS_FROZEN_TREAT = /ice cream|gelato|sorbet|sherbet|frozen|yog|kulfi|popsicle|\bpops?\b|\bbars?\b|novelt|sandwich|\bice\b/i;

/** The newest Branded Foods JSON zip listed on the downloads page: { name, date, url }. */
export async function latestRelease() {
  const html = await politeFetch(DOWNLOADS_PAGE, { accept: "text/html" });
  const names = [...String(html).matchAll(/FoodData_Central_branded_food_json_(\d{4}-\d{2}-\d{2})\.zip/g)];
  if (!names.length) throw new Error("No Branded Foods JSON download listed on the FoodData Central downloads page.");
  const [name, date] = names.map((m) => [m[0], m[1]]).sort((a, b) => b[1].localeCompare(a[1]))[0];
  return { name, date, url: FILE_BASE + name };
}

/** Strips a zip's first local file header so the deflated data behind it can be inflated as it streams. */
export function zipEntryStream() {
  let header = Buffer.alloc(0);
  let skip = null;
  return new Transform({
    transform(chunk, _enc, done) {
      if (skip === 0) return done(null, chunk);
      header = Buffer.concat([header, chunk]);
      if (header.length < 30) return done();
      if (header.readUInt32LE(0) !== 0x04034b50) return done(new Error("Not a zip file"));
      if (header.readUInt16LE(8) !== 8) return done(new Error("The zip entry isn't deflated"));
      const need = 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (header.length < need) return done();
      skip = 0;
      const rest = header.subarray(need);
      header = null;
      done(null, rest);
    },
  });
}

/** The lines of the single JSON file inside the zip. Inflation stops by itself at the end of the entry. */
export async function* zipLines(response) {
  const download = Readable.fromWeb(response.body);
  const inflate = zlib.createInflateRaw();
  const strip = zipEntryStream();
  download.on("error", (err) => {
    if (err?.name !== "AbortError") inflate.destroy(err);
  });
  strip.on("error", (err) => inflate.destroy(err));
  download.pipe(strip).pipe(inflate);
  inflate.on("error", () => {});
  const rl = readline.createInterface({ input: inflate, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    inflate.destroy();
  }
}

const titleCase = (s) => {
  const t = String(s ?? "").trim();
  // FDC names are often ALL CAPS ("VANILLA BEAN ICE CREAM"): soften them; mixed case is left alone.
  return t && t === t.toUpperCase() && /[A-Z]{3}/.test(t)
    ? t.toLowerCase().replace(/(^|[\s(/&-])(\p{L})/gu, (m, sep, c) => sep + c.toUpperCase()).replace(/'S\b/g, "'s")
    : t;
};

// FDC nutrient ids. Branded foods report every amount per 100 g (or 100 ml).
const NUTRIENT_IDS = {
  energyKcal: [1008, 2047, 2048], fat: [1004], saturatedFat: [1258], carbohydrates: [1005], sugars: [2000, 1063],
  fiber: [1079], proteins: [1003],
};
const SODIUM = 1093; // mg -> salt g = sodium g * 2.5

export function nutritionFromFood(food) {
  const byId = new Map();
  for (const n of food.foodNutrients || []) {
    const id = n?.nutrient?.id;
    if (id != null && Number.isFinite(Number(n.amount)) && !byId.has(id)) byId.set(id, Number(n.amount));
  }
  const out = { per: /^ml$/i.test(food.servingSizeUnit || "") ? "100ml" : "100g" };
  let any = false;
  for (const [k, ids] of Object.entries(NUTRIENT_IDS)) {
    const v = ids.map((id) => byId.get(id)).find((x) => x != null);
    out[k] = v != null && v >= 0 && v < 10000 ? Math.round(v * 100) / 100 : null;
    if (out[k] != null) any = true;
  }
  const sodium = byId.get(SODIUM);
  out.salt = sodium != null && sodium >= 0 ? Math.round((sodium / 1000) * 2.5 * 100) / 100 : null;
  if (out.salt != null) any = true;
  return any ? out : null;
}

export function isFrozenDessert(food) {
  if (!FROZEN_DESSERT_CATEGORIES.has(String(food.brandedFoodCategory || ""))) return false;
  const name = String(food.description || "");
  // "Keebler Waffle Cone" and "Cherry Pie" are out; "Ice Cream Cake" and "Cookie Dough Ice Cream Bars" stay.
  return !NOT_A_DESSERT.test(name) || /ice cream|gelato|sorbet|frozen yog/i.test(name) || (!/cone|topping|syrup|sprinkle/i.test(name) && IS_FROZEN_TREAT.test(name) && !/\b(?:pies?|tarts?|pastry|strudel|cobbler)\b/i.test(name));
}

// Store own-label rows FDC couldn't attribute.
const UNBRANDED = /^(?:not a branded item|n\/?a|none|unbranded|generic)$/i;

const PRODUCT_TYPE = /^(?:(?:premium|super premium|light|reduced fat|low fat|non-?dairy|dairy free|frozen|lowfat|nonfat)\s+)*(?:ice cream|ice creams|gelato|sorbet|sherbet|frozen yogurt|frozen dairy dessert|frozen dessert|light ice cream|ice cream bars?|frozen confection|non-?dairy frozen dessert)$/i;
const LEGAL_SUFFIX = /,?\s+(?:inc|llc|ltd|co|corp|corporation|company|l\.?p)\.?$/i;

/**
 * FDC descriptions repeat themselves: "BATCH, ICE CREAM, SALTED CARAMEL, SALTED CARAMEL" or "MINT CHOCOLATE CHIP ICE
 * CREAM, MINT CHOCOLATE CHIP". Drops the brand, repeated parts and parts contained in another, and puts a lone
 * product type last: "Salted Caramel Ice Cream", "Mint Chocolate Chip Ice Cream".
 */
export function cleanFdcName(description, brandNames = []) {
  const brands = brandNames.filter(Boolean).map((b) => b.toLowerCase());
  const parts = [];
  for (const raw of titleCase(description).split(/\s*,\s*/)) {
    const p = raw.trim();
    const low = p.toLowerCase();
    if (!p || brands.includes(low) || parts.some((q) => q.toLowerCase().includes(low))) continue;
    for (let i = parts.length - 1; i >= 0; i--) if (low.includes(parts[i].toLowerCase())) parts.splice(i, 1);
    parts.push(p);
  }
  const types = parts.filter((p) => PRODUCT_TYPE.test(p));
  const rest = parts.filter((p) => !PRODUCT_TYPE.test(p));
  return [...rest, ...types].join(" ").replace(/\s+/g, " ").trim() || titleCase(description);
}

/** One FDC branded food as a crawl record, or null without a brand, name or barcode. */
/** A category's words that may help detectBaseType: "Ice Cream & Frozen Yogurt" -> "ice cream". */
export function usdaCategoryHint(category) {
  return String(category || "").replace(/ice cream\s*(?:&|and)\s*frozen yog(?:h)?urt/i, "ice cream");
}

export function recordFromFood(food) {
  const owner = UNBRANDED.test(String(food.brandOwner || "").trim()) ? "" : titleCase(food.brandOwner);
  const brandName = (UNBRANDED.test(String(food.brandName || "").trim()) ? "" : titleCase(food.brandName)) || owner.replace(LEGAL_SUFFIX, "");
  const productName = cleanFdcName(food.description, [brandName, owner]);
  const barcode = String(food.gtinUpc || "").replace(/\D/g, "");
  if (!brandName || !productName || barcode.length < 8) return null;
  const category = String(food.brandedFoodCategory || "");
  const size = food.packageWeight ? String(food.packageWeight).trim().slice(0, 80) : null;
  const qty = parseQuantity(size);
  const flavour = extractFlavour(productName, { brandNames: [brandName, owner].filter(Boolean) });
  // The category "Ice Cream & Frozen Yogurt" holds both, so it says nothing about which: only the name decides.
  const baseType = detectBaseType(productName, [usdaCategoryHint(category)]);
  const country = food.marketCountry && food.marketCountry !== "United States" ? food.marketCountry : "United States";
  return {
    sourceName: "usda",
    url: `https://fdc.nal.usda.gov/food-details/${food.fdcId}/nutrients`,
    company: owner && owner.toLowerCase() !== brandName.toLowerCase() ? { name: owner } : null,
    brand: { name: brandName, country },
    product: {
      productName,
      barcode,
      matchBarcodeVariants: true,
      secondary: true,
      size,
      sizeMl: parseSizeMl(size),
      ...(qty ? { quantity: qty.quantity, quantityUnit: qty.unit } : {}),
      format: detectFormat(productName, [category], []),
      ingredients: food.ingredients ? String(food.ingredients).replace(/\s+/g, " ").trim() : null,
      countries: [country],
    },
    flavour: flavour ? { ...flavour, baseType } : null,
    nutrition: nutritionFromFood(food),
    raw: null, // bulk source: the FDC id in the URL finds it again
  };
}

// Where releases are kept between runs. FDC's server drops long downloads now and then ("other side closed"), so
// the zip is downloaded to disk once, resuming with a Range request after a drop, and every run reads the local copy.
const RELEASE_DIR = () => process.env.USDA_DIR || path.join(".data", "usda");

/** The release zip on disk, downloading (or finishing) it first. Returns the file path. */
export async function downloadRelease(release, { dir = RELEASE_DIR(), log = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(new URL(release.url).pathname));
  const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const head = await politeStream(release.url, { method: "HEAD" });
  const total = Number(head.headers.get("content-length")) || null;
  if (total && have === total) return file;
  const resume = total && have > 0 && have < total && /bytes/i.test(head.headers.get("accept-ranges") || "");
  log(resume ? `Resuming the download of ${path.basename(file)} at ${Math.round(have / 1048576)} MB.` : `Downloading ${path.basename(file)}${total ? ` (${Math.round(total / 1048576)} MB)` : ""}.`);
  const res = await politeStream(release.url, { headers: resume ? { Range: `bytes=${have}-` } : {} });
  const append = resume && res.status === 206;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file, { flags: append ? "a" : "w" }));
  const size = fs.statSync(file).size;
  if (total && size !== total) throw new Error(`Download of ${path.basename(file)} stopped at ${size} of ${total} bytes; the next run resumes it.`);
  return file;
}

export default {
  name: "usda",
  description: "USDA FoodData Central Branded Foods (public domain): US ice creams and frozen desserts with label ingredients and nutrition",
  async run(ctx) {
    const release = await latestRelease();
    let cursor = ctx.checkpoint || {};
    if (cursor.mode === "done" && cursor.release === release.date) {
      ctx.log(`Already read the ${release.date} release; nothing newer yet.`);
      return false;
    }
    if (cursor.release !== release.date) cursor = { release: release.date, line: 0 };
    else if (cursor.line) ctx.log(`Resuming the ${release.date} release at line ${cursor.line.toLocaleString()}.`);

    const controller = new AbortController();
    const file = await downloadRelease(release, { log: ctx.log });
    const res = { body: Readable.toWeb(fs.createReadStream(file, { signal: controller.signal })) };
    let n = 0;
    try {
      for await (const line of zipLines(res)) {
        n++;
        if (n <= cursor.line) continue;
        if (n % CHECKPOINT_EVERY_LINES === 0) {
          await ctx.saveCheckpoint({ release: release.date, line: n - 1 });
          ctx.progress(`line ${n.toLocaleString()}`);
        }
        if (!CATEGORY_HINT.test(line)) continue;
        let food;
        try {
          food = JSON.parse(line.replace(/,\s*$/, ""));
        } catch {
          continue; // the opening / closing lines of the JSON array
        }
        if (!isFrozenDessert(food)) continue;
        if (!(await ctx.emit(recordFromFood(food)))) {
          await ctx.saveCheckpoint({ release: release.date, line: n });
          return true;
        }
      }
    } finally {
      controller.abort();
    }
    await ctx.saveCheckpoint({ mode: "done", release: release.date });
    ctx.log(`Finished the ${release.date} release.`);
    return false;
  },
};
