// Smoke-checks every page and endpoint of a running deployment.
//   node scripts/check-endpoints.js [--base=http://localhost:3000] [--live]
// --live also calls the endpoints that spend search / model credits (brand links, scan, Zomato, news, sales).
// A Vercel preview behind Deployment Protection needs VERCEL_AUTOMATION_BYPASS_SECRET in the environment.
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const BASE = String(args.base || "http://localhost:3000").replace(/\/$/, "");
const LIVE = Boolean(args.live);
const headers = process.env.VERCEL_AUTOMATION_BYPASS_SECRET ? { "x-vercel-protection-bypass": process.env.VERCEL_AUTOMATION_BYPASS_SECRET } : {};

const results = [];
async function check(name, path, { method = "GET", body, expect = 200, test } = {}) {
  const started = Date.now();
  let status = 0;
  let note = "";
  let ok = false;
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
    });
    status = res.status;
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    ok = [].concat(expect).includes(status);
    if (ok && test) {
      const r = test(data);
      ok = r !== false;
      if (typeof r === "string") note = r;
    } else if (!ok) {
      note = typeof data === "object" ? JSON.stringify(data).slice(0, 120) : String(text).slice(0, 120).replace(/\s+/g, " ");
    }
    results.push({ name, ok, status, ms: Date.now() - started, note, data });
    return data;
  } catch (err) {
    results.push({ name, ok: false, status, ms: Date.now() - started, note: err.message });
    return null;
  }
}

const has = (cond, note) => (cond ? note : false);

await check("home page", "/", { test: (t) => has(String(t).includes("Search by flavour"), "has the flavour tab") });
await check("database page", "/database.html");
await check("news page", "/news.html");
await check("format.js", "/format.js", { test: (t) => has(String(t).includes("formatDate"), "") });
await check("flavour.js", "/flavour.js");

const stats = await check("db stats", "/api/db/stats", { test: (d) => has(d.products > 0 || d.counts?.products > 0 || JSON.stringify(d).includes("products"), JSON.stringify(d).slice(0, 100)) });
const search = await check("db search", "/api/db/search?q=haagen", { test: (d) => has(JSON.stringify(d).length > 50, `${JSON.stringify(d).slice(0, 80)}…`) });
const companyId = (JSON.stringify(search).match(/"companyId":(\d+)/) || JSON.stringify(search).match(/"id":(\d+)/) || [])[1];
if (companyId) await check("db company", `/api/db/company?id=${companyId}`);
await check("db flavours", "/api/db/flavours?family=Chocolate");
await check("db unknown route", "/api/db/nope", { expect: 404 });
await check("methodology page", "/methodology.html", { test: (t) => has(String(t).includes("How we compare"), "") });
await check("db methodology", "/api/db/methodology", { test: (d) => has(d.minN === 3 && d.mapping?.length > 5 && d.fx?.rates?.EUR, `${d.mapping?.length} mapping rules, fx ${d.fx?.date}`) });
await check("db compare", "/api/db/compare?items=b:47,f:pistachio", {
  test: (d) => has(d.items?.length === 2 && d.items.every((i) => i.views?.verified?.metrics?.products), `${d.items?.map((i) => `${i.name} ${i.views?.verified?.metrics?.products?.value}`).join(", ")}`),
});
await check("db compare-sources", "/api/db/compare-sources?item=b:47&field=sugar_100g&mode=verified", {
  test: (d) => has(d.metric && d.metric.sources.length === d.metric.sourcesTotal && d.metric.sources.every((s) => s.url && s.license), `${d.metric?.sourcesTotal} sources`),
});
// The default weights rank Amul, Havmor, Vadilal and Häagen-Dazs (ranking code from the served compare-core.js).
{
  const core = await fetch(`${BASE}/compare-core.js`, { headers }).then((r) => r.text()).catch(() => "");
  const sandbox = { URLSearchParams };
  sandbox.window = sandbox;
  try { (await import("node:vm")).runInNewContext(core, sandbox); } catch {}
  const C = sandbox.CompareCore;
  await check("compare default ranking", `/api/db/compare?items=${encodeURIComponent("b:392,b:478,b:600,b:47")}`, {
    test: (d) => {
      const s = C?.scoreItems(d.items, C.DEFAULT_WEIGHTS, { type: "brand" });
      const rows = s?.items || [];
      return has(rows.length === 4 && rows.every((r) => r.ranked) && C.DEFAULT_WEIGHTS.popularity === 0,
        rows.map((r) => `${r.rank ?? "–"} ${r.name}`).join(", ") + ` on ${s?.formula.pillars.flatMap((p) => p.fields).join(" ")}`);
    },
  });
}

