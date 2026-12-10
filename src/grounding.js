// Grounding check for rows a language model extracted: the flavour name, the price and the size must all appear in
// the text of one page the model read (or a fresh copy of it), after normalising case, accents, spacing and
// ₹ / Rs / INR, and the price and size must sit near the name (within NEAR characters: a menu row, a product card,
// a product page's header). The matching snippet is kept as evidence; a row that fails is stored as status
// "unverified" and is hidden from the site by default.

const STOP = new Set(["ice", "cream", "icecream", "gelato", "the", "and", "with", "of", "a", "an", "flavour", "flavor", "tub", "cup", "cone", "bar", "pack", "ml", "l"]);
const NEAR = 400;
const LETTER_OR_DIGIT = "\\p{L}\\p{N}";

/** Lower case, no accents, one space, "rs." / "inr" / "rs" written as ₹, "&" as "and". */
export function normalizeForMatch(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/&amp;|&/g, " and ")
    .replace(/\b(?:rs\.?|inr)\s*/g, "₹")
    .replace(/₹\s+/g, "₹")
    .replace(/[^\p{L}\p{N}₹$€£¥.,%\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (w, flags = "u") => new RegExp(`(?<![${LETTER_OR_DIGIT}])${escape(w)}(?![${LETTER_OR_DIGIT}])`, flags);

/** Every position of the name: the whole name, or else all its meaningful words within 80 characters. */
export function findNameAll(name, text) {
  const n = normalizeForMatch(name).replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
  if (n.length < 2) return [];
  const flat = text.replace(/[.,]/g, " ");
  const whole = [...flat.matchAll(wordRe(n, "gu"))].map((m) => m.index);
  if (whole.length) return whole;
  const words = n.split(" ").filter((w) => w.length >= 2 && !STOP.has(w));
  if (!words.length) return [];
  const found = [];
  for (const m of flat.matchAll(wordRe(words[0], "gu"))) {
    const window = flat.slice(Math.max(0, m.index - 80), m.index + 80);
    if (words.every((w) => wordRe(w).test(window))) found.push(m.index);
  }
  return found;
}

export const findName = (name, text) => findNameAll(name, text)[0] ?? -1;

/** The ways a page may print a price: 249, 249.00, 6.5, 6.50, 6,50, 1,200, 1.200, 1 200, 735.000. */
export function priceForms(price) {
  const v = Number(price);
  if (!(v > 0)) return [];
  const forms = new Set([String(v), v.toFixed(2)]);
  if (Number.isInteger(v)) {
    forms.add(`${v}.0`);
    if (v >= 1000) {
      const grouped = String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      forms.add(grouped);
      forms.add(grouped.replace(/,/g, "."));
      forms.add(grouped.replace(/,/g, " "));
    }
  } else {
    forms.add(v.toFixed(2).replace(".", ","));
  }
  return [...forms];
}

export function hasPrice(price, text) {
  return priceForms(price).some((f) => new RegExp(`(?<![\\d.,])${escape(f)}(?!\\d|[.,]\\d)`).test(text));
}

/** "500 ml", "500ml", "0.5 l", ".5 l", "1 litre", "1 ltr", or the size label itself ("Hộp lớn", "family pack"). */
export function hasSize({ sizeMl, sizeLabel }, text) {
  const ml = Number(sizeMl);
  if (ml > 0) {
    const forms = [`${ml} ?ml`, `${ml} ?millilit(?:re|er)s?`];
    if (ml >= 100) {
      const l = String(ml / 1000);
      const unit = " ?(?:l|ltr|lt|litres?|liters?)";
      forms.push(escape(l) + unit, escape(l.replace(".", ",")) + unit);
      if (l.startsWith("0.")) forms.push(escape(l.slice(1)) + unit);
    }
    if (forms.some((f) => new RegExp(`(?<![\\d.,])${f}(?![\\p{L}])`, "u").test(text))) return true;
  }
  const label = normalizeForMatch(sizeLabel);
  return label.length >= 2 && text.includes(label);
}

/**
 * row: { name, price, sizeMl, sizeLabel }; pages: [{ url, text }] or preparePages(...).
 * Returns { ok, checks: { name, price, size }, url, evidence }. A check with nothing to check (no price, no size)
 * passes (null); the name must be found, and the price and size near it on the same page.
 */
export function groundRow(row, pages) {
  const wantPrice = Number(row.price) > 0;
  const wantSize = Number(row.sizeMl) > 0 || normalizeForMatch(row.sizeLabel).length >= 2;
  const complete = (b) => b && b.ok && (b.checks.price ?? true) && (b.checks.size ?? true);
  let best = null;
  for (const page of pages || []) {
    const text = page.norm ?? normalizeForMatch(page.text);
    for (const at of findNameAll(row.name, text).slice(0, 50)) {
      const near = text.slice(Math.max(0, at - NEAR), at + NEAR);
      const checks = { name: true, price: wantPrice ? hasPrice(row.price, near) : null, size: wantSize ? hasSize(row, near) : null };
      const ok = checks.price !== false && checks.size !== false;
      const score = (checks.price ? 1 : 0) + (checks.size ? 1 : 0) + (ok ? 10 : 0);
      if (!best || score > best.score) {
        const snippet = text.slice(Math.max(0, at - 60), at + 160).trim();
        best = { ok, checks, url: page.url, evidence: `${page.url} … ${snippet} …`, score };
      }
      if (complete(best)) break;
    }
    if (complete(best)) break;
  }
  if (!best) return { ok: false, checks: { name: false, price: wantPrice ? false : null, size: wantSize ? false : null }, url: null, evidence: null };
  const { score, ...out } = best;
  return out;
}

/** Normalise each page once (pages are matched many times). */
export const preparePages = (pages) => (pages || []).map((p) => ({ url: p.url, norm: normalizeForMatch(p.text) }));
