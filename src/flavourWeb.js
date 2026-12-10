// Flavour web search: when the database has no (or few) products for a flavour such as "sitaphal" or "gulkand",
// find brands that sell it. Tavily finds candidate pages; Gemini only picks from those results by number (so every
// page comes from a real search result) and names the brand; the caller then reads each picked page with the same
// scanner and grounding check as a brand scan (src/db/live.js scanAndStore), so only rows whose name, price and size
// appear on the page are shown.
import { generateWithFallback } from "./gemini.js";
import { tavilySearch, EXCLUDED_DOMAINS, NOT_A_BRAND_SITE, FREE_HOSTING, BrandSearchError } from "./brandSearch.js";

export const MAX_FLAVOUR_SITES = 3;
const MAX_RESULTS = 12;

/** A result page a brand could own: http(s), not a marketplace, directory, social site or free host. */
export function brandPageUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (NOT_A_BRAND_SITE.test(u.hostname) || FREE_HOSTING.test(u.hostname)) return null;
    if (EXCLUDED_DOMAINS.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`))) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

/** The words of the flavour that a candidate's title or snippet must contain ("sitaphal" -> ["sitaphal"]). */
export function flavourWords(flavour) {
  return String(flavour)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !["ice", "cream", "the", "and", "with", "flavour", "flavor", "kulfi", "gelato"].includes(w));
}

/** Search results -> candidate pages that mention the flavour, one per site, in result order. */
export function flavourCandidates(results, flavour) {
  const words = flavourWords(flavour);
  const seenHosts = new Set();
  const out = [];
  for (const r of results || []) {
    const url = brandPageUrl(r.url);
    if (!url) continue;
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (seenHosts.has(host)) continue;
    const text = `${r.title || ""} ${r.content || ""} ${url}`.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
    if (words.length && !words.some((w) => text.includes(w))) continue;
    seenHosts.add(host);
    out.push({ url, title: String(r.title || "").slice(0, 160), snippet: String(r.content || "").slice(0, 300) });
  }
  return out;
}

async function pickBrandPages(flavour, candidates) {
  const list = candidates.map((c, i) => `${i + 1}. ${c.url} | ${c.title} | ${c.snippet}`).join("\n");
  const prompt = `These search results are for ice cream brands that sell the flavour "${flavour}".

CANDIDATES:
${list}

Reply with ONLY JSON: {"picks": [{"index": number, "brand": string}]}
- Pick up to ${MAX_FLAVOUR_SITES} candidates that are an ice cream, gelato, kulfi or frozen dessert BRAND's OWN website (its menu, flavours or products page), where the snippet suggests the brand sells "${flavour}". Prefer the page that lists flavours or products.
- brand: the brand's proper name as written on the page title or snippet.
- Never pick recipes, blogs, news, reviews, listicles, directories, marketplaces, delivery apps or franchise-enquiry pages. If none qualify, reply {"picks": []}.`;
  const { response } = await generateWithFallback({ contents: prompt, config: { responseMimeType: "application/json", temperature: 0 } });
  const data = JSON.parse(response.text);
  const seen = new Set();
  return (Array.isArray(data.picks) ? data.picks : [])
    .filter((p) => Number.isInteger(p?.index) && p.index >= 1 && p.index <= candidates.length && typeof p.brand === "string" && p.brand.trim())
    .filter((p) => !seen.has(p.index) && seen.add(p.index))
    .slice(0, MAX_FLAVOUR_SITES)
    .map((p) => ({ brand: p.brand.trim().slice(0, 80), url: candidates[p.index - 1].url }));
}

/**
 * Finds up to MAX_FLAVOUR_SITES brand pages for a flavour: { query, candidates, picks: [{ brand, url }] }.
 * `search` and `pick` are injectable for tests.
 */
export async function findFlavourBrandPages(flavour, { country = null, search = tavilySearch, pick = pickBrandPages } = {}) {
  const name = String(flavour || "").trim().slice(0, 60);
  if (name.length < 3) throw new BrandSearchError("Type a flavour name (3 characters or more).");
  if (!process.env.TAVILY_API_KEY && search === tavilySearch) throw new BrandSearchError("Web search isn't set up on this deployment (no TAVILY_API_KEY).", 503);
  const query = `"${name}" ice cream flavour brand${country ? ` ${String(country).slice(0, 40)}` : ""}`;
  const results = await search({ query, max_results: MAX_RESULTS, exclude_domains: EXCLUDED_DOMAINS });
  const candidates = flavourCandidates(results, name);
  const picks = candidates.length ? await pick(name, candidates) : [];
  return { query, candidates: candidates.length, picks };
}
