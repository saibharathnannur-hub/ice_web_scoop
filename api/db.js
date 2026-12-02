// Vercel serverless function for GET /api/db/<route> (vercel.json rewrites /api/db/:route to /api/db?route=:route).
// One function for every database read keeps the deployment well under the Hobby plan's function limit.
import { handleDbRoute } from "../src/db/api.js";
import { createRateLimiter, clientIp } from "../src/rateLimit.js";

const isRateLimited = createRateLimiter({ windowMs: 60 * 1000, max: 120 });

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Use GET." });
  }
  if (isRateLimited(clientIp(req))) return res.status(429).json({ error: "Too many requests. Please slow down." });
  const { route, ...query } = req.query || {};
  const { status, body } = await handleDbRoute(String(route || ""), query);
  if (status === 200 && route !== "lookup") res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=3600");
  res.status(status).json(body);
}
