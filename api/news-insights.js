// Vercel serverless function for POST /api/news-insights - AI takeaways for a report (uses Gemini).
import { generateInsights, InsightsError } from "../src/news/insights.js";
import { createRateLimiter, clientIp } from "../src/rateLimit.js";

// Keeps one visitor from burning the whole Gemini free quota.
const MAX_PER_WINDOW = 12;
const isRateLimited = createRateLimiter({ windowMs: 10 * 60 * 1000, max: MAX_PER_WINDOW });

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }
  if (isRateLimited(clientIp(req))) {
    return res.status(429).json({ error: `AI takeaway limit reached (${MAX_PER_WINDOW} per 10 minutes).` });
  }
  try {
    res.status(200).json(await generateInsights(req.body || {}));
  } catch (err) {
    const status = err instanceof InsightsError ? err.status : 500;
    if (status >= 500 && status !== 501) console.error(err);
    res.status(status).json({ error: err.message || "Couldn't generate takeaways." });
  }
}
