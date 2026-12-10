// Data trust: how each row was extracted, the plausibility rules it must meet, and the confidence the open export
// and the ML export filter on. Pure functions: the store, the audit scripts and the tests share them.
//
// extraction (weakest to strongest):
//   llm        a language model read the page (live-scan, discovery): kept only with page evidence (src/grounding.js)
//   regex      our own text parsing: a flavour name cut out of a product name, a label split into ingredients
//   manual     typed by hand (seed lists, review/*.csv imports)
//   structured a page's own machine-readable data: JSON-LD, Shopify feeds, tables, infoboxes (brandsites, wikipedia)
//   api        a source's published dataset or API, field for field (Open Food Facts, USDA, Open Prices, Wikidata)

export const EXTRACTIONS = ["api", "structured", "manual", "regex", "llm"];
export const EXTRACTION_RANK = { llm: 0, regex: 1, manual: 2, structured: 2, api: 3 };

const BY_SOURCE = {
  openfoodfacts: "api",
  "openfoodfacts-india": "api",
  "openfoodfacts-backfill": "api",
  usda: "api",
  openprices: "api",
  wikidata: "api",
  wikipedia: "structured",
  brandsites: "structured",
  "brandsites-asia": "structured",
  seeds: "manual",
  manual: "manual",
  "live-scan": "llm",
  discovery: "llm",
  "company-site": "llm",
};

/** How a source's rows were extracted; unknown sources count as llm (the weakest) until classified. */
export function extractionFor(sourceName) {
  return BY_SOURCE[sourceName] ?? "llm";
}

/** Ingredient rows: the source's own parse keeps its method; label text split here is regex (llm stays llm). */
export function ingredientExtraction(sourceName, { sourceParsed = false } = {}) {
  const e = extractionFor(sourceName);
  if (e === "llm") return "llm";
  return sourceParsed ? e : "regex";
}

/** A flavour name is cut out of a product name (regex) unless a model named it. */
export function flavourExtraction(sourceName) {
  const e = extractionFor(sourceName);
  return e === "llm" ? "llm" : e === "manual" ? "manual" : "regex";
}

export const weakest = (a, b) => (a == null ? b : b == null ? a : EXTRACTION_RANK[a] <= EXTRACTION_RANK[b] ? a : b);
export const strongest = (a, b) => (a == null ? b : b == null ? a : EXTRACTION_RANK[a] >= EXTRACTION_RANK[b] ? a : b);

// ---------------------------------------------------------------------------------------------------------
// Plausibility
// ---------------------------------------------------------------------------------------------------------

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Nutrition per 100 g / ml. Flags:
 *   nutrient_out_of_range  a value below 0 or above what 100 g can hold (100 g of a nutrient, 900 kcal)
 *   macros_over_100        fat + carbohydrates + protein + fibre + salt above 105 g
 *   sugars_gt_carbs / satfat_gt_fat
 *   kcal_mismatch          energy more than 15% (and 10 kcal) away from 4×protein + 4×carbs + 9×fat
 */
export function nutritionFlags(n) {
  const v = {
    kcal: num(n.energyKcal ?? n.energy_kcal), fat: num(n.fat), sat: num(n.saturatedFat ?? n.saturated_fat),
    carbs: num(n.carbohydrates), sugars: num(n.sugars), fiber: num(n.fiber), protein: num(n.proteins), salt: num(n.salt),
  };
  const flags = new Set();
  for (const [k, x] of Object.entries(v)) {
    if (x == null) continue;
    if (x < 0 || (k === "kcal" ? x > 900 : x > 100)) flags.add("nutrient_out_of_range");
  }
  const mass = ["fat", "carbs", "protein", "fiber", "salt"].map((k) => v[k] ?? 0).reduce((a, b) => a + b, 0);
  if (mass > 105) flags.add("macros_over_100");
  if (v.sugars != null && v.carbs != null && v.sugars > v.carbs + 1) flags.add("sugars_gt_carbs");
  if (v.sat != null && v.fat != null && v.sat > v.fat + 1) flags.add("satfat_gt_fat");
  if (v.kcal != null && v.fat != null && v.carbs != null && v.protein != null) {
    const est = 4 * v.protein + 4 * v.carbs + 9 * v.fat;
    const diff = Math.abs(v.kcal - est);
    if (diff > 10 && diff > 0.15 * Math.max(v.kcal, est)) flags.add("kcal_mismatch");
  }
  return [...flags].sort();
}

