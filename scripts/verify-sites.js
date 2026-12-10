// Checks candidate brand websites before they go into a seed list (src/crawler/seeds/*.json).
//   node scripts/verify-sites.js <candidates.json> [--out=report.json]
// <candidates.json>: [{ brand, country, sites: ["https://...", ...], ... }]. Each site's homepage is fetched politely
// (robots.txt, crawl delay, no login pages) and counts as verified when the page names the brand (or the domain
// spells it) AND talks about ice cream / gelato / kulfi / frozen desserts, in English or the local script. The first
// verified site per brand wins. Prints one line per brand; --out writes the full report.
import "../src/env.js";
import { readFileSync, writeFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { politeFetch, CrawlBlockedError } from "../src/crawler/http.js";

// Ice cream in English and in the scripts of the Asian markets this project covers.
export const ICE_TOPIC =
  /ice[- ]?cream|icecream|gelato|kulfi|frozen dessert|sorbet|popsicle|ice[- ]?pop|soft[- ]?serve|froyo|frozen yog|sundae|アイス|冰淇淋|雪糕|冰激凌|아이스크림|빙과|ไอศกรีม|ไอติม|\bkem\b|es krim|eskrim|aiskrim|ais krim|sorbetes|آيس ?كريم|ايس كريم|بوظة|मलाई|आइसक्रीम|कुल्फी/i;

// Parked / for-sale domains often repeat the brand name: never a brand's site.
const PARKED = /domain (?:purchase|for sale|is for sale|name for sale)|buy this domain|this domain (?:may be|is) for sale|parked (?:free|domain)|hugedomains|\bsedo\b|\bdan\.com\b/i;

const squash = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");

/** What a homepage says about a brand: { namesBrand, onTopic, title }. */
export function judgePage(html, { brand, aliases = [], url }) {
  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  const meta = [$('meta[name="description"]').attr("content"), $('meta[property="og:site_name"]').attr("content"), $('meta[property="og:title"]').attr("content")].join(" ");
  const text = `${title} ${meta} ${$("body").text()}`.replace(/\s+/g, " ");
  const host = squash(new URL(url).hostname.replace(/^www\./, "").split(".").slice(0, -1).join(""));
  const names = [brand, ...aliases].map(squash).filter((n) => n.length >= 3);
  const flat = squash(text);
  const namesBrand = names.some((n) => flat.includes(n)) || names.some((n) => n.length >= 4 && host.includes(n));
  const parked = PARKED.test(`${title} ${meta} ${text.slice(0, 3000)}`);
  return { namesBrand: namesBrand && !parked, onTopic: ICE_TOPIC.test(text) && !parked, parked, title: title.slice(0, 120) };
}

export async function verifyCandidate(c, { fetchPage = (u) => politeFetch(u, { retries: 1, timeoutMs: 20000 }) } = {}) {
  const tried = [];
  for (const site of c.sites || []) {
    try {
      const html = await fetchPage(site);
      const j = judgePage(html, { brand: c.brand, aliases: c.aliases || [], url: site });
      tried.push({ site, ...j });
      if (j.namesBrand && (j.onTopic || c.dairy)) return { ...c, website: site, verified: true, title: j.title, tried };
    } catch (err) {
      tried.push({ site, error: err instanceof CrawlBlockedError ? `blocked (${err.reason})` : String(err.message).slice(0, 80) });
    }
  }
  return { ...c, website: null, verified: false, tried };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("verify-sites.js")) {
  const [file] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
  if (!file) {
    console.error("usage: node scripts/verify-sites.js <candidates.json> [--out=report.json]");
    process.exit(1);
  }
  const candidates = JSON.parse(readFileSync(file, "utf8"));
  const report = [];
  for (const c of candidates) {
    const r = await verifyCandidate(c);
    report.push(r);
    const why = r.verified ? `OK  ${r.website}  "${r.title}"` : `--  ${r.tried.map((t) => `${t.site} ${t.error || (t.parked ? "parked domain" : t.namesBrand ? "off-topic" : "brand not named")}`).join(" | ") || "no site to try"}`;
    console.log(`${r.brand.padEnd(26)} ${why}`);
  }
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(`${report.filter((r) => r.verified).length}/${report.length} verified.`);
}
