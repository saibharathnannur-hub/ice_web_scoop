// Vercel serverless function for GET /api/flavour-web?q=&country=&fresh=1: finds brands selling a flavour on the web
// (Tavily + Gemini), reads their menus with the grounding check, saves them, and answers with the flavour search.
import { flavourWebResponse } from "../src/db/api.js";
import { createRateLimiter, clientIp } from "../src/rateLimit.js";

// Each search spends Tavily and Gemini credits and reads up to three sites: a few per visitor.
const isRateLimited = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 5 });

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Use GET." });
  }
  if (isRateLimited(clientIp(req))) return res.status(429).json({ error: "Web search limit reached (5 per 10 minutes). Stored results still work." });
  const { status, body } = await flavourWebResponse(req.query || {});
  res.status(status).json(body);
}
