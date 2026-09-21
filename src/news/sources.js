// Which feeds to read for a search. An empty search gives the "industry pulse": a broad set of
// India + global queries. A search term gives a focused set built around that term.
import { CORE_TERMS } from "./lexicon.js";

const GOOGLE_EDITIONS = {
  IN: "hl=en-IN&gl=IN&ceid=IN:en",
  US: "hl=en-US&gl=US&ceid=US:en",
};

// Broad queries used when the search box is empty.
const PULSE_GOOGLE = [
  ["in_general", "IN", '"ice cream" India'],
  ["in_business", "IN", '"ice cream" (market OR sales OR revenue OR funding OR IPO OR shares OR acquisition OR expansion)'],
  ["in_brands", "IN", '"ice cream" (Amul OR Havmor OR Vadilal OR "Kwality Wall\'s" OR "Baskin Robbins" OR "Mother Dairy" OR "Bombay Creamery")'],
  ["in_d2c_brands", "IN", '(Hocco OR NOTO OR Hangyo OR "Naturals Ice Cream" OR "Go Zero" OR "Arun Icecreams" OR "Cream Bell" OR "Apsara Ice Creams" OR "Huber & Holly" OR Giani) "ice cream"'],
  ["in_launches", "IN", '"ice cream" (launch OR launches OR "new flavour" OR "new flavor" OR "limited edition" OR collab)'],
  ["in_trends", "IN", '"ice cream" (trend OR trends OR trending OR viral OR consumers OR "gen z" OR premium)'],
  ["in_channels", "IN", '"ice cream" (Blinkit OR Zepto OR Instamart OR "quick commerce" OR Swiggy OR Zomato OR D2C)'],
  ["in_regulation", "IN", '("ice cream" OR "frozen dessert") (FSSAI OR recall OR labelling OR GST OR adulteration OR "food safety")'],
  ["in_desserts", "IN", '(kulfi OR gelato OR "artisanal ice cream" OR "ice cream parlour" OR falooda) India'],
  ["in_trade_press", "IN", '"ice cream" (site:economictimes.indiatimes.com OR site:livemint.com OR site:business-standard.com OR site:thehindubusinessline.com OR site:inc42.com OR site:entrackr.com OR site:yourstory.com OR site:afaqs.com OR site:exchange4media.com OR site:fnbnews.com)'],
  ["own_brand", "IN", '"Meetha Pitara" OR MeethaPitara'],
  ["gl_business", "US", '"ice cream" (industry OR market OR sales OR acquisition OR "Magnum Ice Cream Company" OR Froneri OR Unilever)'],
  ["gl_flavours", "US", '"ice cream" (flavor OR flavors OR "new flavor" OR "limited edition" OR launch)'],
  ["gl_trends", "US", '"ice cream" (trend OR trends OR viral OR TikTok OR consumers OR "gen z")'],
  ["gl_ingredients", "US", '"ice cream" (ingredient OR ingredients OR "plant-based" OR "dairy-free" OR protein OR "sugar reduction" OR stabilizer OR reformulation OR "clean label")'],
  ["gl_safety", "US", '("ice cream" OR "frozen dessert") (recall OR FDA OR listeria OR "food safety")'],
  ["gl_trade_press", "US", '"ice cream" (site:dairyreporter.com OR site:foodnavigator.com OR site:foodnavigator-usa.com OR site:foodnavigator-asia.com OR site:fooddive.com OR site:dairyfoods.com OR site:foodbusinessnews.net OR site:just-food.com OR site:preparedfoods.com)'],
  ["gl_formats", "US", '(gelato OR "soft serve" OR "frozen yogurt" OR sorbet OR mochi) (trend OR launch OR flavor OR opens)'],
];

const PULSE_BING = [
  ["bing_in_general", "en-IN", '"ice cream" India'],
  ["bing_in_brands", "en-IN", "ice cream brand launch India"],
  ["bing_in_flavours", "en-IN", "ice cream flavour"],
  ["bing_in_market", "en-IN", "ice cream market India"],
  ["bing_in_kulfi", "en-IN", "kulfi"],
  ["bing_gl_trends", "en-US", "ice cream trends"],
  ["bing_gl_flavors", "en-US", "new ice cream flavor"],
  ["bing_gl_ingredients", "en-US", "ice cream ingredients"],
  ["bing_gl_industry", "en-US", "ice cream industry"],
];

// General food-industry feeds, filtered down to ice-cream items.
const PULSE_RSS = [
  ["foodnavigator", "https://www.dairyreporter.com/arc/outboundfeeds/rss/"],
  ["fooddive", "https://www.fooddive.com/feeds/news/"],
];

const CORE_RE = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${CORE_TERMS.join("|")})(?![\\p{L}\\p{N}_])`, "iu");
const ICE_CONTEXT = '("ice cream" OR gelato OR kulfi OR "frozen dessert")';

export function googleNewsUrl(query, edition, days) {
  const q = days ? `${query} when:${days}d` : query;
  return `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&${GOOGLE_EDITIONS[edition] || GOOGLE_EDITIONS.US}`;
}

export function bingNewsUrl(query, market) {
  return `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss${market ? `&mkt=${market}` : ""}`;
}

/** Clean up what the user typed; returns "" for an empty search. */
export function normaliseQuery(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * Build the feed list.
 * region: "all" | "india" | "global"
 */
export function buildSources(query, { region = "all", days = 14 } = {}) {
  const wantIN = region !== "global";
  const wantUS = region !== "india";
  const sources = [];

  if (!query) {
    for (const [name, ed, q] of PULSE_GOOGLE) {
      if ((ed === "IN" && wantIN) || (ed === "US" && wantUS)) {
        sources.push({ name, via: "google_news", edition: ed, url: googleNewsUrl(q, ed, days) });
      }
    }
    for (const [name, mkt, q] of PULSE_BING) {
      const ed = mkt === "en-IN" ? "IN" : "US";
      if ((ed === "IN" && wantIN) || (ed === "US" && wantUS)) {
        sources.push({ name, via: "bing_news", edition: ed, url: bingNewsUrl(q, mkt) });
      }
    }
    if (wantUS) {
      for (const [name, url] of PULSE_RSS) sources.push({ name, via: "rss", edition: "", url, keywordFilter: true });
    }
    return sources;
  }

  // Focused search: the user's words, anchored to ice cream unless they already said so.
  const base = CORE_RE.test(query) ? query : `${query} ${ICE_CONTEXT}`;
  const angles = [
    ["", ""],
    ["launches", " (launch OR launches OR flavour OR flavor OR new)"],
    ["business", " (market OR sales OR brand OR trend OR consumers)"],
  ];
  for (const ed of ["IN", "US"]) {
    if ((ed === "IN" && !wantIN) || (ed === "US" && !wantUS)) continue;
    for (const [suffix, extra] of angles) {
      sources.push({
        name: `google_${ed.toLowerCase()}${suffix ? "_" + suffix : ""}`,
        via: "google_news", edition: ed, url: googleNewsUrl(base + extra, ed, days),
      });
    }
  }
  const bingQuery = CORE_RE.test(query) ? query : `${query} ice cream`;
  if (wantIN) sources.push({ name: "bing_in", via: "bing_news", edition: "IN", url: bingNewsUrl(bingQuery, "en-IN") });
  if (wantUS) sources.push({ name: "bing_global", via: "bing_news", edition: "US", url: bingNewsUrl(bingQuery, "en-US") });
  return sources;
}