const lookup = await check("brand lookup (DB)", `/api/db/lookup?name=${encodeURIComponent("Ben & Jerry's")}`, {
  test: (d) => {
    const products = d.products || [];
    const withList = products.filter((p) => p.ingredientList?.length).length;
    const withNutrition = products.filter((p) => p.nutrition).length;
    const withPct = products.filter((p) => p.ingredientList?.some((i) => i.percent != null)).length;
    return has(d.found && products.length > 0, `${products.length} flavours · ${withList} ranked ingredients · ${withPct} with % · ${withNutrition} nutrition`);
  },
});
await check("brand lookup, few products", `/api/db/lookup?name=${encodeURIComponent("Gelato Italiano")}`, {
  test: (d) => has(d.found === false || d._meta?.fewProducts !== undefined, d.found ? `fewProducts=${d._meta?.fewProducts}` : "not stored"),
});

await check("flavour search", "/api/flavour?q=pistache", {
  test: (d) => has(d.total > 0 && d.countries?.length > 0, `${d.total} products · ${d.countries?.length} countries · family ${d.family}`),
});
await check("flavour search (German)", "/api/flavour?q=Erdbeere", { test: (d) => has(d.family === "Strawberry" && d.total > 0, `${d.total} products`) });
await check("flavour search, country", "/api/flavour?q=chocolate&country=India", { test: (d) => has(d.countries?.every((c) => c.country === "India") ?? true, `${d.total} products`) });
await check("flavour search, phrase", "/api/flavour?q=moose%20tracks", { test: (d) => has(d.mode === "phrase", `${d.total} products`) });
await check("flavour search, too short", "/api/flavour?q=a", { expect: 400 });
for (const q of ["kesar pista", "rajbhog", "sitaphal", "tender coconut"]) {
  await check(`flavour search, Indian (${q})`, `/api/flavour?q=${encodeURIComponent(q)}&country=India`, { test: (d) => has(d.family && d.total > 0, `${d.family} · ${d.total} products`) });
}
await check("competitors page", "/competitors.html", { test: (d) => has(String(d).includes("cmp-filters"), "has the filters") });
await check("competitors (India)", "/api/db/competitors?country=India", { test: (d) => has(d.total > 0 && d.brands.some((b) => b.segment), `${d.total} brands · ${d.brands.filter((b) => b.flavours > 0).length} with flavours`) });
await check("competitors, city + segment", "/api/db/competitors?country=India&city=Bengaluru&segment=mass", { test: (d) => has(d.brands.every((b) => b.segment === "mass"), `${d.total} brands`) });
await check("competitors, bad segment", "/api/db/competitors?segment=luxury", { expect: 400 });
await check("flavour search, wrong method", "/api/flavour?q=vanilla", { method: "POST", body: {}, expect: [404, 405] });

if (LIVE) {
  await check("flavour online (cached after the first)", "/api/flavour?q=kesar&online=1", { test: (d) => has(d.online, JSON.stringify(d.online)) });
  await check("brand links", "/api/brand", { method: "POST", body: { name: "Amul" }, test: (d) => has(d.website, d.website) });
  await check("zomato", "/api/zomato", { method: "POST", body: { urls: [] }, expect: 400 });
  await check("news", "/api/news", { method: "POST", body: {}, test: (d) => has(d, "") });
}

const width = Math.max(...results.map((r) => r.name.length));
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(width)}  ${String(r.status).padStart(3)}  ${String(r.ms).padStart(5)} ms  ${r.note}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed against ${BASE}${LIVE ? " (with live endpoints)" : ""}.`);
void stats;
void lookup;
process.exitCode = failed ? 1 : 0;
