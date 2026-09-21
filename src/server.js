import "./env.js";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanSite, ScanError } from "./scan.js";
import { findBrandLinks, BrandSearchError } from "./brandSearch.js";
import { lookupZomatoOutlets } from "./zomatoLookup.js";
import { fetchCompanySales } from "./companySales.js";
import { ZomatoError } from "./zomato.js";
import { buildNewsReport, NewsError } from "./news/report.js";
import { generateInsights, InsightsError } from "./news/insights.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

app.post("/api/scan", async (req, res) => {
  try {
    res.json(await scanSite(req.body?.urls ?? req.body?.url, { zomatoUrls: req.body?.zomatoUrls, brand: req.body?.brand }));
  } catch (err) {
    const status = err instanceof ScanError ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong while scanning that site." });
  }
});

app.post("/api/brand", async (req, res) => {
  try {
    res.json(await findBrandLinks(req.body?.name));
  } catch (err) {
    const status = err instanceof BrandSearchError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong searching for that brand." });
  }
});

app.post("/api/zomato", async (req, res) => {
  try {
    res.json(await lookupZomatoOutlets(req.body?.urls ?? req.body?.url));
  } catch (err) {
    const status = err instanceof ZomatoError ? err.status : 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Something went wrong looking up Zomato ratings." });
  }
});

app.post("/api/sales", async (req, res) => {
  try {
    res.json((await fetchCompanySales(req.body?.brand)) || { figures: [] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Couldn't look up revenue figures." });
  }
});

app.post("/api/news", async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await buildNewsReport({ query: b.query, region: b.region, days: b.days, deep: b.deep, fresh: b.fresh }));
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

app.listen(PORT, () => {
  console.log(`🍦 Ice Cream Scout running at http://localhost:${PORT}`);
  console.log(`📰 News & Trends at http://localhost:${PORT}/news.html`);
});
