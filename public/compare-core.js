// Compare: the pure parts, shared by the page (window.CompareCore) and the tests (loaded with node:vm).
//   - the tray's items and the URL that shares a comparison (?compare=b:12,f:kesar%20pista&w=quality:30,...)
//   - the transparent score: five pillars, each from measured values only, weighted by the sliders
//   - the CSV export
// Missing data is never a 0: a pillar without data is "no data" and is left out of that item's score; an item
// whose pillars with data carry less than half of the total weight (or fewer than two pillars) is "not ranked".
(function (root) {
  "use strict";

  const TYPES = { b: "brand", c: "company", p: "product", f: "flavour" };
  const PREFIX = { brand: "b", company: "c", product: "p", flavour: "f" };
  const GROUP_ORDER = ["brand", "company", "product", "flavour"];
  const GROUP_LABEL = { brand: "Brands", company: "Companies", product: "Products", flavour: "Flavours" };

  // ------------------------------------------------------------------------------------------- items + URL
  /** { type, id?, name?, label? } -> "b:12" / "f:kesar pista". */
  function itemKey(item) {
    const p = PREFIX[item.type];
    if (!p) return null;
    if (item.type === "flavour") {
      const name = String(item.name ?? item.id ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      return name.length >= 2 ? `f:${name}` : null;
    }
    const id = Number(item.id);
    return Number.isInteger(id) && id > 0 ? `${p}:${id}` : null;
  }

  /** "b:12" -> { key, type, id } / "f:kesar pista" -> { key, type, name }, or null. */
  function parseKey(key) {
    const m = String(key ?? "").trim().match(/^([bcpf]):(.+)$/i);
    if (!m) return null;
    const type = TYPES[m[1].toLowerCase()];
    if (type === "flavour") {
      const name = m[2].trim().replace(/\s+/g, " ").toLowerCase();
      return name.length >= 2 ? { key: `f:${name}`, type, name } : null;
    }
    const id = Number(m[2]);
    return Number.isInteger(id) && id > 0 ? { key: `${m[1].toLowerCase()}:${id}`, type, id } : null;
  }

  // ------------------------------------------------------------------------------------------- pillars
  const PILLARS = ["quality", "value", "health", "popularity", "range"];
  const PILLAR_LABEL = { quality: "Quality", value: "Value", health: "Health", popularity: "Popularity", range: "Range" };
  const PILLAR_HELP = {
    quality: "more milk solids and milk fat, less vegetable fat, fewer stabilisers and emulsifiers (ingredient shares)",
    value: "lower price per 100 ml / 100 g (in INR)",
    health: "less sugar and saturated fat per 100 g",
    popularity: "Zomato rating × reviews, number of outlets, number of countries",
    range: "number of flavours (brands, companies) or of brands making it (flavours)",
  };
  const DEFAULT_WEIGHTS = { quality: 30, value: 20, health: 20, popularity: 15, range: 15 };

  /** "quality:30,value:20,..." <-> { quality: 30, ... }; unknown names ignored, values clamped to 0..100. */
  function encodeWeights(w) {
    return PILLARS.map((p) => `${p}:${Math.round(Number(w?.[p] ?? DEFAULT_WEIGHTS[p]))}`).join(",");
  }
  function decodeWeights(text) {
    const out = { ...DEFAULT_WEIGHTS };
    for (const part of String(text ?? "").split(",")) {
      const [k, v] = part.split(":");
      if (PILLARS.includes(k) && v !== undefined && v !== "" && Number.isFinite(Number(v))) out[k] = Math.max(0, Math.min(100, Math.round(Number(v))));
    }
    return out;
  }

  /** The query string part for a comparison: "compare=b%3A12%2Cf%3Akesar%20pista&w=quality%3A30,...". */
  function buildCompareQuery(keys, weights) {
    const params = new URLSearchParams();
    const clean = [...new Set((keys || []).map((k) => parseKey(k)?.key).filter(Boolean))];
    if (clean.length) params.set("compare", clean.join(","));
    if (weights && encodeWeights(weights) !== encodeWeights(DEFAULT_WEIGHTS)) params.set("w", encodeWeights(weights));
    return params.toString();
  }
  /** A search string or URL -> { keys, weights } (weights default when absent). */
  function parseCompareQuery(search) {
    const text = String(search ?? "");
    const query = text.includes("?") ? text.slice(text.indexOf("?") + 1) : text.replace(/^#/, "");
    const params = new URLSearchParams(query.split("#")[0]);
    const keys = [];
    for (const part of String(params.get("compare") || "").split(",")) {
      const k = parseKey(part)?.key;
      if (k && !keys.includes(k)) keys.push(k);
    }
    return { keys, weights: decodeWeights(params.get("w")) };
  }

  /** Items -> [{ type, label, items }] in brand, company, product, flavour order (only groups that have items). */
  function groupItems(items) {
    return GROUP_ORDER.map((type) => ({ type, label: GROUP_LABEL[type], items: (items || []).filter((i) => i.type === type) })).filter((g) => g.items.length);
  }

  // ------------------------------------------------------------------------------------------- measures
  // Each measure: which pillar, how to read it from a compare item (null = no data), and whether more is better.
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const val = (v) => (isNum(v) ? v : null);
  const MEASURES = [
    { id: "dairy", pillar: "quality", label: "milk solids + milk fat", unit: "%", higher: true, get: (i) => (i.ingredients ? val(i.ingredients.ratios.dairy + i.ingredients.ratios.milkFat) : null), best: "highest milk solids", worst: "lowest milk solids" },
    { id: "vegFat", pillar: "quality", label: "vegetable fat", unit: "%", higher: false, get: (i) => (i.ingredients ? val(i.ingredients.ratios.vegFat) : null), best: "least vegetable fat", worst: "most vegetable fat" },
    { id: "additives", pillar: "quality", label: "stabilisers / emulsifiers", unit: "%", higher: false, get: (i) => (i.ingredients ? val(i.ingredients.ratios.stabilisers) : null), best: "fewest additives", worst: "most additives" },
    { id: "price", pillar: "value", label: "price per 100 ml/g", unit: "₹", higher: false, get: (i) => val(i.price?.inrPer100), best: "lowest price", worst: "highest price", mid: "mid price" },
    { id: "sugar", pillar: "health", label: "sugar per 100 g", unit: "g", higher: false, get: (i) => val(i.nutrition?.sugar), best: "least sugar", worst: "most sugar" },
    { id: "satFat", pillar: "health", label: "saturated fat per 100 g", unit: "g", higher: false, get: (i) => val(i.nutrition?.satFat), best: "least saturated fat", worst: "most saturated fat" },
    { id: "zomato", pillar: "popularity", label: "Zomato rating × log(reviews)", unit: "", higher: true, get: (i) => (i.popularity?.zomato?.rating ? i.popularity.zomato.rating * Math.log10((i.popularity.zomato.reviews || 0) + 10) : null), best: "best rated", worst: "lowest rated" },
    { id: "outlets", pillar: "popularity", label: "Zomato outlets", unit: "", higher: true, get: (i) => val(i.popularity?.zomato?.outlets), best: "most outlets", worst: "fewest outlets" },
    { id: "countries", pillar: "popularity", label: "countries sold in", unit: "", higher: true, get: (i) => val(i.popularity?.countries ?? i.range?.countries), best: "sold in the most countries", worst: "sold in the fewest countries" },
    { id: "flavours", pillar: "range", label: "flavours", unit: "", higher: true, get: (i) => (i.type === "flavour" ? val(i.range?.brands) : i.type === "product" ? null : val(i.range?.flavours)), best: "widest range", worst: "narrowest range" },
  ];

  /**
   * Scores one group of like items: [{ key, total, ranked, rank, pillars: { p: { score, parts } }, reason, missing }].
   * Measures are normalised across the group (min..max -> 0..1, flipped when less is better; all equal -> 0.5).
   */
  function scoreItems(items, weights = DEFAULT_WEIGHTS) {
    const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
    const list = (items || []).filter((i) => !i.missing);
    const ranges = {};
    for (const m of MEASURES) {
      const vs = list.map((i) => m.get(i)).filter(isNum);
      ranges[m.id] = vs.length ? { min: Math.min(...vs), max: Math.max(...vs), n: vs.length } : null;
    }
    const totalWeight = PILLARS.reduce((s, p) => s + Math.max(0, w[p] || 0), 0);
    const scored = list.map((item) => {
      const pillars = {};
      for (const p of PILLARS) {
        const parts = [];
        for (const m of MEASURES.filter((x) => x.pillar === p)) {
          const v = m.get(item);
          if (!isNum(v)) continue;
          const r = ranges[m.id];
          const norm = r.max === r.min ? 0.5 : (v - r.min) / (r.max - r.min);
          parts.push({ id: m.id, value: v, norm: m.higher ? norm : 1 - norm, tied: r.max === r.min, n: r.n });
        }
        pillars[p] = parts.length ? { score: Math.round((parts.reduce((s, x) => s + x.norm, 0) / parts.length) * 100), parts } : { score: null, parts: [] };
      }
      const withData = PILLARS.filter((p) => pillars[p].score != null && (w[p] || 0) > 0);
      const weightWithData = withData.reduce((s, p) => s + w[p], 0);
      const missing = PILLARS.filter((p) => pillars[p].score == null && (w[p] || 0) > 0);
      const ranked = totalWeight > 0 && withData.length >= 2 && weightWithData >= totalWeight / 2;
      const total = weightWithData > 0 ? Math.round((withData.reduce((s, p) => s + w[p] * pillars[p].score, 0) / weightWithData) * 10) / 10 : null;
      return { key: item.key, name: item.name, type: item.type, total: ranked ? total : null, ranked, rank: null, pillars, missing, weightShare: totalWeight ? weightWithData / totalWeight : 0 };
    });
    const order = scored.filter((s) => s.ranked).sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name)));
    order.forEach((s, i) => (s.rank = i + 1));
    for (const s of scored) s.reason = explain(s, w, order.length);
    return scored;
  }

  const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;

  /** "ranks 2nd: highest milk solids, mid price" / "not ranked: no data for value, health". */
  function explain(s, w, rankedCount) {
    if (!s.ranked) {
      return `not ranked: ${s.missing.length ? `no data for ${s.missing.map((p) => PILLAR_LABEL[p].toLowerCase()).join(", ")}` : "too little data"}`;
    }
    const phrases = [];
    const candidates = [];
    for (const p of PILLARS) {
      if (!(w[p] > 0)) continue;
      for (const part of s.pillars[p].parts) {
        if (part.n < 2 || part.tied) continue;
        const m = MEASURES.find((x) => x.id === part.id);
        const text = part.norm >= 0.999 ? m.best : part.norm <= 0.001 ? m.worst : m.mid || null;
        if (text) candidates.push({ text, weight: w[p] * Math.abs(part.norm - 0.5) + (m.mid && !(part.norm >= 0.999 || part.norm <= 0.001) ? 0.1 : 0) });
      }
    }
    candidates.sort((a, b) => b.weight - a.weight);
    for (const c of candidates) if (phrases.length < 3 && !phrases.includes(c.text)) phrases.push(c.text);
    const head = rankedCount === 1 ? "ranks 1st (only ranked item)" : `ranks ${ordinal(s.rank)} of ${rankedCount}`;
    const gaps = s.missing.length ? `; no data for ${s.missing.map((p) => PILLAR_LABEL[p].toLowerCase()).join(", ")}` : "";
    return `${head}${phrases.length ? `: ${phrases.join(", ")}` : ""}${gaps}`;
  }

  // ------------------------------------------------------------------------------------------- CSV
  const CATS = ["dairy", "milkFat", "vegFat", "sugar", "cocoa", "fruit", "nuts", "stabilisers", "other"];
  function csvCell(v) {
    if (v == null) return "";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  /** The comparison as CSV text: one row per item, its measured values ("" = no data), pillar scores, rank, why. */
  function toCsv(items, weights, fx) {
    const head = [
      "group", "type", "key", "name", "detail", "rank", "score", "why",
      ...PILLARS.map((p) => `${p}_score`),
      ...CATS.map((c) => `ingredients_${c}_pct`), "ingredients_kind", "ingredients_confidence", "ingredients_products",
      "kcal_100g", "fat_100g", "sat_fat_100g", "sugar_100g", "protein_100g", "nutrition_products",
      "price_inr_per_100", "price_min_inr", "price_max_inr", "price_original", "fx_date", "fx_source",
      "products", "flavours", "countries", "brands", "zomato_rating", "zomato_reviews", "zomato_outlets", "segment",
    ];
    const rows = [head];
    for (const g of groupItems(items)) {
      const scores = new Map(scoreItems(g.items, weights).map((s) => [s.key, s]));
      for (const i of g.items) {
        const s = scores.get(i.key) || {};
        const ing = i.ingredients;
        const orig = (i.price?.original || []).map((o) => `${o.median} ${o.currency}`).join("; ");
        rows.push([
          g.label, i.type, i.key, i.name, i.subtitle || "", s.rank ?? "not ranked", s.total ?? "", s.reason || (i.missing ? "not found or hidden" : ""),
          ...PILLARS.map((p) => s.pillars?.[p]?.score ?? ""),
          ...CATS.map((c) => (ing ? ing.ratios[c] : "")), ing?.kind || "", ing?.confidence || "", ing?.products ?? "",
          i.nutrition?.kcal ?? "", i.nutrition?.fat ?? "", i.nutrition?.satFat ?? "", i.nutrition?.sugar ?? "", i.nutrition?.protein ?? "", i.nutrition?.products ?? "",
          i.price?.inrPer100 ?? "", i.price?.min ?? "", i.price?.max ?? "", orig, fx?.date || "", fx?.source || "",
          i.products ?? "", i.range?.flavours ?? "", i.range?.countries ?? "", i.range?.brands ?? "",
          i.popularity?.zomato?.rating ?? "", i.popularity?.zomato?.reviews ?? "", i.popularity?.zomato?.outlets ?? "", i.segment || "",
        ]);
      }
    }
    return rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
  }

  root.CompareCore = {
    TYPES, GROUP_ORDER, GROUP_LABEL, PILLARS, PILLAR_LABEL, PILLAR_HELP, DEFAULT_WEIGHTS, MEASURES, CATS,
    itemKey, parseKey, encodeWeights, decodeWeights, buildCompareQuery, parseCompareQuery, groupItems, scoreItems, toCsv,
  };
})(typeof window !== "undefined" ? window : globalThis);
