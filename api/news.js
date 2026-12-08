// Vercel serverless function for POST /api/news - builds a News & Trends report for a search.
import { NewsError } from "../src/news/report.js";
import { newsReport } from "../src/db/live.js";
import { createRateLimiter, clientIp } from "../src/rateLimit.js";

// Free sources, but Google News throttles heavy use from one server, so keep it reasonable.
const MAX_REPORTS_PER_WINDOW = 30;
const isRateLimited = createRateLimiter({ windowMs: 10 * 60 * 1000, max: MAX_REPORTS_PER_WINDOW });

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }
  if (isRateLimited(clientIp(req))) {
    return res.status(429).json({ error: `Report limit reached (${MAX_REPORTS_PER_WINDOW} per 10 minutes). Please try again shortly.` });
  }
  try {
    const b = req.body || {};
    res.status(200).json(await newsReport({ query: b.query, region: b.region, days: b.days, deep: b.deep, fresh: b.fresh }));
  } catch (err) {
    const status = err instanceof NewsError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong building the report." });
  }
}
