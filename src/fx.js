// Exchange rates to Indian rupees for the compare view: { base: "INR", date, source, rates: { EUR: 90.6, ... } }
// where rates[c] is how many rupees one unit of `c` buys. The European Central Bank's reference rates (through
// frankfurter.dev, free, no key) are fetched at most once a day and stored in fetch_cache (source "fx"), so every
// comparison says which day's rate it used. Currencies the ECB doesn't quote (VND, AED, SAR, TWD, LKR, PKR ...)
// come from the fixed late-2026 table in provenance.js, marked as such.
import { cached } from "./db/live.js";
import { USD_PER } from "./db/provenance.js";

const DAY = 24 * 60 * 60 * 1000;
export const FX_SOURCE_URL = "https://api.frankfurter.dev/v1/latest?base=INR";
export const STATIC_FX = { date: "2026-11-30", source: "fixed table (late 2026)" };

/** Rupees per unit from the fixed USD table: { EUR: 91.7, ... }. */
export function staticInrRates() {
  return Object.fromEntries(Object.entries(USD_PER).map(([c, usd]) => [c, usd / USD_PER.INR]));
}

async function fetchEcb(fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(FX_SOURCE_URL, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // The API gives units of each currency per rupee; invert to rupees per unit.
    const rates = Object.fromEntries(Object.entries(data.rates || {}).filter(([, v]) => v > 0).map(([c, v]) => [c, 1 / v]));
    return { base: "INR", date: data.date, source: "European Central Bank reference rates (frankfurter.dev)", rates };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The rates to use now: today's stored ECB rates (fetched if older than a day), filled in from the fixed table
 * for currencies the ECB doesn't cover. Never throws: without the network the fixed table is used.
 * Returns { base, date, source, rates, perCurrency: { USD: { rate, date, source } } }.
 */
export async function inrRates({ fetchImpl } = {}) {
  let ecb = null;
  try {
    ecb = await cached("fx", "INR", () => fetchEcb(fetchImpl), { maxAgeMs: DAY });
  } catch (err) {
    console.warn(`[fx] ECB rates unavailable, using the fixed table: ${String(err?.message || err).slice(0, 120)}`);
  }
  return mergeRates(ecb);
}

export function mergeRates(ecb) {
  const fixed = staticInrRates();
  const perCurrency = { INR: { rate: 1, date: ecb?.date || STATIC_FX.date, source: "INR" } };
  for (const [c, rate] of Object.entries(fixed)) if (c !== "INR") perCurrency[c] = { rate, date: STATIC_FX.date, source: STATIC_FX.source };
  for (const [c, rate] of Object.entries(ecb?.rates || {})) perCurrency[c] = { rate, date: ecb.date, source: ecb.source };
  return {
    base: "INR",
    date: ecb?.date || STATIC_FX.date,
    source: ecb?.source || STATIC_FX.source,
    rates: Object.fromEntries(Object.entries(perCurrency).map(([c, v]) => [c, v.rate])),
    perCurrency,
  };
}

/** An amount in `currency` as rupees, or null when the currency has no rate. */
export function toInr(amount, currency, fx) {
  const rate = fx?.rates?.[String(currency || "").toUpperCase()];
  return amount != null && rate ? amount * rate : null;
}
