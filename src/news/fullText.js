// Optional "read articles in full": resolve Google News links to the publisher's page,
// download it and pull out the article text, so flavour/ingredient mentions in the body count.
import * as cheerio from "cheerio";
import { domainOf, fetchWithTimeout, decodeEntities } from "./feeds.js";

const ARTICLE_ID_RE = /news\.google\.com\/(?:rss\/)?(?:articles|read)\/([^?/#]+)/;
const BATCH_URL = "https://news.google.com/_/DotsSplashUi/data/batchexecute";

export function isGoogleNewsLink(url) {
  return ARTICLE_ID_RE.test(url || "");
}

export function buildBatchBody(articleId, timestamp, signature) {
  const inner = JSON.stringify([
    "garturlreq",
    [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
    articleId, timestamp, signature,
  ]);
  return "f.req=" + encodeURIComponent(JSON.stringify([[["Fbv4je", inner, null, "generic"]]]));
}

export function parseBatchResponse(text) {
  try {
    const rows = JSON.parse(String(text).split("\n\n")[1]);
    for (const row of rows) {
      if (Array.isArray(row) && row[0] === "wrb.fr" && row[1] === "Fbv4je") {
        const payload = JSON.parse(row[2]);
        if (payload?.[0] === "garturlres" && typeof payload[1] === "string") return payload[1];
      }
    }
  } catch {}
  return null;
}

const decodeCache = new Map();
// If Google starts refusing (rate limit), stop asking for a few minutes instead of slowing every report.
let decodeFailures = 0;
let decodePausedUntil = 0;

/** news.google.com/rss/articles/<id> -> publisher URL (null if Google won't say). */
export async function decodeGoogleNewsLink(url) {
  const m = ARTICLE_ID_RE.exec(url || "");
  if (!m) return null;
  const id = m[1];
  if (decodeCache.has(id)) return decodeCache.get(id);
  if (Date.now() < decodePausedUntil) return null;
  let result = null;
  try {
    const page = await fetchWithTimeout(`https://news.google.com/rss/articles/${id}`, { timeoutMs: 7000 });
    const html = await page.text();
    const sg = /data-n-a-sg="([^"]+)"/.exec(html)?.[1];
    const ts = /data-n-a-ts="([^"]+)"/.exec(html)?.[1];
    if (sg && ts) {
      const res = await fetchWithTimeout(BATCH_URL, {
        method: "POST",
        timeoutMs: 7000,
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: buildBatchBody(id, Number(ts), sg),
      });
      if (res.ok) result = parseBatchResponse(await res.text());
    }
  } catch {}
  if (result) {
    decodeFailures = 0;
  } else if (++decodeFailures >= 6) {
    decodePausedUntil = Date.now() + 5 * 60 * 1000;
    decodeFailures = 0;
  }
  if (decodeCache.size > 5000) decodeCache.clear();
  if (result) decodeCache.set(id, result);
  return result;
}

export function extractArticle(html) {
  const $ = cheerio.load(html);
  const meta =
    $('meta[property="og:description"]').attr("content") ||
    $('meta[name="description"]').attr("content") ||
    $('meta[name="twitter:description"]').attr("content") || "";
  $("script, style, nav, header, footer, aside, form, noscript, figure, .related, .advert, .ad").remove();
  const root = $("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body");
  const paras = [];
  root.find("p").each((_, p) => {
    const t = $(p).text().replace(/\s+/g, " ").trim();
    if (t.length > 40) paras.push(t);
  });
  return { text: paras.join("\n").slice(0, 20000), description: decodeEntities(meta).replace(/\s+/g, " ").trim() };
}

// --- robots.txt (only rules for "*"; cached per site) ------------------------
const robotsCache = new Map();

export function parseRobots(txt) {
  const rules = [];
  let applies = false;
  let inGroupHeader = false;
  for (const raw of String(txt || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "user-agent") {
      if (!inGroupHeader) applies = false;
      inGroupHeader = true;
      if (val === "*") applies = true;
    } else {
      inGroupHeader = false;
      if (applies && (key === "disallow" || key === "allow") && val) rules.push({ allow: key === "allow", path: val });
    }
  }
  return rules;
}

export function robotsAllows(rules, pathname) {
  let best = null;
  for (const r of rules) {
    const pattern = new RegExp("^" + r.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
    if (pattern.test(pathname) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

async function allowedByRobots(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const origin = u.origin;
  if (!robotsCache.has(origin)) {
    const p = fetchWithTimeout(origin + "/robots.txt", { timeoutMs: 4000 })
      .then(async (r) => (r.ok ? parseRobots(await r.text()) : []))
      .catch(() => []);
    robotsCache.set(origin, p);
  }
  const rules = await robotsCache.get(origin);
  return robotsAllows(rules, u.pathname + u.search);
}

/** Mutates the article: resolves its link, fills fullText / summary / fullTextStatus. */
export async function readArticle(article) {
  if (isGoogleNewsLink(article.url)) {
    const real = await decodeGoogleNewsLink(article.url);
    if (!real) {
      article.fullTextStatus = "link not resolved";
      return article;
    }
    article.url = real;
    article.sourceDomain = domainOf(real) || article.sourceDomain;
  }
  if (!(await allowedByRobots(article.url))) {
    article.fullTextStatus = "site asks bots not to read it";
    return article;
  }
  try {
    const res = await fetchWithTimeout(article.url, { timeoutMs: 8000, headers: { Accept: "text/html,*/*;q=0.8" } });
    if (!res.ok) {
      article.fullTextStatus = `HTTP ${res.status}`;
      return article;
    }
    if (!/html|xml/i.test(res.headers.get("content-type") || "")) {
      article.fullTextStatus = "not a web page";
      return article;
    }
    const { text, description } = extractArticle(await res.text());
    article.fullText = text;
    if (!article.summary && description) article.summary = description.slice(0, 500);
    article.fullTextStatus = text ? "ok" : "no text found";
  } catch (err) {
    article.fullTextStatus = err?.name === "AbortError" ? "timed out" : "error";
  }
  return article;
}
