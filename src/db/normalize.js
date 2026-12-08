// Name normalization: the deduplicator's first line of defence. Everything here is pure (no I/O), so it is
// unit-tested directly. The fuzzy second line (trigram similarity) lives in store.js, in the database.
import { findFlavours } from "../news/analyze.js";
import { FLAVOURS } from "../news/lexicon.js";

export function stripAccents(text) {
  return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Lowercase words with accents, apostrophes and punctuation gone: "Kwality Wall's®" -> ["kwality", "walls"]. */
export function words(text) {
  return stripAccents(text)
    .toLowerCase()
    .replace(/[®™©]/g, " ")
    .replace(/['’`]/g, "") // "wall's" -> "walls", never "wall s"
    .replace(/\b([a-z])\.(?=[a-z]\.)/g, "$1") // "b.v." -> "bv."
    .replace(/&|\+/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

// Legal forms, in any order at the end of a name: "Pvt Ltd", "Private Limited", "B.V.", "S.p.A.".
const LEGAL = new Set([
  "pvt", "private", "ltd", "limited", "inc", "incorporated", "llc", "llp", "corp", "corporation", "co", "company",
  "gmbh", "ag", "kg", "sa", "sas", "sarl", "srl", "spa", "bv", "nv", "plc", "pty", "kk", "oy", "ab", "as", "sl", "cv",
  "group", "holding", "holdings", "pte", "bhd", "sdn", "industries",
]);
// Words that only say what the business does, dropped from the END of a name so "AMUL Ice Cream" and
// "Amul" are one key. Never from the middle or start: "Dairy Day" must not become "day".
const GENERIC_TAIL = new Set([
  "ice", "cream", "creams", "icecream", "icecreams", "frozen", "dessert", "desserts", "foods", "food",
  "products", "india", "and", "the", "brand", "brands", "parlour", "parlor", "creamery",
]);

/**
 * The dedup key for a company or brand: legal forms and generic tails removed, spaces dropped so
 * "Haagen Dazs", "Häagen-Dazs" and "HaagenDazs" collide.
 */
export function normalizeEntityName(name) {
  let w = words(name);
  // "Ice Cream" or "Foods Ltd" names nothing: an empty key tells the store to skip it.
  if (w.every((x) => LEGAL.has(x) || GENERIC_TAIL.has(x) || x === "gelato")) return "";
  if (w[0] === "the" && w.length > 1) w = w.slice(1);
  while (w.length > 1 && (LEGAL.has(w[w.length - 1]) || GENERIC_TAIL.has(w[w.length - 1]))) w = w.slice(0, -1);
  return w.join("");
}

/** A readable display name: whitespace tidied, symbols dropped, SHOUTING turned to Title Case. */
export function tidyName(name) {
  const clean = String(name ?? "").replace(/[®™©]/g, "").replace(/\s+/g, " ").trim();
  const letters = clean.replace(/[^A-Za-z]/g, "");
  // SHOUTING ("AMUL ICE CREAM") and all-lowercase ("sharon's sorbet", common in Open Food Facts) read badly.
  if ((letters.length > 4 && letters === letters.toUpperCase()) || (letters && letters === letters.toLowerCase())) {
    return clean.toLowerCase().replace(/(^|[\s\-/(])([a-z])/g, (m, p, c) => p + c.toUpperCase());
  }
  return clean;
}

// ---------------------------------------------------------------------------------------------------------
// Flavours
// ---------------------------------------------------------------------------------------------------------

const FLAVOUR_SYNONYMS = [
  [/\bchoc\b/g, "chocolate"],
  [/\bn\b/g, "and"], // cookies 'n' cream
  [/\bflavou?r(ed|s)?\b/g, ""],
];

/** The dedup key for a flavour: "Cookies 'n' Cream" and "cookies & cream flavour" -> "cookiesandcream". */
export function normalizeFlavourName(name) {
  let s = words(name).join(" ");
  for (const [re, to] of FLAVOUR_SYNONYMS) s = s.replace(re, to);
  return s.replace(/\s+/g, "");
}

// Words that describe the pack or the category, never the flavour.
const NOT_FLAVOUR = [
  "ice[- ]?creams?", "icecreams?", "frozen desserts?", "frozen confection(?:ery)?", "gelato", "kulfi", "sorbet",
  "frozen yog(?:h)?urt", "non[- ]dairy", "dairy[- ]free", "plant[- ]based", "vegan", "light", "low fat",
  "tubs?", "cones?", "cups?", "bars?", "sticks?", "pints?", "sandwich(?:es)?", "lolly", "lollies", "popsicles?",
  "family pack", "party pack", "multi ?pack", "pack", "box", "mini(?:s|ature)?", "jumbo", "big", "small", "large",
  "premium", "super premium", "the original", "original", "new", "real", "naturals?", "natural", "dessert",
  "crème glacée", "creme glacee", "glace", "glaces", "helados?", "eis", "gelado", "sorvete", "ijs", "roomijs",
  "lody", "jäätelö", "glass", "glace à", "ice",
  // French pack words common in Open Food Facts store brands ("Bac Vanille Cg", "10 Batonnets Chocolat").
  "bac", "batonnets?", "bâtonnets?", "cornets?", "pots?", "buchettes?", "esquimaux", "assortiment(?: de)?",
  "saveurs?", "parfums?", "goût", "gout", "cg", "fois",
  // Claims and diet words that ride along in product names but aren't the flavour.
  "all natural", "reduced fat", "fat free", "non ?fat", "nonfat", "low ?fat", "no sugar added", "sugar free",
  "no added sugar", "lactose free", "gluten free", "organic", "flavou?r(?:ed|s)?", "greek(?: style)?", "light",
  "keto", "high protein", "protein", "recipe", "limited edition", "frozen", "dairy dessert", "artificially", "yog(?:h)?urt",
  // Range and pack names seen in the Neon crawl that were being saved as flavours ("Snack Size", "Quality", "Bio").
  "snack size", "fun size", "premium quality", "quality", "artisan(?:al)?", "bio", "classics?", "sammies", "treats?",
  "petits?", "maxi", "stecchi(?:ni)?", "coni", "vaschetta", "barattolo",
  "eiscreme", "speiseeis", "artisanale?", "artigianale", "artesanal", "mix", "b[uû]ches? glac[ée]es?",
];

// Flavour words in the languages Open Food Facts is mostly written in (French, German, Italian, Spanish, Dutch,
// Portuguese) -> a flavour family. Product names only: the news lexicon stays English, where "cafe" or "citron"
// would mis-tag articles. Patterns run on accent-free lowercase text. Families not in the news lexicon
// (Coconut, Mint, Peach...) are product-only.
const PRODUCT_FLAVOURS = [
  ["Salted Caramel", ["caramel (?:au )?beurre sale", "caramello salato", "gesalzene?s? karamell", "caramelo salado", "salted caramel"]],
  ["Mint Chocolate Chip", ["menthe[- ]chocolat", "menta(?: e)? cioccolato", "minz(?:e)?[- ]schoko"]],
  ["Rum & Raisin", ["rhum[- ]raisins?", "malaga", "rum[- ]?rosinen?", "ron con pasas", "rum[- ]uvetta"]],
  ["Vanilla", ["vanille", "vaniglia", "vainilla", "baunilha", "vanilj[ae]?", "wanili[ao]?", "vanilla"]],
  ["Chocolate", ["chocolat", "cioccolat[oa]", "schoko\\w*", "chocolade", "chocolate", "cacao", "kakao", "czekolad\\w*", "chokolade"]],
  ["Strawberry", ["fraises?", "fragol[ae]", "fresas?", "erdbeer(?:e|en)?", "aardbei(?:en)?", "morangos?"]],
  ["Pista / Pistachio", ["pistaches?", "pistacchio", "pistazien?", "pistachos?", "pistache"]],
  ["Orange / Citrus", ["citron(?:s)?", "limon[ei]?", "limoni", "zitronen?", "citroen", "arancia", "naranja", "mandarine", "lemon", "lime", "orange"]],
  ["Raspberry", ["framboises?", "lampone", "himbeer(?:e|en)?", "frambuesa", "framboos"]],
  ["Coffee", ["cafe", "caffe", "kaffee", "koffie", "moka", "capuccino", "cappuccino"]],
  ["Mango / Alphonso", ["mangues?", "mango"]],
  ["Coconut", ["noix de coco", "coco", "cocco", "kokos(?:nuss)?", "coconut"]],
  ["Caramel", ["caramel", "caramello", "karamell?", "toffee", "dulce de leche"]],
  ["Black Currant", ["cassis", "johannisbeer\\w*", "ribes nero"]],
  ["Pear", ["poires?", "pera", "birnen?", "pear"]],
  ["Mint", ["menthe", "menta", "minze", "mint"]],
  ["Hazelnut / Nutella", ["noisettes?", "nocciol[ae]", "haselnuss", "avellanas?", "gianduja", "praline"]],
  ["Stracciatella", ["stracciatella"]],
  ["Nougat", ["nougat", "nougatine", "torrone", "turron"]],
  ["Crème Brûlée", ["creme brulee", "crema catalana"]],
  ["Cherry", ["cerises?", "amarena", "griottes?", "kirsch", "ciliegi[ae]", "kirschen?", "cereza"]],
  ["Peach", ["peches?", "pesca", "pfirsich", "melocoton", "peach"]],
  ["Apricot", ["abricots?", "albicocca", "aprikosen?", "apricot"]],
  ["Blueberry", ["myrtilles?", "mirtill[oi]", "heidelbeer\\w*", "arandanos?", "blaubeer\\w*"]],
  ["Passion Fruit", ["fruits? de la passion", "maracuja", "passion"]],
  ["Badam / Almond", ["amandes?", "mandorl[ae]", "mandeln?", "almendras?"]],
  ["Banana", ["bananes?", "banane"]],
  ["Pineapple", ["ananas"]],
  ["Berries (mixed)", ["fruits rouges", "frutti di bosco", "waldfr(?:u|ue)chte?", "fruits des bois", "frutos rojos"]],
  ["Neapolitan", ["napolitaine", "neapolitan(?:o)?", "napolitano", "fuerst puckler", "furst[- ]puckler"]],
  ["Apple", ["pommes?", "mela", "apfel", "manzana", "appel", "apple"]],
  ["Melon", ["melons?", "melone", "melon"]],
  ["Chestnut", ["marrons?(?: glaces?)?", "castagn[ae]", "marrone", "kastanien?", "chestnut"]],
  ["Cream / Fior di Latte", ["nata", "panna", "fior di latte", "creme fraiche", "sahne"]],
].map(([family, pats]) => [family, new RegExp(`\\b(?:${pats.join("|")})\\b`, "u")]);
const COMPOUND_FLAVOURS = 3; // the first entries name two things ("caramel beurre salé"): checked before any single word

/** Splits a regex alternation on its top-level "|" only ("erdbeer(?:e|en)?|aardbei" -> 2 parts). */
function topLevelAlternatives(source) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      cur += ch + (source[++i] ?? "");
      continue;
    }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "|" && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

const FAMILY_PATTERNS = new Map(
  PRODUCT_FLAVOURS.map(([family, re]) => [family, topLevelAlternatives(re.source.replace(/^\\b\(\?:|\)\\b$/g, ""))])
);
// The English lexicon's own patterns (news/lexicon.js) count too: "strawberr(?:y|ies)", "choco", "cocoa" ...
for (const [family, pats] of Object.entries(FLAVOURS)) {
  FAMILY_PATTERNS.set(family, [...(FAMILY_PATTERNS.get(family) || []), ...pats.flatMap((p) => topLevelAlternatives(p.replace(/\(\?<[!=][^)]*\)/g, "")))]);
}
/** Every flavour family name the lexicons know. */
export const FLAVOUR_FAMILIES = [...FAMILY_PATTERNS.keys()];

/**
 * Plain search words for a flavour family in every language the lexicon knows, for substring search
 * ("Strawberry" -> strawberry, fraise, fragol, fresa, erdbeer, aardbei, morango). Regex syntax is dropped
 * down to the stem ("erdbeer(?:e|en)?" -> "erdbeer", "schoko\w*" -> "schoko").
 */
export function flavourTerms(family) {
  if (!family) return [];
  const terms = new Set(
    String(family)
      .split(/\s*\/\s*|\s*\(.*?\)\s*/)
      .map((s) => stripAccents(s).toLowerCase().trim())
      .filter((s) => s.length >= 3)
  );
  for (const p of FAMILY_PATTERNS.get(family) || []) {
    const stem = p
      .replace(/\(\?:[^)]*\)[?*]/g, "") // optional groups ("(?:e|en)?", "(?: glaces?)?")
      .replace(/\(\?:([^|)]*)[^)]*\)/g, "$1") // a required group: its first choice ("waldfr(?:u|ue)chte?" -> "waldfrucht")
      .replace(/\[[^\]]*\]\?/g, "") // optional character classes ("fragol[ae]?")
      .replace(/\[([^\]]*)\]/g, (m, cls) => (/[- ]/.test(cls) ? " " : cls[0])) // required: a separator, or its first letter
      .replace(/\\w\*|\\w\+/g, "")
      .replace(/.\?/g, "") // an optional letter ("fraises?" -> "fraise")
      .replace(/[*+]|\\[sb]/g, "")
      .replace(/[\\()]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (stem.length >= 3) terms.add(stem);
  }
  return [...terms];
}