/** Ingredient percentages of one product: [{ percent, percentKind }]. Declared and estimated sums are checked apart. */
export function ingredientPercentFlags(rows) {
  const sum = (kind) => rows.filter((r) => r.percent != null && (r.percentKind ?? r.percent_kind) === kind).reduce((a, r) => a + Number(r.percent), 0);
  const flags = [];
  if (sum("declared") > 100.5) flags.push("ingredient_pct_over_100");
  if (sum("estimated") > 100.5) flags.push("ingredient_pct_over_100_estimated");
  return flags;
}

// Rough US-dollar value of each currency (late 2026), only to put prices on one scale for the sanity range.
export const USD_PER = {
  USD: 1, EUR: 1.1, GBP: 1.3, CHF: 1.15, CAD: 0.73, AUD: 0.66, NZD: 0.6, INR: 0.012, JPY: 0.0067, KRW: 0.00072, CNY: 0.14,
  SGD: 0.75, THB: 0.029, IDR: 0.000062, MYR: 0.22, PHP: 0.017, VND: 0.000039, AED: 0.27, SAR: 0.27, HKD: 0.13, TWD: 0.031,
  LKR: 0.0033, PKR: 0.0036, SEK: 0.095, NOK: 0.093, DKK: 0.15, PLN: 0.25, CZK: 0.044, HUF: 0.0027, RON: 0.22, BGN: 0.56,
  TRY: 0.03, MXN: 0.055, BRL: 0.18, ZAR: 0.055, ILS: 0.27, RUB: 0.011, UAH: 0.024, CLP: 0.0011, COP: 0.00025, BOB: 0.145,
  MAD: 0.1, EGP: 0.02, ISK: 0.0072, RSD: 0.0094, ARS: 0.001, PEN: 0.27, KZT: 0.002, QAR: 0.27, KWD: 3.25, BHD: 2.65, OMR: 2.6,
};
// Ice cream per 100 g or 100 ml, in USD: a supermarket multipack at the bottom, a gelato parlour scoop at the top.
export const PRICE_PER_100_USD = { min: 0.05, max: 15 };

/** price per 100 g / ml in USD, or null when the currency or quantity is unknown. */
export function pricePer100Usd(price, currency, quantity) {
  const rate = USD_PER[String(currency || "").toUpperCase()];
  const p = num(price);
  const q = num(quantity);
  if (!rate || p == null || !(q > 0)) return null;
  return (p * rate * 100) / q;
}

/** Size / quantity rules: unit g or ml, between 5 and 20,000 (a single cone to a 20 L catering tub). */
export function sizeFlags({ sizeMl, quantity, unit }) {
  const flags = [];
  const ml = num(sizeMl);
  const q = num(quantity);
  if (ml != null && (ml < 5 || ml > 20000)) flags.push("size_invalid");
  if (q != null && (q < 5 || q > 20000 || !["g", "ml"].includes(unit))) flags.push("size_invalid");
  return [...new Set(flags)];
}

export function priceFlags({ price, currency, quantity }) {
  const usd = pricePer100Usd(price, currency, quantity);
  return usd != null && (usd < PRICE_PER_100_USD.min || usd > PRICE_PER_100_USD.max) ? ["price_out_of_range"] : [];
}

// ---------------------------------------------------------------------------------------------------------
// Confidence
// ---------------------------------------------------------------------------------------------------------

const HARD = new Set(["size_invalid", "nutrient_out_of_range", "macros_over_100"]);
export const OCR_FLAG_BELOW = 0.75; // = ingredients.js QUALITY_FLAG

/**
 * high   api / structured / manual, status ok, no plausibility flag, ingredient text not OCR-flagged
 * medium regex, grounded llm, OCR-flagged ingredients, or a soft flag (price range, % sums, kcal)
 * low    unverified, llm without evidence, or a hard flag (impossible size or nutrient values)
 */
export function productConfidence({ extraction, status, evidence, qualityFlags = [], ingredientsQuality = null }) {
  const flags = qualityFlags || [];
  if (status === "unverified" || (extraction === "llm" && !evidence) || flags.some((f) => HARD.has(f))) return "low";
  if (extraction === "llm" || extraction === "regex" || flags.length || (ingredientsQuality != null && ingredientsQuality < OCR_FLAG_BELOW)) return "medium";
  return "high";
}

/** Nutrition, price and ingredient rows: their own method and flags; estimated percentages are never "high". */
export function rowConfidence({ extraction, qualityFlags = [], percentKind = null, productConfidence: pc = null }) {
  const flags = qualityFlags || [];
  if (extraction === "llm" || pc === "low" || flags.some((f) => HARD.has(f))) return "low";
  if (extraction === "regex" || percentKind === "estimated" || flags.length || pc === "medium") return "medium";
  return "high";
}
