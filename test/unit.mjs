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

console.log("Unit checks passed.");
