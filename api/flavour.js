// Vercel serverless function for GET /api/flavour?q=&country=&online=1&fresh=1 (search by flavour, database first).
import { flavourSearchResponse } from "../src/db/api.js";
import { createRateLimiter, clientIp } from "../src/rateLimit.js";

const isRateLimited = createRateLimiter({ windowMs: 60 * 1000, max: 60 });
// Online searches cost the open source a few requests each: fewer per visitor.
const isOnlineLimited = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 10 });

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Use GET." });
  }
  const ip = clientIp(req);
  if (isRateLimited(ip)) return res.status(429).json({ error: "Too many requests. Please slow down." });
  const query = req.query || {};
  if ((query.online === "1" || query.fresh === "1") && isOnlineLimited(ip)) {
    return res.status(429).json({ error: "Online search limit reached (10 per 10 minutes). Stored results still work." });
  }
  const { status, body } = await flavourSearchResponse(query);
  res.status(status).json(body);
}
