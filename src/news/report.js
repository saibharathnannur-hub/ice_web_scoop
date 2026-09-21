// Builds the News & Trends report for one search. Used by the Express server and the Vercel function.
import { createRequire } from "node:module";
import { buildSources, normaliseQuery } from "./sources.js";
import { fetchSource, mapLimit } from "./feeds.js";
import { readArticle } from "./fullText.js";
import {
  clusterStories, enrich, findFlavours, headlineEvidence, INGREDIENT_GROUP, isExcluded, localDay,
  mergeDuplicates, scoreRelevance, termTable, CATEGORIES, DEFAULT_CATEGORY, PROMO_CATEGORY,
} from "./analyze.js";

const require = createRequire(import.meta.url);

export class NewsError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const TZ_OFFSET_MIN = 330; // dates are shown in IST
const CACHE_TTL_MS = 15 * 60 * 1000;
const cache = new Map();

// Flavours already in your catalogue (src/myBrand.json) get a "you sell this" badge.
let catalogue = new Set();
try {
  const myBrand = require("../myBrand.json");
  for (const p of myBrand.products || []) {
    findFlavours([p.flavor, p.description, ...(p.ingredients || [])].join(" ")).forEach((f) => catalogue.add(f));
  }
} catch {
  catalogue = new Set();
}

const iso = (d) => (d ? d.toISOString() : null);

function publicArticle(a) {
  return {
    id: a.id, date: localDay(a.published, TZ_OFFSET_MIN), published: iso(a.published), title: a.title, url: a.url,
    source: a.source, region: a.region, category: a.category, tags: a.tags, flavours: a.flavours,
    ingredients: a.ingredients, brands: a.brands, formats: a.formats, storyId: a.storyId, storySize: a.storySize,
    summary: (a.summary || "").slice(0, 300), basis: a.basis, matchesQuery: a.matchesQuery, ownBrand: a.ownBrand,
    promo: a.isPromo, readInFull: a.fullTextStatus === "ok",
  };
}

function storySummary(cl) {
  const rep = cl[0];
  const dates = cl.map((a) => a.published).filter(Boolean);
  const publishers = [...new Set(cl.map((a) => a.source).filter(Boolean))];
  const tally = (field) => {
    const m = new Map();
    for (const a of cl) for (const v of a[field]) m.set(v, (m.get(v) || 0) + 1);
    return [...m.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k]) => k);
  };
  const cats = new Map();
  for (const a of cl) cats.set(a.category, (cats.get(a.category) || 0) + 1);
  const regions = new Set(cl.map((a) => a.region));
  return {
    id: rep.storyId, headline: rep.title, url: rep.url, source: rep.source, summary: (rep.summary || "").slice(0, 280),
    articles: cl.length, indiaArticles: cl.filter((a) => a.region === "India").length,
    publishers: publishers.length, publisherSample: publishers.slice(0, 6),
    first: localDay(dates.length ? new Date(Math.min(...dates)) : null, TZ_OFFSET_MIN),
    latest: localDay(dates.length ? new Date(Math.max(...dates)) : null, TZ_OFFSET_MIN),
    category: [...cats.entries()].sort((x, y) => y[1] - x[1])[0][0],
    region: regions.size > 1 ? "India + Global" : [...regions][0],
    flavours: tally("flavours"), brands: tally("brands"), ingredients: tally("ingredients"), formats: tally("formats"),
    promo: rep.isPromo,
  };
}

/**
 * @param {object} opts
 * @param {string} opts.query   what the user searched ("" = industry pulse)
 * @param {"all"|"india"|"global"} opts.region
 * @param {number} opts.days    7 | 14 | 30
 * @param {boolean} opts.deep   read the top articles in full
 */