/** The flavour family a product's flavour name belongs to: compound translations, the English lexicon, then the rest. */
export function flavourFamily(name) {
  const text = stripAccents(name).toLowerCase();
  for (const [family, re] of PRODUCT_FLAVOURS.slice(0, COMPOUND_FLAVOURS)) if (re.test(text)) return family;
  const english = findFlavours(name)[0];
  if (english) return english;
  for (const [family, re] of PRODUCT_FLAVOURS.slice(COMPOUND_FLAVOURS)) if (re.test(text)) return family;
  return null;
}
const NOT_FLAVOUR_RE = new RegExp(`\\b(?:${NOT_FLAVOUR.join("|")})\\b`, "giu");
const SIZE_RE = /\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*)?(?:ml|l|ltr|litres?|liters?|g|gm|grams?|kg|oz|fl\.? ?oz|pcs?|pieces?)\b|\b\d+\s*x\b|\bx\s*\d+\b/giu;
const LEADING_FILLER = /^(?:with|and|of|in|au|aux|à la|a la|de|du|des|con|mit|al|alla|di|met|en|le|la|les|il|flavou?r(?:ed)?|-|:)\s+|^l['’]\s*/iu;
// Words that end a product name without being part of the flavour: language / country codes from labels
// ("Mangue Passion Fr"), a dangling link word left by a cut-off name ("Fraise De", "Crema Di", "Vanille Et"),
// the Nordic word for ice cream ("Pistasj Is") and pack abbreviations ("Tk" frozen, "Pt" pint, "Nr").
const TRAILING_NOISE = /\s+(?:fr|de|it|es|en|nl|pt|be|ch|uk|us|gb|la|le|di|et|du|des|au|aux|a|à|y|e|con|mit|und|is|tk|nr)\.?$/iu;

/** True when a name of 2+ words ends in one of those words (what `db:cleanup --step=flavours --trailing` re-derives). */
export function hasTrailingNoise(name) {
  const s = String(name ?? "").trim();
  return s.split(/\s+/).length > 1 && TRAILING_NOISE.test(s);
}

function titleCase(text) {
  return text.replace(/(^|[\s\-/(&])(\p{L})/gu, (m, p, c) => p + c.toUpperCase());
}

/**
 * The flavour named in a product name, or null when the name is only brand + pack words.
 * Not limited to the lexicon: a name it doesn't recognise is still returned, flagged verified: false.
 *   "Amul Belgian Chocolate Ice Cream 500ml Tub", brand "Amul" -> { name: "Belgian Chocolate", family: "Chocolate", verified: true }
 */
export function extractFlavour(productName, { brandNames = [] } = {}) {
  let text = String(productName ?? "").replace(/[®™©]/g, " ");
  if (!text.trim()) return null;

  for (const brand of brandNames.filter(Boolean)) {
    const pattern = stripAccents(brand).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]?").replace(/\s+/g, "\\s*");
    text = stripAccents(text).replace(new RegExp(`(^|\\W)${pattern}(?=\\W|$)`, "giu"), " ");
  }
  text = text.replace(SIZE_RE, " ").replace(/\(\s*\)/g, " ");
  // Pack counts: "6 Caramel Beurre Salé", "Vanille Fruits Rouges*6", "8 Petits ..." name the same flavour.
  text = text.replace(/[*×]\s*\d+\b/gu, " ").replace(/(^|\s)\d+(?=\s|$)/gu, " ");
  // "Cookie Dough Vanilla Ice Cream with Chunks of Chocolate Chip Cookie Dough": the flavour is the head.
  text = text.replace(NOT_FLAVOUR_RE, " ");
  text = text.split(/\s+with\s+|\s+avec\s+|\s+mit\s+|\s+con\s+|\s*[|•–—]\s*|\s+-\s+|,/iu)[0];
  text = text.replace(/[()[\]{}"“”]/g, " ").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) text = text.replace(LEADING_FILLER, "").replace(/\s+(?:and|with|of|&|-)$/i, "").trim();
  for (let i = 0; i < 3 && hasTrailingNoise(text); i++) text = text.replace(TRAILING_NOISE, "").replace(/\s+(?:and|with|of|&|-)$/i, "").trim();

  const key = normalizeFlavourName(text);
  if (key.length < 3 || /^\d+$/.test(key)) return null;
  if (text.split(" ").length > 8) return null; // a sentence, not a flavour name

  const name = titleCase(tidyName(text).toLowerCase()).replace(/\bAnd\b/g, "&").replace(/\bN\b/g, "'n'");
  const family = flavourFamily(name);
  return { name, normalizedName: key, family, verified: family != null };
}

// ---------------------------------------------------------------------------------------------------------
// Product attributes
// ---------------------------------------------------------------------------------------------------------

/** dairy | vegan | gelato | sorbet | kulfi | frozen_yogurt | ice_pop | unknown, from names, tags and labels. */
export function detectBaseType(...texts) {
  // The catch-all category "ice-creams-and-sorbets" says nothing about this product being a sorbet.
  const s = stripAccents(texts.flat().filter(Boolean).join(" "))
    .toLowerCase()
    .replace(/ice[- ]creams?[- ]and[- ]sorbets?/g, "ice cream");
  if (/kulfi/.test(s)) return "kulfi";
  if (/vegan|plant[- ]based|dairy[- ]free|non[- ]dairy|lactose[- ]free.*(?:oat|soy|almond|coconut)|\boat\b|almond milk|coconut milk|soy(?:a)? milk/.test(s)) return "vegan";
  if (/sorbet|sorbetto|sherbet/.test(s)) return "sorbet";
  if (/frozen[- ]yog(?:h)?urt|froyo/.test(s)) return "frozen_yogurt";
  if (/gelato/.test(s)) return "gelato";
  if (/ice[- ]?lolly|ice[- ]?lollies|ice[- ]?pops?|popsicle|water[- ]ice|ice[- ]candy/.test(s)) return "ice_pop";
  if (/ice[- ]?cream|creme[- ]glacee|frozen dessert|\bmilk\b|\bcream\b|dairy/.test(s)) return "dairy";
  return "unknown";
}

/** tub | cone | bar | stick | cup | sandwich | pint | ... from names and category tags; null when unclear. */
export function detectFormat(...texts) {
  const s = stripAccents(texts.flat().filter(Boolean).join(" ")).toLowerCase();
  if (/sandwich/.test(s)) return "sandwich";
  if (/cones?\b|cornet/.test(s)) return "cone";
  if (/\bpints?\b/.test(s)) return "pint";
  if (/\btubs?\b|bricks?\b|family pack|\b(?:[5-9]\d\d|1\d{3})\s?ml\b|\b[12](?:[.,]\d+)?\s?l(?:tr)?\b/.test(s)) return "tub";
  if (/\bcups?\b/.test(s)) return "cup";
  if (/stick|lolly|lollies|popsicle|ice-pops?/.test(s)) return "stick";
  if (/\bbars?\b|choc[- ]?ice/.test(s)) return "bar";
  if (/mochi/.test(s)) return "mochi";
  return null;
}

/** Volume in ml from "500 ml", "1 L", "4 x 100 ml", "16 fl oz"; null for weights or anything unclear. */
export function parseSizeMl(quantity) {
  const s = String(quantity ?? "").toLowerCase().replace(",", ".");
  const m = /(?:(\d+(?:\.\d+)?)\s*x\s*)?(\d+(?:\.\d+)?)\s*(ml|cl|l|ltr|litres?|liters?|fl\.? ?oz)\b/.exec(s);
  if (!m) return null;
  const count = m[1] ? Number(m[1]) : 1;
  const n = Number(m[2]);
  const unit = m[3];
  const ml = unit === "ml" ? n : unit === "cl" ? n * 10 : unit.startsWith("fl") ? n * 29.5735 : n * 1000;
  const total = Math.round(count * ml);
  return total > 0 && total < 100000 ? total : null;
}

/**
 * A pack's net quantity as { quantity, unit } in g or ml ("4 x 100 ml" -> 400 ml, "1.5 L" -> 1500 ml,
 * "16 fl oz" -> 473 ml, "1 pint" -> 473 ml, "500 g" -> 500 g, "14 oz" -> 397 g), or null.
 * Volume wins when a label gives both ("500 ml / 300 g"): ice cream is sold by volume and priced per litre.
 */
export function parseQuantity(text) {
  const s = String(text ?? "").toLowerCase().replace(/(\d),(\d)/g, "$1.$2");
  const ml = parseSizeMl(s);
  if (ml) return { quantity: ml, unit: "ml" };
  const pint = /(?:(\d+(?:\.\d+)?)\s*x\s*)?(\d+(?:\.\d+)?|half|one)?\s*(pints?|quarts?|qt|gallons?|gal)\b/.exec(s);
  if (pint) {
    const count = pint[1] ? Number(pint[1]) : 1;
    const n = pint[2] === "half" ? 0.5 : pint[2] && pint[2] !== "one" ? Number(pint[2]) : 1;
    const per = /^p/.test(pint[3]) ? 473.176 : /^q/.test(pint[3]) ? 946.353 : 3785.41;
    const total = Math.round(count * n * per);
    if (total > 0 && total < 100000) return { quantity: total, unit: "ml" };
  }
  const m = /(?:(\d+(?:\.\d+)?)\s*x\s*)?(\d+(?:\.\d+)?)\s*(kg|g|gr|grams?|gm|oz|lbs?)\b/.exec(s);
  if (!m) return null;
  const count = m[1] ? Number(m[1]) : 1;
  const n = Number(m[2]);
  const g = m[3] === "kg" ? n * 1000 : m[3] === "oz" ? n * 28.3495 : m[3].startsWith("lb") ? n * 453.592 : n;
  const total = Math.round(count * g);
  return total > 0 && total < 100000 ? { quantity: total, unit: "g" } : null;
}

/** Price per kg (for g) or per litre (for ml), rounded to cents; null when either side is missing. */
export function pricePerKgL(price, quantity) {
  const p = Number(price);
  const q = Number(quantity);
  if (!(p > 0) || !(q > 0)) return null;
  return Math.round((p / q) * 1000 * 100) / 100;
}

/**
 * The spellings one barcode may be stored under: GTIN-14 / EAN-13 / UPC-A differ only by leading zeros
 * (USDA "070640012345" is Open Food Facts "0070640012345").
 */
export function barcodeVariants(code) {
  const digits = String(code ?? "").replace(/\D/g, "");
  if (digits.length < 8) return digits ? [digits] : [];
  const core = digits.replace(/^0+/, "");
  const out = new Set([digits]);
  for (const len of [8, 12, 13, 14]) if (core.length <= len) out.add(core.padStart(len, "0"));
  return [...out];
}

// ---------------------------------------------------------------------------------------------------------
// Fuzzy matching
// ---------------------------------------------------------------------------------------------------------

/** Levenshtein distance: insertions, deletions and substitutions to turn a into b. */
export function editDistance(a, b) {
  a = String(a);
  b = String(b);
  if (a === b) return 0;
  if (!a.length || !b.length) return Math.max(a.length, b.length);
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** 1 - edit distance / longer length: "kwalitywalls" vs "kwalitywall" = 0.92, "kwality" vs "kwalitywalls" = 0.58. */
export function nameSimilarity(a, b) {
  const longer = Math.max(String(a).length, String(b).length);
  return longer ? 1 - editDistance(a, b) / longer : 1;
}

/**
 * How the deduplicator treats two normalized keys: "merge" (same entity, a spelling variant),
 * "flag" (suspiciously close: logged for a human, kept apart) or null (unrelated).
 * Merges need isSpellingVariant (below); anything else at least FLAG_AT similar, or one name inside the other, is flagged.
 */
export const FLAG_AT = 0.7;
export const MIN_FUZZY_KEY = 5; // "nic" vs "nice" is too short to judge by letters alone

/**
 * Whether two keys are spelling variants of one name. Short names differ by one letter all the time while
 * being different businesses ("dreyers" / "breyers", "cream" / "creak"), so:
 *   under 10 letters: only a trailing "s" (possessive / plural: "friendlys" / "friendly")
 *   10-11 letters:    one edit; 12+ letters: up to 2 ("baskinrobin" / "baskinrobbins"); never in the first letter
 * and never when the numbers differ ("2024 christmas coma" / "2025 ...") or only the last letter is swapped
 * ("chocoladeletter a" / "... x": a series, not a typo), or when one name just extends the other
 * ("nocciola" / "nocciolata", "cornetto" / "cornettogo": a different product more often than a typo).
 * The Neon crawl's merge log showed what 2 edits at 10 letters merges: "gelatobolo" / "gelatoboy",
 * "hexenherz" / "hexenkerze", "vanilleeis" / "vanilleet".
 */
function isSpellingVariant(a, b) {
  if (a === b + "s" || b === a + "s") return true;
  const longest = Math.max(a.length, b.length);
  if (longest < 10) return false;
  if (a.replace(/\D/g, "") !== b.replace(/\D/g, "")) return false;
  if (a.length === b.length && a.slice(0, -1) === b.slice(0, -1)) return false;
  if (a.startsWith(b) || b.startsWith(a)) return false;
  if (a[0] !== b[0]) return false;
  const distance = editDistance(a, b);
  return distance <= 1 || (distance === 2 && longest >= 12);
}

export function fuzzyVerdict(a, b, { flagContained = true } = {}) {
  if (a.length < MIN_FUZZY_KEY || b.length < MIN_FUZZY_KEY) return { verdict: null, similarity: 0 };
  const similarity = nameSimilarity(a, b);
  if (isSpellingVariant(a, b)) return { verdict: "merge", similarity };
  // "kwality" vs "kwalitywalls": one name inside the other is worth a look, never an automatic merge.
  // (Not for flavours: "Chocolate" inside "Chocolate Mousse" is two flavours, not a likely duplicate.)
  if (similarity >= FLAG_AT || (flagContained && (a.startsWith(b) || b.startsWith(a)))) return { verdict: "flag", similarity };
  return { verdict: null, similarity };
}

// ---------------------------------------------------------------------------------------------------------
// Countries
// ---------------------------------------------------------------------------------------------------------

const COUNTRY_ALIASES = {
  us: "United States", usa: "United States", "united states of america": "United States", america: "United States",
  uk: "United Kingdom", "great britain": "United Kingdom", britain: "United Kingdom", england: "United Kingdom",
  scotland: "United Kingdom", wales: "United Kingdom", uae: "United Arab Emirates", "republic of ireland": "Ireland",
  "people's republic of china": "China", prc: "China", "south korea": "South Korea", "republic of korea": "South Korea",
  "kingdom of the netherlands": "Netherlands", holland: "Netherlands", "russian federation": "Russia",
};

/** One spelling per country across sources: "US", "USA", "United States of America" -> "United States". */
export function normalizeCountry(name) {
  const clean = String(name ?? "").replace(/\[\d+\]/g, "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return COUNTRY_ALIASES[clean.toLowerCase()] || clean.replace(/\b\w/g, (c) => c.toUpperCase());
}
