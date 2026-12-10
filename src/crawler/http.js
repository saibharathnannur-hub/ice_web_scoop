// The crawler's only way onto the network. Every adapter goes through politeFetch, which:
//   - identifies itself honestly (User-Agent with a link back to the repo)
//   - obeys robots.txt for our agent name or "*", including Crawl-delay
//   - spaces requests to each host (per-host minimum interval; the larger of ours and the site's Crawl-delay)
//   - retries 429 / 5xx / network errors / maintenance pages with exponential backoff, honouring Retry-After
//   - never goes near a login: login-looking URLs are refused, and so is any redirect to one, or a 401/403
//   - follows redirects itself, so every hop gets the same robots / login checks (and the caller's `guard`)
// The site's live scan uses it too (src/fetchSite.js), with fewer retries, a private-address guard and a cap
// on how long a site's Crawl-delay may make a visitor wait.
export const USER_AGENT = "IceCreamScoutBot/1.0 (+https://github.com/saibharathnannur-hub/ice_web_scoop)";
const AGENT_TOKEN = "icecreamscoutbot";

const settings = {
  defaultIntervalMs: 1500,
  // Per-host minimum spacing. Open Food Facts allows 10 searches a minute; Wikidata asks for no parallel bursts.
  hostIntervalMs: { "world.openfoodfacts.org": 6500, "prices.openfoodfacts.org": 1000, "query.wikidata.org": 1000, "en.wikipedia.org": 500 },
  retries: 4,
  retryBaseMs: 2000,
  timeoutMs: 30000,
  maxBytes: 8 * 1024 * 1024,
};

/** Tests turn the waiting off; nothing else should need to touch this. */
export function configureHttp(overrides) {
  Object.assign(settings, overrides);
  hostQueues.clear();
  robotsCache.clear();
}

export class CrawlBlockedError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason; // robots | login | forbidden | slow (Crawl-delay longer than the caller can wait)
  }
}

const MAX_REDIRECTS = 5;

const LOGIN_PATH = /(^|\/)(log-?in|sign-?in|sign-?up|register|account|my-account|auth|oauth|sso|cart|checkout|wp-admin|wp-login)(\/|\.|\?|$)/i;

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

// ---------------------------------------------------------------------------------------------------------
// robots.txt (RFC 9309)
// ---------------------------------------------------------------------------------------------------------

/** Rules for our agent if the file names it, else for "*": { rules: [{allow, path}], crawlDelayMs, sitemaps }. */
export function parseRobotsTxt(text, agent = AGENT_TOKEN) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === "user-agent") {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [], crawlDelayMs: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if ((key === "allow" || key === "disallow") && value) current.rules.push({ allow: key === "allow", path: value });
    if (key === "crawl-delay" && Number(value) >= 0) current.crawlDelayMs = Math.min(Number(value), 60) * 1000;
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && agent.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelayMs: chosen.map((g) => g.crawlDelayMs).find((d) => d != null) ?? null,
    sitemaps,
  };
}

/** Longest matching rule wins; on a tie, Allow wins. */
export function robotsAllowsPath({ rules }, pathAndQuery) {
  let best = null;
  for (const r of rules) {
    const re = new RegExp(
      "^" + r.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")
    );
    if (re.test(pathAndQuery) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) {
      best = r;
    }
  }
  return !best || best.allow;
}

const robotsCache = new Map();

async function robotsFor(origin) {
  if (!robotsCache.has(origin)) {
    robotsCache.set(
      origin,
      (async () => {
        try {
          const res = await rawFetch(origin + "/robots.txt", { accept: "text/plain,*/*" });
          if (res.status >= 500) return { rules: [{ allow: false, path: "/" }], crawlDelayMs: null, sitemaps: [] }; // server error: stay out
          if (!res.ok) return { rules: [], crawlDelayMs: null, sitemaps: [] }; // 4xx: no robots file, all allowed
          return parseRobotsTxt(await res.text());
        } catch {
          return { rules: [], crawlDelayMs: null, sitemaps: [] }; // unreachable: the page fetch will fail on its own
        }
      })()
    );
  }
  return robotsCache.get(origin);
}

/** The Sitemap: lines a site's robots.txt lists. */
export async function sitemapsFor(origin) {
  return (await robotsFor(origin)).sitemaps;
}

// ---------------------------------------------------------------------------------------------------------
// Per-host spacing
// ---------------------------------------------------------------------------------------------------------

const hostQueues = new Map(); // host -> promise of the time the last request started

async function waitForTurn(host, crawlDelayMs) {
  const interval = Math.max(settings.hostIntervalMs[host] ?? settings.defaultIntervalMs, crawlDelayMs ?? 0);
  const previous = hostQueues.get(host) ?? Promise.resolve(0);
  const turn = previous.then(async (lastStart) => {
    await sleep(lastStart + interval - Date.now());
    return Date.now();
  });
  hostQueues.set(host, turn);
  await turn;
}

// ---------------------------------------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------------------------------------

async function rawFetch(url, { accept, method = "GET", body, headers = {}, timeoutMs = settings.timeoutMs, redirect = "follow" }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method,
      body,
      headers: { "User-Agent": USER_AGENT, Accept: accept, ...headers },
      signal: controller.signal,
      redirect,
    });
  } finally {
    clearTimeout(timer);
  }
}

class RetryableError extends Error {
  constructor(message, retryAfterMs = null) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(res) {
  const value = res.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 120000);
  const when = Date.parse(value);
  return Number.isFinite(when) ? Math.min(Math.max(when - Date.now(), 0), 120000) : null;
}

