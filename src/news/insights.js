// Optional AI takeaways for a News & Trends report (needs GEMINI_API_KEY).
// The page asks for these after the report is on screen, so a slow model never delays the report.
import { createRequire } from "node:module";
import { generateWithFallback } from "../gemini.js";

const require = createRequire(import.meta.url);
let myBrand = null;
try {
  myBrand = require("../myBrand.json");
} catch {}

export class InsightsError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

export async function generateInsights(input = {}) {
  if (!process.env.GEMINI_API_KEY) throw new InsightsError("AI takeaways need GEMINI_API_KEY in .env.", 501);
  const stories = (Array.isArray(input.stories) ? input.stories : []).slice(0, 25);
  if (!stories.length) throw new InsightsError("Nothing to summarise yet.");
  const terms = (list) => (Array.isArray(list) ? list : []).slice(0, 12).map((t) => `${clip(t.term, 40)} (${Number(t.stories) || 0} stories)`).join(", ");

  const storyLines = stories
    .map((s) => `[${clip(s.id, 6)}] ${clip(s.headline, 160)} — ${Number(s.articles) || 1} articles, ${clip(s.category, 40)}, ${clip(s.region, 15)}, latest ${clip(s.latest, 10)}`)
    .join("\n");
  const brandLine = myBrand?.name
    ? `The reader works at ${myBrand.name}${myBrand.city ? ` (${myBrand.city})` : ""}, an ice cream brand whose range includes: ${(myBrand.products || []).map((p) => p.flavor).slice(0, 12).join(", ")}.`
    : "The reader works at an Indian ice cream brand.";

  const prompt = `You are a sharp market analyst for the ice cream industry. ${brandLine}

Below is a news scan${input.query ? ` for "${clip(input.query, 80)}"` : " of the ice cream industry"} covering the last ${Number(input.days) || 14} days. Each line is one story (several articles about the same event are grouped; more articles = bigger story).

STORIES
${storyLines}

MOST-MENTIONED
Flavours: ${terms(input.flavours) || "none"}
Ingredients/formulation: ${terms(input.ingredients) || "none"}
Brands: ${terms(input.brands) || "none"}

Write a short briefing using ONLY the information above. Do not invent numbers, companies or events.
Respond with ONLY valid JSON:
{
  "takeaways": [ { "point": string, "stories": [string] } ],   // 3-5 items; "stories" = the [ids] that support the point
  "watch": [ string ]                                           // 1-3 hypotheses worth testing for the reader's brand, each phrased as a hypothesis ("Worth testing whether...") - never as a proven conclusion
}
Keep each point under 35 words. Plain English, no hype.`;

  const { response, model } = await generateWithFallback({
    contents: prompt,
    config: { responseMimeType: "application/json", temperature: 0.3 },
  });
  const raw = (response.text || "").trim().replace(/^```(json)?/i, "").replace(/```$/, "").trim();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new InsightsError("The AI returned something unreadable. Try again.", 502);
  }
  const ids = new Set(stories.map((s) => String(s.id)));
  return {
    model,
    takeaways: (data.takeaways || []).slice(0, 5).map((t) => ({
      point: clip(t.point, 300),
      stories: (t.stories || []).map((x) => String(x).replace(/[[\]]/g, "")).filter((x) => ids.has(x)).slice(0, 4),
    })),
    watch: (data.watch || []).slice(0, 3).map((w) => clip(w, 300)),
  };
}
