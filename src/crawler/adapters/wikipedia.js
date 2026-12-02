// Wikipedia's "List of ice cream brands" (CC BY-SA): brand names with their country, plus each linked article's
// Wikidata id (read from the article page), so these brands join up with the Wikidata adapter's records.
// Reads ordinary /wiki/ pages only; robots.txt closes /w/ (the API) to crawlers and that is respected.
import * as cheerio from "cheerio";
import { politeFetch } from "../http.js";
import { normalizeCountry } from "../../db/normalize.js";

export const LIST_URL = "https://en.wikipedia.org/wiki/List_of_ice_cream_brands";

/** "Amul (India)[1]" list items -> [{ name, country, articleUrl }]. Items without a "(Country)" aren't brands. */
export function parseBrandList(html, baseUrl = LIST_URL) {
  const $ = cheerio.load(html);
  const out = [];
  $("#mw-content-text ul li").each((_, el) => {
    const li = $(el);
    if (li.closest(".navbox, .reflist, .references, .toc, #toc, .sidebar, .hatnote, .vector-toc").length) return;
    const text = li.clone().children("ul").remove().end().text().replace(/\[\d+\]/g, "").replace(/\s+/g, " ").trim();
    const m = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(text);
    if (!m) return;
    const link = li.children("a").first();
    const href = link.attr("href");
    const isArticle = href && !link.hasClass("new") && /\/wiki\/[^:]+$/.test(href);
    out.push({
      name: m[1].trim(),
      country: normalizeCountry(m[2].split(/[,/]| and /)[0]),
      articleUrl: isArticle ? new URL(href, baseUrl).toString() : null,
    });
  });
  return out;
}

/** The Wikidata id an article links to in its sidebar ("Wikidata item"). */
export function wikidataIdFromArticle(html) {
  const $ = cheerio.load(html);
  const href = $("#t-wikibase a").attr("href") || "";
  return /\/(Q\d+)$/.exec(href)?.[1] ?? null;
}

export default {
  name: "wikipedia",
  description: "Wikipedia's List of ice cream brands: names and countries, linked to Wikidata ids",
  async run(ctx) {
    const brands = parseBrandList(await politeFetch(LIST_URL));
    ctx.log(`${brands.length} brands listed on Wikipedia.`);
    const start = ctx.checkpoint?.index ?? 0;
    for (let i = start; i < brands.length; i++) {
      const b = brands[i];
      let wikidataId = null;
      const url = b.articleUrl || `${LIST_URL}#${encodeURIComponent(b.name)}`;
      // Skip the article fetch for brands read recently; emit() would skip the record anyway.
      const fresh = ctx.staleDays > 0 && (await ctx.store.freshUrls("wikipedia", [url], ctx.staleDays)).size > 0;
      if (b.articleUrl && !fresh) {
        try {
          wikidataId = wikidataIdFromArticle(await politeFetch(b.articleUrl));
        } catch (err) {
          ctx.log(`couldn't read ${b.articleUrl}: ${err.message}`);
        }
      }
      const keepGoing = await ctx.emit({
        sourceName: "wikipedia",
        url,
        raw: { ...b, wikidataId },
        brand: { name: b.name, country: b.country, wikidataId },
      });
      if (!keepGoing) {
        await ctx.saveCheckpoint({ index: i + 1 });
        return true;
      }
    }
    await ctx.saveCheckpoint({ index: 0 });
    return false;
  },
};