/** The checks every URL (and every redirect hop) must pass before it is fetched. Returns its robots rules. */
async function admit(url, { guard, maxCrawlDelayMs }) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`Not a web URL: ${url}`);
  if (LOGIN_PATH.test(u.pathname)) throw new CrawlBlockedError(`Skipped login/account page ${url}`, "login");
  if (guard) await guard(url);
  const robots = await robotsFor(u.origin);
  if (!robotsAllowsPath(robots, u.pathname + u.search)) throw new CrawlBlockedError(`robots.txt disallows ${url}`, "robots");
  if (maxCrawlDelayMs != null && robots.crawlDelayMs > maxCrawlDelayMs) {
    throw new CrawlBlockedError(`${u.host} asks crawlers to wait ${robots.crawlDelayMs / 1000}s between requests`, "slow");
  }
  return robots;
}

/**
 * Polite GET. `as`: "json" | "text". `retries` / `timeoutMs` override the defaults for this call (brand sites
 * use fewer, so a dead site doesn't hold the crawl up for minutes).
 *   guard(url)          async check run on the URL and on every redirect hop (the live scan's private-address check)
 *   contentType(ct)     return false to refuse a response by its Content-Type
 *   maxCrawlDelayMs     refuse (CrawlBlockedError "slow") a site whose Crawl-delay is longer than this
 * Throws CrawlBlockedError when robots.txt, a login wall or a 401/403 stands in the way: those are never retried.
 * robots.txt is checked for every URL and every redirect hop; there is no way to skip it.
 */
export async function politeFetch(
  url,
  { as = "text", accept, method, body, headers, retries = settings.retries, timeoutMs, guard, contentType, maxCrawlDelayMs } = {}
) {
  const first = await admit(url, { guard, maxCrawlDelayMs });

  const wantJson = as === "json";
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) {
      const backoff = lastError?.retryAfterMs ?? settings.retryBaseMs * 2 ** (attempt - 1) * (1 + Math.random() * 0.25);
      await sleep(backoff);
    }
    try {
      let current = url;
      let robots = first;
      let res;
      for (let hop = 0; ; hop++) {
        await waitForTurn(new URL(current).host, robots.crawlDelayMs);
        res = await rawFetch(current, {
          accept: accept || (wantJson ? "application/json" : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
          method: hop ? "GET" : method,
          body: hop ? undefined : body,
          headers,
          timeoutMs,
          redirect: "manual",
        });
        const location = res.headers.get("location");
        if (!(res.status >= 300 && res.status < 400 && location)) break;
        if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects for ${url}`);
        res.body?.cancel?.();
        current = new URL(location, current).toString();
        try {
          robots = await admit(current, { guard, maxCrawlDelayMs });
        } catch (err) {
          if (err instanceof CrawlBlockedError && err.reason === "login") throw new CrawlBlockedError(`${url} redirects to a login page`, "login");
          throw err;
        }
      }
      if (res.status === 401 || res.status === 403) throw new CrawlBlockedError(`HTTP ${res.status} for ${current}`, "forbidden");
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`HTTP ${res.status} for ${current}`, retryAfterMs(res));
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${current}`);
      const type = res.headers.get("content-type") || "";
      if (contentType && !contentType(type)) throw new Error(`Unexpected content type (${type}) for ${current}`);

      const length = Number(res.headers.get("content-length") || 0);
      if (length > settings.maxBytes) throw new Error(`Response too large (${length} bytes) for ${current}`);
      const text = await res.text();
      if (!wantJson) return text;
      try {
        return JSON.parse(text);
      } catch {
        // Open Food Facts answers overload with a 200 HTML "temporarily unavailable" page.
        throw new RetryableError(`Expected JSON from ${current}, got ${text.slice(0, 60).replace(/\s+/g, " ")}`);
      }
    } catch (err) {
      if (err instanceof CrawlBlockedError) throw err;
      const retryable = err instanceof RetryableError || err.name === "AbortError" || err.name === "TypeError"; // TypeError: network
      if (!retryable) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

/**
 * Like politeFetch, but hands back the open Response so a large file (a data export) can be streamed.
 * Same robots / login / spacing rules; retries only while connecting. Pass `signal` to stop the download early.
 */
export async function politeStream(url, { signal, method = "GET", headers = {} } = {}) {
  const u = new URL(url);
  if (LOGIN_PATH.test(u.pathname)) throw new CrawlBlockedError(`Skipped login/account page ${url}`, "login");
  const robots = await robotsFor(u.origin);
  if (!robotsAllowsPath(robots, u.pathname + u.search)) throw new CrawlBlockedError(`robots.txt disallows ${url}`, "robots");

  let lastError;
  for (let attempt = 0; attempt <= settings.retries; attempt++) {
    if (attempt) await sleep(lastError?.retryAfterMs ?? settings.retryBaseMs * 2 ** (attempt - 1));
    await waitForTurn(u.host, robots.crawlDelayMs);
    try {
      const res = await fetch(url, { method, headers: { ...headers, "User-Agent": USER_AGENT }, redirect: "follow", signal });
      // A redirect to another host (Open Food Facts exports live on S3) must be allowed there too.
      const landed = new URL(res.url || url);
      if (landed.origin !== u.origin && !robotsAllowsPath(await robotsFor(landed.origin), landed.pathname + landed.search)) {
        res.body?.cancel();
        throw new CrawlBlockedError(`robots.txt disallows ${landed.href}`, "robots");
      }
      if (res.status === 401 || res.status === 403) throw new CrawlBlockedError(`HTTP ${res.status} for ${url}`, "forbidden");
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`HTTP ${res.status} for ${url}`, retryAfterMs(res));
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    } catch (err) {
      if (err instanceof CrawlBlockedError || signal?.aborted) throw err;
      if (!(err instanceof RetryableError || err.name === "TypeError")) throw err;
      lastError = err;
    }
  }
  throw lastError;
}
