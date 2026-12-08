// Ingredient lists: parsing label text into ranked ingredients (with declared percentages), and a quality score
// that spots OCR debris in Open Food Facts' ingredient text ("musi zer", "Arial (Butterscotch)", "iscuit").
import { stripAccents } from "./normalize.js";

export const MAX_INGREDIENTS = 40;

// ---------------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------------

// "Ingredients:", "Zutaten:", "Ingrédients :" ... and "Contains 2% or less of:" style lead-ins.
const LEAD_IN = /^\s*(?:ingredients?|ingr[eé]dients?|zutaten|ingredienti|ingredientes|ingrediënten|ingredienser|sk[lł]adniki|složení)\s*[:：-]\s*/iu;
const LESS_THAN = /^(?:and\s+)?(?:contains\s+)?(?:\d+(?:[.,]\d+)?\s*%\s*or\s+less\s+of\s*:?|less\s+than\s+\d+(?:[.,]\d+)?\s*%\s*of\s*:?)\s*/i;
const PERCENT = /(\d+(?:[.,]\d+)?)\s*%/;

/** Splits on commas / semicolons that are not inside brackets. */
export function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of String(text)) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === "," || ch === ";" || ch === "•" || ch === "·")) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** The key one ingredient is stored under: lowercase, no accents, no percentages, no bracketed detail. */
export function normalizeIngredient(name) {
  return stripAccents(String(name ?? ""))
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\d+(?:[.,]\d+)?\s*%/g, " ")
    .replace(/[*_†‡]+/g, " ")
    .replace(/[^\p{L}\p{N}\s'-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Applies `fn` to the parts of `s` outside brackets only. */
function outsideBrackets(s, fn) {
  return String(s).replace(/([^([]+)|(\([^)]*\)|\[[^\]]*\])/g, (m, outside) => (outside ? fn(outside) : m));
}

const tidy = (s) =>
  String(s)
    .replace(/^[\s.:;*_-]+|[\s.:;*_-]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Label text -> [{ rank, name, key, percent, percentKind }]. A percentage printed next to an ingredient
 * ("cocoa (12%)", "12% cocoa") is declared; bracketed sub-ingredients stay part of their parent.
 */
export function parseIngredientText(text) {
  let body = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!body) return [];
  body = body.replace(LEAD_IN, "").replace(/\.\s*$/, "");
  const out = [];
  for (let part of splitTopLevel(body)) {
    part = part.replace(LESS_THAN, "");
    // Percent on the top level only ("milk chocolate 10% (sugar, cocoa 30%)" -> 10).
    const topLevel = part.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
    const inBrackets = /^[^(]*\(\s*(\d+(?:[.,]\d+)?)\s*%\s*\)/.exec(part);
    const m = PERCENT.exec(topLevel) || inBrackets;
    const percent = m ? Number(m[1].replace(",", ".")) : null;
    const name = tidy(outsideBrackets(part.replace(/\(\s*\d+(?:[.,]\d+)?\s*%\s*\)/g, ""), (s) => s.replace(PERCENT, "")));
    const key = normalizeIngredient(name);
    if (!key || key.length > 120) continue;
    out.push({ rank: out.length + 1, name: name.slice(0, 200), key, percent: percent != null && percent <= 100 ? percent : null, percentKind: percent != null && percent <= 100 ? "declared" : null });
    if (out.length >= MAX_INGREDIENTS) break;
  }
  return out;
}

/**
 * Open Food Facts' parsed ingredients (top level) -> the same shape. `percent` is what the label printed
 * (declared); otherwise Open Food Facts' `percent_estimate` with its min / max bounds (estimated).
 */
export function offIngredients(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const i of list) {
    const name = tidy(i?.text ?? "");
    const key = normalizeIngredient(name);
    if (!key) continue;
    const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
    const declared = num(i.percent);
    const estimate = num(i.percent_estimate);
    out.push({
      rank: out.length + 1,
      name: name.slice(0, 200),
      key,
      taxonomyId: typeof i.id === "string" ? i.id.slice(0, 120) : null,
      percent: declared ?? estimate,
      percentMin: num(i.percent_min),
      percentMax: num(i.percent_max),
      percentKind: declared != null ? "declared" : estimate != null ? "estimated" : null,
    });
    if (out.length >= MAX_INGREDIENTS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Quality
// ---------------------------------------------------------------------------------------------------------

// Font names leak into OCR'd label text from the artwork files ("Arial (Butterscotch)").
const FONT_NAMES = new Set(["arial", "helvetica", "calibri", "verdana", "tahoma", "garamond", "futura", "myriad", "frutiger", "univers", "gotham", "roboto", "cambria", "georgia", "impact", "consolas", "courier"]);
const OK_SHORT = new Set(["a", "à", "e", "é", "è", "i", "o", "u", "y", "ó", "á", "å", "ä", "ö", "s", "z", "w", "v", "g", "l", "c"]);
const LATIN_WORD = /^[a-zÀ-ɏ]+$/;
const VOWEL = /[aeiouyàáâãäåæèéêëìíîïòóôõöøùúûüýÿœ]/;
const MIXED_CASE = /\p{Ll}\p{Lu}\p{Ll}/u; // "sUgar"; "McFlurry" passes (two lowercase after the capital), see below
const JUNK_CHARS = /[|~^\\{}<>@#=$�]/g;

/** Every way to delete one character from a word (SymSpell's distance-1 index). */
function deletes(word) {
  const out = [];
  for (let i = 0; i < word.length; i++) out.push(word.slice(0, i) + word.slice(i + 1));
  return out;
}

/**
 * A vocabulary of ingredient words built from many labels: { freq: Map(word -> labels it appears on), near:
 * Map(one-letter-deleted form -> frequent word) }. A word seen on one label only, one letter away from a common
 * word ("iscuit" / "biscuit", "sugsr" / "sugar"), is OCR damage.
 */
export function buildVocabulary(texts, { minFrequent = 20 } = {}) {
  const freq = new Map();
  for (const t of texts) {
    for (const w of new Set(wordsOf(t))) freq.set(w, (freq.get(w) || 0) + 1);
  }
  const near = new Map();
  for (const [w, n] of freq) {
    if (n < minFrequent || w.length < 4) continue;
    near.set(w, w);
    for (const d of deletes(w)) if (!near.has(d)) near.set(d, w);
  }
  return { freq, near, minFrequent };
}

export function wordsOf(text) {
  return (String(text ?? "").normalize("NFC").match(/[\p{L}\p{N}]+/gu) || []).map((w) => w.toLowerCase());
}

/**
 * 0..1, how much `text` reads like a real ingredient list. Counts suspicious words (font names, letters and
 * digits mixed, vowel-less runs, stray single letters, rare near-misses of common words when a vocabulary is
 * given) and junk characters. Below QUALITY_FLAG the UI warns that the text may be garbled.
 */
export function ingredientsQuality(text, { vocab = null, explain = null } = {}) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const tokens = raw.normalize("NFC").match(/[\p{L}\p{N}]+/gu) || [];
  if (!tokens.length) return 0;
  let bad = 0;
  let cap = 1;
  const flag = (w, weight, why) => {
    bad += weight;
    explain?.push(`${w}: ${why}`);
  };
  for (const original of tokens) {
    const w = original.toLowerCase();
    if (FONT_NAMES.has(w)) {
      cap = Math.min(cap, 0.4); // never part of a real ingredient list: the label artwork leaked in
      flag(w, 1, "font name");
    } else if (/^\d+$/.test(w) || /^(?:e|ins|sin|ss)\d{3,4}[a-z]?$/.test(w) || /^(?:b|d|k)\d{1,2}$/.test(w)) continue; // numbers, additive codes, vitamins
    else if (/\p{L}\d|\d\p{L}{2,}/u.test(w) && !/^\d+(?:[.,]\d+)?(?:g|mg|kg|ml|cl|l|kcal|kj)$/.test(w)) flag(w, 1, "letters and digits mixed");
    else if (LATIN_WORD.test(w) && w.length >= 4 && !VOWEL.test(w)) flag(w, 1, "no vowels");
    else if (w.length === 1 && LATIN_WORD.test(w) && !OK_SHORT.has(w)) flag(w, 0.5, "stray letter");
    else if (MIXED_CASE.test(original) && !/^(?:Mc|Mac|De|Di|La|Le)\p{Lu}/u.test(original) && original !== original.toUpperCase()) flag(w, 0.5, "mixed case");
    else if (vocab && w.length >= 4 && LATIN_WORD.test(w) && (vocab.freq.get(w) || 0) <= 1) {
      const target = vocab.near.get(w) || deletes(w).map((d) => vocab.near.get(d)).find(Boolean);
      if (target && target !== w) flag(w, 1.5, `near miss of "${target}"`);
      else flag(w, 0.15, "rare word");
    }
  }
  const junk = (raw.match(JUNK_CHARS) || []).length / raw.length;
  if (junk) explain?.push(`junk characters: ${(junk * 100).toFixed(1)}%`);
  const score = Math.min(cap, 1 - (bad / tokens.length) * 4 - junk * 15);
  return Math.round(Math.max(0, Math.min(1, score)) * 100) / 100;
}

/** Below this the UI flags the ingredient text as possibly garbled. */
export const QUALITY_FLAG = 0.75;

// How much each source is trusted for ingredient text when two disagree, on top of the quality score: the
// brand's own label beats a government database, which beats crowd-sourced OCR.
export const INGREDIENT_SOURCE_PRIORITY = { manual: 0.2, brandsites: 0.2, usda: 0.1, openfoodfacts: 0 };
