import "./env.js";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ScanError } from "./scan.js";
import { BrandSearchError } from "./brandSearch.js";
import { ZomatoError } from "./zomato.js";
import { NewsError } from "./news/report.js";
import { scanAndStore, brandLinks, zomatoOutlets, companySales, newsReport } from "./db/live.js";
import { handleDbRoute, flavourSearchResponse, flavourWebResponse } from "./db/api.js";
import { dbMode } from "./db/client.js";
import { generateInsights, InsightsError } from "./news/insights.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

app.post("/api/scan", async (req, res) => {
  try {
    res.json(await scanAndStore(req.body?.urls ?? req.body?.url, { zomatoUrls: req.body?.zomatoUrls, brand: req.body?.brand, fresh: req.body?.fresh === true }));
  } catch (err) {
    const status = err instanceof ScanError ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong while scanning that site." });
  }
});

app.post("/api/brand", async (req, res) => {
  try {
    res.json(await brandLinks(req.body?.name, { fresh: Boolean(req.body?.fresh) }));
  } catch (err) {
    const status = err instanceof BrandSearchError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong searching for that brand." });
  }
});

app.post("/api/zomato", async (req, res) => {
  try {
    res.json(await zomatoOutlets(req.body?.urls ?? req.body?.url, { fresh: Boolean(req.body?.fresh) }));
  } catch (err) {
    const status = err instanceof ZomatoError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong looking up Zomato ratings." });
  }
});

app.post("/api/sales", async (req, res) => {
  try {
    res.json((await companySales(req.body?.brand, { cachedOnly: req.body?.cachedOnly === true })) || { figures: [] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Couldn't look up revenue figures." });
  }
});

app.post("/api/news", async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await newsReport({ query: b.query, region: b.region, days: b.days, deep: b.deep, fresh: b.fresh }));
  } catch (err) {
    const status = err instanceof NewsError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong building the report." });
  }
});

app.post("/api/news-insights", async (req, res) => {
  try {
    res.json(await generateInsights(req.body || {}));
  } catch (err) {
    const status = err instanceof InsightsError ? err.status : 500;
    if (status >= 500 && status !== 501) console.error(err);
    res.status(status).json({ error: err.message || "Couldn't generate takeaways." });
  }
});

// Search by flavour (the Vercel function is api/flavour.js; same handler).
app.get("/api/flavour", async (req, res) => {
  const { status, body } = await flavourSearchResponse(req.query);
  res.status(status).json(body);
});

// Find brands selling a flavour on the web (the Vercel function is api/flavour-web.js; same handler).
app.get("/api/flavour-web", async (req, res) => {
  const { status, body } = await flavourWebResponse(req.query);
  res.status(status).json(body);
});

// Database reads (the Vercel function is api/db.js; same handler).
app.get("/api/db/:route", async (req, res) => {
  const { status, body } = await handleDbRoute(req.params.route, req.query);
  res.status(status).json(body);
});

app.listen(PORT, () => {
  console.log(`🍦 Ice Cream Scout running at http://localhost:${PORT}`);
  console.log(`📰 News & Trends at http://localhost:${PORT}/news.html`);
  console.log(`🗄️  Database at http://localhost:${PORT}/database.html (${dbMode() === "neon" ? "Neon" : dbMode() === "pglite" ? "local PGlite in .data/pglite" : "off"})`);
});
