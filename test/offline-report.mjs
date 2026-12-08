// Offline test: serves real Google News / Bing RSS responses captured on 19-20 Sep 2026
// from test/fixtures instead of the network, then builds reports and checks them.
//   node test/offline-report.mjs
import assert from "node:assert/strict";

// The fixtures are from 19-20 Sep 2026 and reports keep only the last N days: run the clock from the evening of
// 20 Sep 2026 (still ticking, so timings work), or the test fails once the calendar moves on.
const RealDate = Date;
const clockOffset = RealDate.UTC(2026, 8, 20, 20, 0, 0) - RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [RealDate.now() + clockOffset]));
  }
  static now() {
    return RealDate.now() + clockOffset;
  }
};

import "./mockFetch.mjs";
const log = globalThis.__mockLog;

const { buildNewsReport } = await import("../src/news/report.js");

// ---- 1. Industry pulse ---------------------------------------------------
let t = Date.now();
const pulse = await buildNewsReport({ query: "", region: "all", days: 14 });
console.log(`\nPULSE: ${Date.now() - t} ms`);
console.log(log.filter((l) => l[1] === "MISSING"));
console.log("meta:", { raw: pulse.meta.rawItems, dedupe: pulse.meta.afterDedupe, feedsOk: pulse.meta.feedsOk, feedsTotal: pulse.meta.feedsTotal });
console.log("kpis:", pulse.kpis);
console.log("categories:", pulse.categories.map((c) => `${c.name}=${c.count}`).join(", "));
console.log("\nTop stories:");
for (const s of pulse.stories.slice(0, 15)) console.log(`  ${String(s.articles).padStart(3)} | ${s.category.slice(0, 18).padEnd(18)} | ${s.region.padEnd(13)} | ${s.headline.slice(0, 90)}`);
console.log("\nFlavours:", pulse.flavours.slice(0, 15).map((f) => `${f.term}(${f.count}${f.inCatalogue ? "*" : ""})`).join(", "));
console.log("Ingredients:", pulse.ingredients.slice(0, 12).map((f) => `${f.term}(${f.count})`).join(", "));
console.log("Brands:", pulse.brands.slice(0, 15).map((f) => `${f.term}(${f.count})`).join(", "));
console.log("Timeline:", pulse.timeline.map((d) => d.india + d.global).join(" "));
console.log("catalogue flavours:", pulse.meta.catalogueFlavours);

assert.ok(pulse.kpis.articles > 200, "pulse should keep a few hundred articles");
assert.ok(pulse.stories[0].articles >= 10, "the biggest story should group many articles");
assert.ok(pulse.articles.every((a) => a.title && a.url && a.date), "every article has title/url/date");
assert.ok(!pulse.articles.some((a) => /binance|gel to inr/i.test(a.title)), "crypto 'gelato' excluded");
assert.equal(pulse.meta.feeds.find((f) => f.name === "fooddive").status, "HTTP 403");

// ---- 2. Cached repeat -----------------------------------------------------
t = Date.now();
const again = await buildNewsReport({ query: "", region: "all", days: 14 });
console.log(`\ncached repeat: ${Date.now() - t} ms, cached=${again.meta.cached}`);
assert.equal(again.meta.cached, true);

// ---- 3. Focused searches ----------------------------------------------------
for (const q of ["pistachio", "Amul", "protein", "Reliance", "kulfi", "zzzz-nothing"]) {
  t = Date.now();
  const r = await buildNewsReport({ query: q, region: "all", days: 14 });
  console.log(`\nSEARCH "${q}": ${Date.now() - t} ms · ${r.kpis.articles} articles · ${r.kpis.stories} stories · headline matches ${r.kpis.headlineMatches}`);
  for (const s of r.stories.slice(0, 4)) console.log(`  ${String(s.articles).padStart(3)} | ${s.headline.slice(0, 95)}`);
}

// ---- 4. India only ------------------------------------------------------------
const india = await buildNewsReport({ query: "", region: "india", days: 14 });
console.log(`\nINDIA: ${india.kpis.articles} articles, global=${india.kpis.global}`);
assert.equal(india.kpis.global, 0);
const json = JSON.stringify(pulse);
console.log(`payload size: ${(json.length / 1024).toFixed(0)} KB`);
console.log("\nAll offline checks passed.");

// ---- 5. "Read articles in full" mode (article pages are blocked offline, so this checks it degrades cleanly)
t = Date.now();
const deep = await buildNewsReport({ query: "", region: "all", days: 14, deep: true, fresh: true });
console.log(`\nDEEP: ${Date.now() - t} ms · read in full ${deep.meta.readInFull} · articles ${deep.kpis.articles}`);
assert.ok(deep.kpis.articles >= pulse.kpis.articles * 0.9, "deep mode keeps the headline-matched articles");
console.log("Deep-mode check passed.");
