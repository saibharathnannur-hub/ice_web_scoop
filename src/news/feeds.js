// Fetch and parse RSS feeds (Google News, Bing News, plain RSS) into plain article objects.
import * as cheerio from "cheerio";

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

export async function fetchWithTimeout(url, { timeoutMs = 9000, headers = {}, ...opts } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en-IN,en;q=0.9", ...headers },
      signal: ctrl.signal,
      redirect: "follow",
    });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(s) {
  return String(s || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function stripHtml(s) {
  return decodeEntities(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function domainOf(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith("www.") ? host.slice(4) : host;
  } catch {
    return "";
  }
}

/** Bing RSS links are bing.com/news/apiclick.aspx?...&url=<real>. */
export function bingRealUrl(link) {
  try {
    const u = new URL(link);
    if (u.hostname.endsWith("bing.com") && u.pathname.includes("apiclick")) return u.searchParams.get("url") || link;
  } catch {}
  return link;
}

/** Google News titles end with " - Publisher". */
export function stripPublisherSuffix(title, source) {
  const t = String(title || "").replace(/\s+/g, " ").trim();
  if (source) {
    for (const sep of [" - ", " | ", " – "]) {
      const suffix = sep + source;
      if (t.toLowerCase().endsWith(suffix.toLowerCase())) return t.slice(0, -suffix.length).trim();
    }
  }
  return t;
}

function parseDate(s) {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ---------------------------------------------------------------------------
export function parseFeed(xml, source) {
  const $ = cheerio.load(xml, { xml: true });
  const feedTitle = $("channel > title").first().text().trim() || $("feed > title").first().text().trim();
  const out = [];
  const entries = $("item").length ? $("item") : $("entry");
  entries.each((_, el) => {
    const $el = $(el);
    const rawTitle = decodeEntities($el.children("title").first().text()).replace(/\s+/g, " ").trim();
    let link = $el.children("link").first().text().trim() || $el.children("link").first().attr("href") || "";
    if (!rawTitle || !link) return;
    const published = parseDate($el.children("pubDate").text() || $el.children("published").text() || $el.children("updated").text());

    if (source.via === "google_news") {
      const src = $el.children("source").first();
      const sourceName = src.text().trim();
      out.push({
        title: stripPublisherSuffix(rawTitle, sourceName),
        url: link, feedLink: link, source: sourceName, sourceDomain: domainOf(src.attr("url") || ""),
        published, summary: "", via: source.via, query: source.name, edition: source.edition,
      });
    } else if (source.via === "bing_news") {
      const real = bingRealUrl(link);
      out.push({
        title: rawTitle, url: real, feedLink: link,
        source: $el.children("News\\:Source").text().trim() || domainOf(real), sourceDomain: domainOf(real),
        published, summary: stripHtml($el.children("description").text()).slice(0, 600),
        via: source.via, query: source.name, edition: source.edition,
      });
    } else {
      const summary = stripHtml($el.children("description").text() || $el.children("summary").text() || $el.children("content").text());
      out.push({
        title: stripHtml(rawTitle), url: link, feedLink: link, source: feedTitle || source.name,
        sourceDomain: domainOf(link), published, summary: summary.slice(0, 600),
        via: source.via, query: source.name, edition: source.edition,
      });
    }
  });
  return out;
}

export async function fetchSource(source, { timeoutMs = 9000 } = {}) {
  const started = Date.now();
  try {
    const get = () =>
      fetchWithTimeout(source.url, { timeoutMs, headers: { Accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.8" } });
    let res = await get();
    if (res.status === 429 || res.status >= 500) {
      // Busy or rate-limited: wait a moment and try once more.
      await new Promise((r) => setTimeout(r, 1200 + Math.random() * 800));
      res = await get();
    }
    if (!res.ok) return { items: [], status: `HTTP ${res.status}`, ms: Date.now() - started };
    const xml = await res.text();
    if (!/<(rss|feed)[\s>]/i.test(xml.slice(0, 1000))) return { items: [], status: "not a feed", ms: Date.now() - started };
    const items = parseFeed(xml, source);
    return { items, status: "ok", ms: Date.now() - started };
  } catch (err) {
    const status = err?.name === "AbortError" ? "timed out" : `error: ${String(err?.cause?.code || err?.message || err).slice(0, 80)}`;
    return { items: [], status, ms: Date.now() - started };
  }
}

/** Run async jobs with a concurrency limit. */
export async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const i = next++;
      results[i] = await fn(list[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return results;
}
