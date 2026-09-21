// Replaces global fetch with a stub that answers Google News / Bing RSS requests from the
// real responses captured in test/fixtures (19-20 Sep 2026). Everything else gets a 403.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = path.join(here, "fixtures");
const gq = JSON.parse(fs.readFileSync(path.join(fx, "gnews/_queries.json"), "utf8"));
const bq = JSON.parse(fs.readFileSync(path.join(fx, "bing/_queries.json"), "utf8"));
const byGoogleQuery = new Map(Object.entries(gq).map(([name, v]) => [v.q.replace(/\s+/g, " ").trim(), name]));
const byBingQuery = new Map(Object.entries(bq).map(([name, v]) => [`${v.q}|${v.mkt}`, name]));
const log = [];
globalThis.__mockLog = log;

globalThis.fetch = async (url) => {
  const u = new URL(url);
  const xmlResponse = (file) => new Response(fs.readFileSync(file), { status: 200, headers: { "content-type": "application/xml" } });
  if (u.hostname === "news.google.com" && u.pathname === "/rss/search") {
    const q = u.searchParams.get("q").replace(/ when:\d+d$/, "").replace(/\s+/g, " ").trim();
    const name = byGoogleQuery.get(q);
    log.push(["google", name || "MISSING", q.slice(0, 60)]);
    if (name) return xmlResponse(path.join(fx, "gnews", name + ".xml"));
    // Unknown focused query: answer with a keyword-filtered mix of all captured feeds (like Google would).
    const words = q.toLowerCase().replace(/\(.*\)/g, " ").replace(/"/g, "").split(/\s+/).filter((w) => w.length > 2);
    const all = Object.keys(gq).map((n) => fs.readFileSync(path.join(fx, "gnews", n + ".xml"), "utf8"));
    const items = all.flatMap((x) => x.split("<item>").slice(1).map((s) => "<item>" + s.split("</item>")[0] + "</item>"));
    const hits = items.filter((it) => words.every((w) => it.toLowerCase().includes(w)));
    const body = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${hits.slice(0, 100).join("")}</channel></rss>`;
    return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
  }
  if (u.hostname === "www.bing.com") {
    const key = `${u.searchParams.get("q")}|${u.searchParams.get("mkt")}`;
    const name = byBingQuery.get(key);
    log.push(["bing", name || "MISSING", key]);
    if (name) return xmlResponse(path.join(fx, "bing", name + ".xml"));
    return new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title></channel></rss>`, { status: 200 });
  }
  log.push(["other", u.hostname]);
  return new Response("blocked in offline test", { status: 403 });
};

