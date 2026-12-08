// Flavours typed in by hand (review/india_seed_flavours.csv): one row per flavour / pack, each with the page
// it was read from. Rows become ordinary crawl records (source "manual"), so they go through the same
// deduplicating store as everything else and can be re-imported after edits.
import { normalizeFlavourName, flavourFamily, tidyName, parseSizeMl, detectBaseType, detectFormat } from "../db/normalize.js";

export const MANUAL_COLUMNS = ["brand", "flavour", "format", "size", "price", "source_url"];

/** "₹ 1,250.00", "Rs. 60", "60/-" -> 1250 / 60; null when blank; NaN when it isn't a price. */
export function parsePrice(value) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  const n = Number(s.replace(/₹|rs\.?|inr|\/-|,|\s/gi, ""));
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

/**
 * CSV rows -> crawl records. Rows with only a brand (the template's pre-filled lines) are skipped. A row
 * needs a brand, a flavour and the http(s) page it came from; a price must be a number (rupees).
 */
export function manualRecords(rows, { country = "India", currency = "INR" } = {}) {
  const records = [];
  const problems = [];
  let skipped = 0;
  rows.forEach((r, i) => {
    const line = i + 2; // the header is line 1
    const brand = String(r.brand || "").trim();
    const flavour = String(r.flavour || "").trim();
    const rest = ["format", "size", "price", "source_url"].some((k) => String(r[k] || "").trim());
    if (!flavour && !rest) {
      skipped++;
      return;
    }
    const fail = (why) => problems.push(`line ${line} (${brand || "no brand"} / ${flavour || "no flavour"}): ${why}`);
    if (!brand) return fail("brand is empty");
    if (!flavour) return fail("flavour is empty");
    const url = String(r.source_url || "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return fail("source_url must be the http(s) page the flavour was read from");
    const price = parsePrice(r.price);
    if (Number.isNaN(price)) return fail(`price "${r.price}" isn't a number`);
    const size = String(r.size || "").trim() || null;
    const format = String(r.format || "").trim().toLowerCase() || detectFormat(flavour, size || "") || null;
    const name = tidyName(flavour);
    const family = flavourFamily(name);
    records.push({
      sourceName: "manual",
      url,
      raw: { ...r, line },
      brand: { name: brand, country },
      flavour: { name, normalizedName: normalizeFlavourName(name), family, verified: family != null, baseType: detectBaseType(name, format) },
      product: {
        productName: format ? `${name} ${format.replace(/\b\w/, (c) => c.toUpperCase())}` : name,
        format,
        size,
        sizeMl: parseSizeMl(size),
        price,
        currency: price != null ? currency : null,
        countries: [country],
      },
    });
  });
  return { records, problems, skipped };
}
