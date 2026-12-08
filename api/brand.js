// Vercel serverless function for POST /api/brand.
import { BrandSearchError } from "../src/brandSearch.js";
import { brandLinks } from "../src/db/live.js";
import { createRateLimiter, clientIp } from "../src/rateLimit.js";

// Each search uses 2 of the free monthly Tavily search credits (stored results, kept 30 days, use none).
const MAX_SEARCHES_PER_WINDOW = 15;
const isRateLimited = createRateLimiter({ windowMs: 10 * 60 * 1000, max: MAX_SEARCHES_PER_WINDOW });

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  if (isRateLimited(clientIp(req))) {
    return res.status(429).json({
      error: `Brand search limit reached (${MAX_SEARCHES_PER_WINDOW} per 10 minutes). You can still paste a website link.`,
    });
  }

  try {
    res.status(200).json(await brandLinks(req.body?.name, { fresh: Boolean(req.body?.fresh) }));
  } catch (err) {
    const status = err instanceof BrandSearchError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong searching for that brand." });
  }
}