export async function buildNewsReport({ query = "", region = "all", days = 14, deep = false, fresh = false } = {}) {
  const started = Date.now();
  query = normaliseQuery(query);
  region = ["all", "india", "global"].includes(region) ? region : "all";
  days = [3, 7, 14, 30].includes(Number(days)) ? Number(days) : 14;
  deep = !!deep;

  const key = JSON.stringify([query.toLowerCase(), region, days, deep]);
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { ...hit.report, meta: { ...hit.report.meta, cached: true, tookMs: Date.now() - started } };
  }

  // 1. Feeds ----------------------------------------------------------------
  const sources = buildSources(query, { region, days });
  // Google News gets at most 4 requests at a time; Bing and RSS feeds run alongside.
  const google = sources.filter((s) => s.via === "google_news");
  const others = sources.filter((s) => s.via !== "google_news");
  const [gRes, oRes] = await Promise.all([mapLimit(google, 4, (s) => fetchSource(s)), mapLimit(others, 4, (s) => fetchSource(s))]);
  const resultOf = new Map([...google.map((s, i) => [s, gRes[i]]), ...others.map((s, i) => [s, oRes[i]])]);
  const fetched = sources.map((s) => resultOf.get(s));
  const feedStatus = sources.map((s, i) => ({
    name: s.name, via: s.via, edition: s.edition, status: fetched[i].status, found: fetched[i].items.length, ms: fetched[i].ms,
  }));
  if (!feedStatus.some((f) => f.status === "ok")) {
    throw new NewsError("None of the news feeds answered. Check your internet connection and try again in a minute.", 502);
  }
  const raw = fetched.flatMap((f) => f.items);

  // 2. Window, exclusions, duplicates ---------------------------------------
  const now = new Date();
  const cutoff = new Date(now.getTime() - (days * 24 + 12) * 3600 * 1000);
  const inWindow = raw.filter((a) => !a.published || a.published >= cutoff);
  const kept = inWindow.filter((a) => !isExcluded(a));
  let merged = mergeDuplicates(kept);
  merged.forEach((a, i) => { a.id = `a${i}`; });

  // 3. Relevance from headline/snippet; optionally read the biggest stories in full
  let candidates = merged.filter((a) => headlineEvidence(a));
  let readCount = 0;
  if (deep) {
    const prelim = clusterStories(candidates);
    const queue = prelim.map((cl) => cl[0]).slice(0, 24);
    const deadline = Date.now() + 22000;
    await mapLimit(queue, 8, async (a) => {
      if (Date.now() > deadline) { a.fullTextStatus = "skipped (time limit)"; return; }
      await readArticle(a);
    });
    readCount = queue.filter((a) => a.fullTextStatus === "ok").length;
    // Resolved links can reveal more duplicates.
    candidates = mergeDuplicates(candidates);
  }
  const articles = candidates.filter((a) => scoreRelevance(a));
  articles.forEach(enrich);

  // Which articles actually mention the search words in the headline/snippet?
  const qWords = query.toLowerCase().replace(/["()]/g, " ").split(/\s+/)
    .filter((w) => w.length > 2 && !["and", "the", "ice", "cream", "or"].includes(w));
  for (const a of articles) {
    const hay = `${a.title} ${a.summary || ""} ${a.fullText || ""}`.toLowerCase();
    a.matchesQuery = qWords.length ? qWords.every((w) => hay.includes(w)) : true;
  }
  let final = region === "all" ? articles : articles.filter((a) => a.region === (region === "india" ? "India" : "Global"));

  // 4. Stories + aggregates --------------------------------------------------
  const stories = clusterStories(final);
  final.sort((a, b) => (b.published || 0) - (a.published || 0));

  const windowStart = new Date(now.getTime() - days * 24 * 3600 * 1000);
  const midpoint = new Date(now.getTime() - (days / 2) * 24 * 3600 * 1000);
  const termOpts = { windowStart, midpoint };
  const flavours = termTable(final, "flavours", { ...termOpts, catalogue });
  const ingredients = termTable(final, "ingredients", { ...termOpts, groups: INGREDIENT_GROUP });
  const brands = termTable(final, "brands", termOpts);
  const formats = termTable(final, "formats", termOpts);

  const catOrder = [...CATEGORIES.map((c) => c.name), DEFAULT_CATEGORY, PROMO_CATEGORY];
  const categories = catOrder
    .map((name) => {
      const list = final.filter((a) => a.category === name);
      return { name, count: list.length, india: list.filter((a) => a.region === "India").length, global: list.filter((a) => a.region !== "India").length };
    })
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count);

  const timeline = [];
  for (let d = days - 1; d >= 0; d--) {
    const day = localDay(new Date(now.getTime() - d * 24 * 3600 * 1000), TZ_OFFSET_MIN);
    timeline.push({ date: day, india: 0, global: 0 });
  }
  const byDay = new Map(timeline.map((t) => [t.date, t]));
  for (const a of final) {
    const t = byDay.get(localDay(a.published, TZ_OFFSET_MIN));
    if (t) t[a.region === "India" ? "india" : "global"] += 1;
  }

  const india = final.filter((a) => a.region === "India").length;
  const busiest = timeline.reduce((best, t) => (t.india + t.global > best.india + best.global ? t : best), timeline[0]);
  const report = {
    meta: {
      query, region, days, deep, generatedAt: now.toISOString(), tookMs: Date.now() - started, cached: false,
      feeds: feedStatus, feedsOk: feedStatus.filter((f) => f.status === "ok").length, feedsTotal: feedStatus.length,
      rawItems: raw.length, afterDedupe: merged.length, readInFull: readCount,
      mode: query ? "search" : "pulse", catalogueFlavours: [...catalogue],
    },
    kpis: {
      articles: final.length, stories: stories.length, india, global: final.length - india,
      topCategory: categories[0]?.name || null,
      busiestDay: busiest && busiest.india + busiest.global > 0 ? { date: busiest.date, articles: busiest.india + busiest.global } : null,
      headlineMatches: final.filter((a) => a.matchesQuery).length,
    },
    ownBrand: final.filter((a) => a.ownBrand).map(publicArticle),
    timeline, categories,
    stories: stories.slice(0, 150).map(storySummary),
    flavours, ingredients, brands, formats,
    articles: final.map(publicArticle),
  };

  cache.set(key, { at: Date.now(), report });
  if (cache.size > 40) cache.delete(cache.keys().next().value);
  return report;
}
