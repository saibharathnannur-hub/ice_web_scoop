// Small unit checks:  node test/unit.mjs
import assert from "node:assert/strict";
import { parseBatchResponse, buildBatchBody, parseRobots, robotsAllows, extractArticle } from "../src/news/fullText.js";
import { canonicalUrl } from "../src/news/analyze.js";
import { bingRealUrl, stripPublisherSuffix } from "../src/news/feeds.js";
import { buildSources } from "../src/news/sources.js";

// Real batchexecute answer shape captured from news.google.com (19 Sep 2026)
const sample = `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"https://thefederal.com/category/business/reliance-bombay-creamery-cold-chain-icecream-256848\\",1]",null,null,null,"generic"],["di",26],["af.httprm",26,"-25",1]]`;
assert.equal(parseBatchResponse(sample), "https://thefederal.com/category/business/reliance-bombay-creamery-cold-chain-icecream-256848");
assert.equal(parseBatchResponse("garbage"), null);
assert.ok(decodeURIComponent(buildBatchBody("CBMiabc", 123, "sig")).includes("garturlreq"));

const rules = parseRobots("User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nAllow: /private/ok\nDisallow: /*.pdf$");
assert.equal(robotsAllows(rules, "/news/story"), true);
assert.equal(robotsAllows(rules, "/private/x"), false);
assert.equal(robotsAllows(rules, "/private/ok/1"), true);
assert.equal(robotsAllows(rules, "/files/a.pdf"), false);

assert.equal(canonicalUrl("https://www.example.com/a/b/amp/?utm_source=x&id=2"), "example.com/a/b?id=2");
assert.equal(bingRealUrl("http://www.bing.com/news/apiclick.aspx?ref=FexRss&url=https%3a%2f%2fx.in%2fa&c=1"), "https://x.in/a");
assert.equal(stripPublisherSuffix("Big scoop - The Hindu", "The Hindu"), "Big scoop");

const art = extractArticle(`<html><head><meta property="og:description" content="A kulfi story"></head><body><nav>menu</nav><article><p>${"Kulfi is back in fashion across Mumbai this season. ".repeat(3)}</p><p>short</p></article></body></html>`);
assert.ok(art.text.startsWith("Kulfi is back"));
assert.equal(art.description, "A kulfi story");

assert.equal(buildSources("", { region: "india" }).every((s) => s.edition === "IN"), true);
assert.ok(buildSources("pistachio", {}).some((s) => decodeURIComponent(s.url).includes('pistachio ("ice cream" OR gelato')));
assert.ok(buildSources("gelato", {}).every((s) => !decodeURIComponent(s.url).includes('OR gelato OR kulfi')));

// Spend caps (src/quota.js): calls stop at the day's cap, a refused call is not counted, a new day starts fresh.
{
  const { spend, usage, setQuotaDb, QuotaError, capsFor } = await import("../src/quota.js");
  setQuotaDb(false); // memory only
  const env = { TAVILY_DAILY_CAP: "2", TAVILY_MONTHLY_CAP: "3" };
  assert.deepEqual(capsFor("tavily", env), { day: 2, month: 3 });
  assert.deepEqual(capsFor("gemini", {}), { day: 200, month: 4000 });
  const d1 = new Date("2026-12-09T10:00:00Z"), d2 = new Date("2026-12-10T10:00:00Z");
  await spend("tavily", { now: d1, env });
  await spend("tavily", { now: d1, env });
  await assert.rejects(spend("tavily", { now: d1, env }), (e) => e instanceof QuotaError && e.period === "day");
  await spend("tavily", { now: d2, env }); // next day
  await assert.rejects(spend("tavily", { now: d2, env }), (e) => e instanceof QuotaError && e.period === "month");
  const u = Object.fromEntries((await usage("tavily")).map((r) => [r.period, r.calls]));
  assert.deepEqual([u["2026-12-09"], u["2026-12-10"], u["2026-12"]], [2, 1, 3]);
  setQuotaDb(null);
}

// Brand discovery: the query plan, and sightings folded into one candidate per brand.
{
  const { discoveryQueries, mergeCandidates } = await import("../scripts/discover-brands.js");
  const qs = discoveryQueries();
  assert.equal(qs.length, 12 * 4 + 2 + 11 * 2);
  assert.ok(qs.some((q) => q.query === "kulfi brand Lucknow" && q.city === "Lucknow"));
  assert.equal(discoveryQueries({ only: "india" }).every((q) => q.country === "India"), true);
  const merged = mergeCandidates([
    { brand: "Huber & Holly", country: "India", city: "Hyderabad", segment: "artisanal", website: null, evidence: "https://a" },
    { brand: "Huber and Holly", country: "India", city: "Bengaluru", segment: null, website: "https://huberandholly.com", evidence: "https://b" },
    { brand: "Kulfi Co", country: "India", city: null, segment: "kulfi", website: null, evidence: "https://c" },
  ]);
  assert.deepEqual(merged.map((m) => [m.brand, m.cities.join("|"), m.segment, m.website, m.mentions]),
    [["Huber & Holly", "Bengaluru|Hyderabad", "artisanal", "https://huberandholly.com", 2], ["Kulfi Co", "", "kulfi", null, 1]]);
  const { collapseVariants } = await import("../scripts/discover-brands.js");
  const c = (brand, country, mentions, cities = []) => ({ brand, country, mentions, cities, segment: null, website: null });
  const folded = collapseVariants([c("Snowberry Artisanal Desserts", "India", 1, ["Jaipur"]), c("Snowberry", "India", 3, ["Lucknow"]),
    c("Snowberry", "Japan", 1), c("Casa Di Gelatos", "India", 1), c("Casa De Gelato", "India", 1), c("Famous Bombay Kulfi", "India", 1), c("Famous Ice Cream", "India", 1)]);
  assert.deepEqual(folded.map((f) => [f.brand, f.country, f.mentions, f.cities.join("|"), f.variants.join("|")]), [
    ["Snowberry", "India", 4, "Jaipur|Lucknow", "Snowberry Artisanal Desserts"],
    ["Casa De Gelato", "India", 1, "", ""], ["Casa Di Gelatos", "India", 1, "", ""], ["Famous Bombay Kulfi", "India", 1, "", ""], ["Famous Ice Cream", "India", 1, "", ""], ["Snowberry", "Japan", 1, "", ""],
  ]);
}

// News-feed brand extraction: the feed plan.
{
  const { newsQueries } = await import("../scripts/news-brands.js");
  assert.equal(newsQueries().length, 8 + 11);
  assert.ok(newsQueries({ only: "india" }).every((q) => q.country === "India" && q.edition === "IN"));
}

console.log("Unit checks passed.");
