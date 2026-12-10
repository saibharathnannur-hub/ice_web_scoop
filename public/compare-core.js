// Compare: the pure parts, shared by the page (window.CompareCore) and the tests (loaded with node:vm).
//   - the tray's items and the URL that shares a comparison (?compare=b:12,f:kesar%20pista&w=...&x=...&m=all)
//   - the ranking: an exact, shown formula over verified values only
//   - the HTML of the panel's tables and charts: every number carries data-src (its metric, whose sources the page
//     shows on click) or data-score (its formula), and every chart mark carries data-chart with the same value as
//     the table, so tests can prove charts equal tables
//   - the CSV exports
// Missing data is never a 0. By default a ranking field is used only when every item in the group has a verified
// value for it; the fields left out are listed with the items that lack them. In strict mode an item missing a
// weighted field is "not ranked" instead. No value is ever imputed.
(function (root) {
  "use strict";

  const TYPES = { b: "brand", c: "company", p: "product", f: "flavour" };
  const PREFIX = { brand: "b", company: "c", product: "p", flavour: "f" };
  const GROUP_ORDER = ["brand", "company", "product", "flavour"];
  const GROUP_LABEL = { brand: "Brands", company: "Companies", product: "Products", flavour: "Flavours" };
  const MODES = ["verified", "all"];

  // ------------------------------------------------------------------------------------------- fields
  const CATS = ["dairy", "milkFat", "vegFat", "sugar", "cocoa", "fruit", "nuts", "stabilisers", "other", "unmapped"];
  const CAT_LABEL = {
    dairy: "Milk solids / dairy", milkFat: "Milk fat", vegFat: "Vegetable fat", sugar: "Sugar", cocoa: "Cocoa", fruit: "Fruit",
    nuts: "Nuts", stabilisers: "Stabilisers / emulsifiers", other: "Other (water, egg, flavourings, cereals…)", unmapped: "Unmapped", notStated: "Not stated",
  };
  const FIELD = {
    products: { label: "Products in our data", digits: 0 },
    flavours: { label: "Flavours in our data", digits: 0, better: "higher" },
    brands: { label: "Brands making it", digits: 0, better: "higher" },
    countries: { label: "Countries sold in (from product labels)", digits: 0, better: "higher" },
    milk_pct: { label: "Milk solids + milk fat (% of recipe)", unit: "%", better: "higher" },
    vegfat_listed: { label: "Products listing vegetable fat", unit: "%", better: "lower", digits: 0 },
    additives: { label: "Stabilisers / emulsifiers listed (count)", better: "lower" },
    price_100g: { label: "Price per 100 g (₹)", unit: "₹", digits: 2, better: "lower", prefix: true },
    price_100ml: { label: "Price per 100 ml (₹)", unit: "₹", digits: 2, better: "lower", prefix: true },
    zomato_rating: { label: "Zomato rating (outlet-level, review-weighted)", unit: "★", better: "higher" },
    zomato_reviews: { label: "Zomato reviews (sum over matched outlets)", digits: 0 },
    zomato_outlets: { label: "Zomato outlets matched", digits: 0, better: "higher" },
    ing_notStated: { label: "Not stated (% of recipe)", unit: "%" },
  };
  for (const c of CATS) FIELD[`ing_${c}`] = { label: `${CAT_LABEL[c]} (% of recipe)`, unit: "%" };
  for (const per of ["100g", "100ml"]) {
    const p = per === "100g" ? "100 g" : "100 ml";
    FIELD[`kcal_${per}`] = { label: `Energy (kcal / ${p})` };
    FIELD[`fat_${per}`] = { label: `Fat (g / ${p})`, unit: " g" };
    FIELD[`satfat_${per}`] = { label: `Saturated fat (g / ${p})`, unit: " g", better: "lower" };
    FIELD[`sugar_${per}`] = { label: `Sugar (g / ${p})`, unit: " g", better: "lower" };
    FIELD[`protein_${per}`] = { label: `Protein (g / ${p})`, unit: " g" };
  }

  // ------------------------------------------------------------------------------------------- pillars
  const PILLARS = ["quality", "value", "health", "popularity", "range"];
  const PILLAR_LABEL = { quality: "Quality", value: "Value", health: "Health", popularity: "Popularity", range: "Range" };
  // Popularity (Zomato, countries) defaults to 0: Zomato data is sparse, so it is opt-in.
  const DEFAULT_WEIGHTS = { quality: 30, value: 20, health: 20, popularity: 0, range: 15 };
  // Each pillar's fields; "{u}" is the group's basis (g or ml) so price and nutrition are compared like for like.
  const PILLAR_FIELDS = {
    quality: ["milk_pct", "vegfat_listed", "additives"],
    value: ["price_100{u}"],
    health: ["sugar_100{u}", "satfat_100{u}"],
    popularity: ["zomato_rating", "zomato_outlets", "countries"],
    range: ["flavours"],
  };
  /** The fields that apply to a group type (Zomato only to brands and companies; range of a flavour = its brands). */
  function applicable(type, field) {
    if (field.startsWith("zomato_")) return type === "brand" || type === "company";
    if (field === "flavours") return type === "brand" || type === "company" || type === "flavour";
    if (field === "brands") return type === "flavour" || type === "company";
    return true;
  }
  function pillarFields(type, pillar, basis) {
    let list = PILLAR_FIELDS[pillar].map((f) => f.replace("{u}", pillar === "value" ? basis.price : basis.nutrition));
    if (pillar === "range") list = type === "flavour" ? ["brands"] : type === "product" ? [] : list;
    return list.filter((f) => applicable(type, f));
  }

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
  // Ranking fields a user can untick ("price", "sugar", "satfat" stand for both the 100 g and 100 ml field).
  const RANK_FIELDS = ["milk_pct", "vegfat_listed", "additives", "price", "sugar", "satfat", "zomato_rating", "zomato_outlets", "countries", "flavours", "brands"];
  const offKey = (field) => field.replace(/_100(g|ml)$/, "");
  function decodeOff(text) {
    return [...new Set(String(text ?? "").split(",").map((s) => s.trim()).filter((s) => RANK_FIELDS.includes(s)))];
  }

  /** The query string for a comparison: compare=..., w= (non-default weights), x= (unticked fields), m=all. */
  function buildCompareQuery(keys, weights, opts = {}) {
    const params = new URLSearchParams();
    const clean = [...new Set((keys || []).map((k) => parseKey(k)?.key).filter(Boolean))];
    if (clean.length) params.set("compare", clean.join(","));
    if (weights && encodeWeights(weights) !== encodeWeights(DEFAULT_WEIGHTS)) params.set("w", encodeWeights(weights));
    const off = decodeOff((opts.off || []).join(","));
    if (off.length) params.set("x", off.join(","));
    if (opts.mode === "all") params.set("m", "all");
    return params.toString();
  }
  /** A search string or URL -> { keys, weights, off, mode }. */
  function parseCompareQuery(search) {
    const text = String(search ?? "");
    const query = text.includes("?") ? text.slice(text.indexOf("?") + 1) : text.replace(/^#/, "");
    const params = new URLSearchParams(query.split("#")[0]);
    const keys = [];
    for (const part of String(params.get("compare") || "").split(",")) {
      const k = parseKey(part)?.key;
      if (k && !keys.includes(k)) keys.push(k);
    }
    return { keys, weights: decodeWeights(params.get("w")), off: decodeOff(params.get("x")), mode: params.get("m") === "all" ? "all" : "verified" };
  }

  /** Items -> [{ type, label, items }] in brand, company, product, flavour order (only groups that have items). */
  function groupItems(items) {
    return GROUP_ORDER.map((type) => ({ type, label: GROUP_LABEL[type], items: (items || []).filter((i) => i.type === type) })).filter((g) => g.items.length);
  }

  // ------------------------------------------------------------------------------------------- ranking
  const metricOf = (item, mode, field) => item?.views?.[mode]?.metrics?.[field] || null;
  const okValue = (m) => (m && m.status === "ok" && typeof m.value === "number" && Number.isFinite(m.value) ? m.value : null);

  /** The group's basis for price and nutrition: the unit (g / ml) more of its items have verified values in. */
  function chooseBasis(items) {
    const count = (f) => items.filter((i) => !i.missing && okValue(metricOf(i, "verified", f)) != null).length;
    return {
      price: count("price_100ml") > count("price_100g") ? "ml" : "g",
      nutrition: count("sugar_100ml") + count("satfat_100ml") > count("sugar_100g") + count("satfat_100g") ? "ml" : "g",
    };
  }

  /**
   * Ranks one group of like items on VERIFIED values only.
   *   score  = Σ_p w_p · S_p / Σ_p w_p over the weighted pillars with at least one ticked field
   *   S_p    = 100 · mean over the pillar's ticked fields of norm_f
   *   norm_f = (x − min) / (max − min) over the ranked items (1 − that when less is better; 0.5 when all are equal)
   * Default: a ticked field is used only if EVERY item in the group has a verified value (n ≥ the minimum) for it;
   * the rest are listed in formula.leftOut with the items that lack them, and a pillar left with no field drops out
   * (formula.unused). So every item is ranked on the same fields. strict: true keeps every ticked field and leaves
   * an item missing one "not ranked". Nothing is imputed either way. Returns { basis, formula: { pillars:
   * [{ id, weight, fields }], totalWeight, leftOut: [{ field, pillar, lacking: [{ name, status, n }] }], unused,
   * strict }, items: [{ key, name, ranked, rank, total, pillars, norms, values, missing, reason }] }.
   */
  function scoreItems(items, weights = DEFAULT_WEIGHTS, { off = [], type = null, strict = false } = {}) {
    const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
    const list = (items || []).filter((i) => !i.missing);
    const groupType = type || list[0]?.type || "brand";
    const basis = chooseBasis(list);
    const offSet = new Set(off);
    const leftOut = [];
    const unused = [];
    const lackingOf = (f) => list.map((i) => ({ i, m: metricOf(i, "verified", f) })).filter(({ m }) => okValue(m) == null)
      .map(({ i, m }) => ({ name: i.name, status: m?.status || "no_data", n: m?.n ?? 0 }));
    const pillars = [];
    for (const p of PILLARS) {
      const weight = Math.max(0, Number(w[p]) || 0);
      const ticked = pillarFields(groupType, p, basis).filter((f) => !offSet.has(offKey(f)));
      if (!(weight > 0) || !ticked.length) continue;
      let fields = ticked;
      if (!strict) {
        fields = [];
        for (const f of ticked) {
          const lacking = lackingOf(f);
          if (lacking.length) leftOut.push({ field: f, pillar: p, lacking });
          else fields.push(f);
        }
        if (!fields.length) { unused.push({ id: p, weight }); continue; }
      }
      pillars.push({ id: p, weight, fields });
    }
    const fields = pillars.flatMap((p) => p.fields);
    const rows = list.map((item) => {
      const values = {};
      const missing = [];
      for (const f of fields) {
        const m = metricOf(item, "verified", f);
        const v = okValue(m);
        values[f] = v;
        if (v == null) missing.push({ field: f, status: m?.status || "no_data", n: m?.n ?? 0 });
      }
      return { key: item.key, name: item.name, type: item.type, values, missing, ranked: pillars.length > 0 && missing.length === 0 };
    });
    const ranked = rows.filter((r) => r.ranked);
    const ranges = {};
    for (const f of fields) {
      const vs = ranked.map((r) => r.values[f]);
      ranges[f] = vs.length ? { min: Math.min(...vs), max: Math.max(...vs) } : null;
    }
    const totalWeight = pillars.reduce((s, p) => s + p.weight, 0);
    for (const r of rows) {
      r.norms = {};
      r.pillars = {};
      r.total = null;
      r.rank = null;
      if (!r.ranked) continue;
      for (const f of fields) {
        const { min, max } = ranges[f];
        const raw = max === min ? 0.5 : (r.values[f] - min) / (max - min);
        r.norms[f] = FIELD[f]?.better === "lower" && max !== min ? 1 - raw : raw;
      }
      for (const p of pillars) r.pillars[p.id] = round(100 * (p.fields.reduce((s, f) => s + r.norms[f], 0) / p.fields.length), 1);
      r.total = round(pillars.reduce((s, p) => s + p.weight * r.pillars[p.id], 0) / totalWeight, 1);
    }
    // Competition ranking: equal scores share a rank (1, 1, 3).
    const order = [...ranked].sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name)));
    order.forEach((r, i) => (r.rank = i > 0 && order[i - 1].total === r.total ? order[i - 1].rank : i + 1));
    for (const r of rows) r.reason = explain(r, pillars, ranges, ranked.length);
    return { basis, formula: { pillars, totalWeight, leftOut, unused, strict }, items: rows };
  }
  const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
  const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
  const short = (f) => (FIELD[f]?.label || f).replace(/ \(.*\)$/, "").toLowerCase();

  function explain(r, pillars, ranges, rankedCount) {
    if (!pillars.length) return "not ranked: no weighted field has verified data for every item in this group";
    if (!r.ranked) {
      return `not ranked: ${r.missing.map((m) => `${short(m.field)} ${m.status === "insufficient" ? `has too few verified products (n=${m.n})` : "has no verified data"}`).join("; ")}`;
    }
    const phrases = [];
    if (rankedCount > 1) {
      const cands = [];
      for (const p of pillars) {
        for (const f of p.fields) {
          if (ranges[f].max === ranges[f].min) continue;
          const n = r.norms[f];
          const lowerBetter = FIELD[f]?.better === "lower";
          const top = n >= 0.999 ? (lowerBetter ? "lowest" : "highest") : n <= 0.001 ? (lowerBetter ? "highest" : "lowest") : null;
          cands.push({ text: top ? `${top} ${short(f)}` : `mid ${short(f)}`, weight: p.weight * Math.abs(n - 0.5) + (top ? 0.01 : 0) });
        }
      }
      cands.sort((a, b) => b.weight - a.weight);
      for (const c of cands) if (phrases.length < 3 && !phrases.includes(c.text)) phrases.push(c.text);
    }
    const head = rankedCount === 1 ? "ranks 1st (the only item with every weighted field)" : `ranks ${ordinal(r.rank)} of ${rankedCount}`;
    return `${head}${phrases.length ? `: ${phrases.join(", ")}` : ""}`;
  }

  // ------------------------------------------------------------------------------------------- formatting
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  function fmt(v, digits = 1) {
    if (v == null) return "";
    return Number(v).toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: Math.max(0, digits) });
  }
  function withUnit(field, v) {
    const def = FIELD[field] || {};
    const s = fmt(v, def.digits ?? 1);
    return def.prefix ? `${def.unit}${s}` : `${s}${def.unit || ""}`;
  }
  /** data-src value: "key|mode|field" (+ "|brandId" for a flavour's brand row). */
  const srcRef = (key, mode, field, brand = null) => [key, mode, field, brand].filter((x) => x != null).join("|");
  const numAttrs = (ref) => `class="num" tabindex="0" role="button" data-src="${esc(ref)}"`;

  /**
   * One table cell for a metric: the value (or "insufficient data" / "no data"), n and min–max for aggregates, and
   * declared / estimated. Always clickable to its sources (data-src); data-value is the exact metric value.
   */
  function cell(metric, ref, { single = false, compact = false } = {}) {
    const field = metric?.field;
    if (!metric || metric.status === "no_data") return `<span ${numAttrs(ref)} data-value="" data-status="no_data"><span class="cmp-nodata">no data</span></span>`;
    if (metric.status === "insufficient") {
      return `<span ${numAttrs(ref)} data-value="" data-status="insufficient"><span class="cmp-nodata">insufficient data (n=${metric.n}, need ${root.CompareCore?.minN ?? 3})</span></span>`;
    }
    const est = metric.kind === "estimated" || metric.kind === "mixed";
    let shown = withUnit(field, metric.value);
    if (single && field === "vegfat_listed") shown = metric.value > 0 ? "listed" : "none listed";
    let extra = "";
    if (!compact && !single && metric.agg !== "count") extra = ` <small class="cmp-n">n=${metric.n}${metric.min != null && metric.min !== metric.max ? ` · ${withUnit(field, metric.min)}–${withUnit(field, metric.max)}` : ""}</small>`;
    else if (!compact && metric.agg === "count" && field !== "products") extra = ` <small class="cmp-n">from ${metric.n} record${metric.n === 1 ? "" : "s"}</small>`;
    const kind = compact ? "" : metric.kind === "estimated" ? ` <small class="cmp-est">estimated</small>` : metric.kind === "mixed" ? ` <small class="cmp-est">incl. estimates</small>` : "";
    return `<span ${numAttrs(ref)} data-value="${metric.value}" data-status="ok"${est ? ' data-estimated="1"' : ""}>${esc(shown)}${extra}${kind}</span>`;
  }

  // ------------------------------------------------------------------------------------------- panel HTML
  const COLORS = ["#e4572e", "#2e86ab", "#76b041", "#f2a541", "#8e5bd8", "#17a398", "#d63a8a", "#5c6f84", "#b3802a", "#3a5ad6"];
  const CAT_COLORS = { dairy: "#7fa8d4", milkFat: "#f4d35e", vegFat: "#c98a3e", sugar: "#f2a6c0", cocoa: "#6b4226", fruit: "#e4572e", nuts: "#a7c957", stabilisers: "#8e5bd8", other: "#bdbdbd", unmapped: "#ff4fb8", notStated: "#ffffff" };

  const FACT_SECTIONS = [
    ["Range (in our data)", ["products", "flavours", "brands", "countries"]],
    ["Quality (from the ingredient list)", ["milk_pct", "vegfat_listed", "additives"]],
    ["Nutrition per 100 g", ["kcal_100g", "fat_100g", "satfat_100g", "sugar_100g", "protein_100g"]],
    ["Nutrition per 100 ml", ["kcal_100ml", "fat_100ml", "satfat_100ml", "sugar_100ml", "protein_100ml"]],
    ["Price (converted to ₹; original currency in the sources)", ["price_100g", "price_100ml"]],
    ["Zomato (outlet-level, proprietary)", ["zomato_rating", "zomato_reviews", "zomato_outlets"]],
  ];
  const BAR_FIELDS = ["milk_pct", "vegfat_listed", "additives", "sugar_100g", "satfat_100g", "kcal_100g", "sugar_100ml", "satfat_100ml", "price_100g", "price_100ml", "zomato_rating", "countries", "flavours", "brands"];

  /** Fields to show for a group: those that apply and that at least one item has a value or n for. */
  function shownFields(items, mode, fields, type) {
    const shown = [];
    const hidden = [];
    for (const f of fields) {
      if (!applicable(type, f) || (type === "product" && ["products", "flavours", "brands"].includes(f))) continue;
      const any = items.some((i) => (metricOf(i, mode, f)?.status || "no_data") !== "no_data");
      (any ? shown : hidden).push(f);
    }
    return { shown, hidden };
  }

  function factsTable(items, mode, type) {
    const single = type === "product";
    const hiddenAll = [];
    const body = FACT_SECTIONS.map(([title, fields]) => {
      const { shown, hidden } = shownFields(items, mode, fields, type);
      hiddenAll.push(...hidden);
      if (!shown.length) return "";
      return `<tr class="cmp-sec"><th colspan="${items.length + 1}">${esc(title)}</th></tr>` + shown.map((f) =>
        `<tr><th>${esc(FIELD[f].label)}</th>${items.map((i) => `<td>${cell(metricOf(i, mode, f), srcRef(i.key, mode, f), { single })}</td>`).join("")}</tr>`).join("");
    }).join("");
    return `<h4>Facts</h4><div class="table-wrap"><table class="cmp-facts" data-table="facts"><thead><tr><th></th>${items.map((i) => `<th>${esc(i.name)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`
      + leftOut(items, mode)
      + (hiddenAll.length ? `<p class="cmp-sub" data-hidden-fields="${esc(hiddenAll.join(","))}">No ${mode === "verified" ? "verified " : ""}data for any of these items, so not shown: ${esc(hiddenAll.map((f) => FIELD[f].label).join("; "))}.</p>` : "");
  }

  /** What each item's view left out, and why (low confidence, flags, estimates in the verified view, ...). */
  function leftOut(items, mode) {
    const rows = items.filter((i) => !i.missing).map((i) => {
      const ex = Object.entries(i.views?.[mode]?.excluded || {}).sort((a, b) => b[1] - a[1]);
      return ex.length ? `<li><b>${esc(i.name)}</b>: ${ex.map(([k, n]) => `${esc(k.replace(/_/g, " "))} (${n})`).join("; ")}</li>` : "";
    }).join("");
    return rows ? `<details class="cmp-sub" data-left-out="1"><summary>Values left out by the ${mode === "verified" ? "verified-only" : "estimated / medium"} rules</summary><ul>${rows}</ul></details>` : "";
  }

  /** Ingredient shares: a stacked bar per product (it adds up to 100 with "not stated"); per-group bars for aggregates. */
  function ingredientsBlock(items, mode, type) {
    const single = type === "product";
    const fields = [...CATS.map((c) => `ing_${c}`), ...(single ? ["ing_notStated"] : [])];
    const { shown } = shownFields(items, mode, fields, type);
    if (!shown.length) return `<h4>Ingredient shares</h4><p class="cmp-nodata">No ${mode === "verified" ? "declared " : ""}ingredient percentages for these items.</p>`;
    const legend = `<div class="cmp-legend">${shown.map((f) => `<span><i class="${f === "ing_notStated" ? "cmp-sw-none" : ""}" style="background:${CAT_COLORS[f.slice(4)]}"></i>${esc(CAT_LABEL[f.slice(4)])}</span>`).join("")}<span><i class="cmp-hatch" style="background-color:#999"></i>estimated, or includes estimates (not label values)</span></div>`;
    const note = single
      ? "A group's share is the sum of the percentages printed for its ingredients, shown only when every ingredient of the group has one; groups not on the label are 0 (“none listed”); the rest of the recipe is “not stated”."
      : "Median share among the products that list the group and state a percentage for each of its ingredients (n per group).";
    let charts;
    if (single) {
      charts = items.map((i) => {
        const segs = shown.map((f) => ({ f, m: metricOf(i, mode, f) })).filter((x) => x.m?.status === "ok" && x.m.value > 0);
        return `<div class="cmp-stack-row"><div class="cmp-stack-name">${esc(i.name)}</div><div class="cmp-stack">${segs
          .map(({ f, m }) => `<span data-chart="ingredients" data-item="${esc(i.key)}" data-field="${f}" data-value="${m.value}" data-src="${esc(srcRef(i.key, mode, f))}" class="${m.kind === "estimated" || m.kind === "mixed" ? "cmp-hatch" : ""}${f === "ing_notStated" ? " cmp-sw-none" : ""}" style="width:${m.value}%;background-color:${CAT_COLORS[f.slice(4)]}" title="${esc(CAT_LABEL[f.slice(4)])}: ${m.value}%"></span>`)
          .join("")}</div></div>`;
      }).join("");
    } else {
      charts = `<div class="cmp-bars">${shown.map((f) => barChart(items, mode, f, () => CAT_COLORS[f.slice(4)], "ingredients")).join("")}</div>`;
    }
    const table = `<div class="table-wrap"><table class="cmp-facts" data-table="ingredients"><thead><tr><th></th>${items.map((i) => `<th>${esc(i.name)}</th>`).join("")}</tr></thead><tbody>${shown
      .map((f) => `<tr><th>${esc(CAT_LABEL[f.slice(4)])} (%)</th>${items.map((i) => `<td>${cell(metricOf(i, mode, f), srcRef(i.key, mode, f), { single })}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    return `<h4>Ingredient shares</h4>${legend}<p class="cmp-sub">${esc(note)}</p>${charts}${table}`;
  }

  /** One bar chart for one field: each bar is the metric's value (the table's number); no bar for missing data. */
  function barChart(items, mode, field, colorOf, chart = "bars") {
    const vals = items.map((i) => ({ i, m: metricOf(i, mode, field) }));
    const ok = vals.filter((x) => x.m?.status === "ok");
    if (!ok.length) return "";
    const max = Math.max(...ok.map((x) => x.m.value));
    return `<div class="cmp-bar-chart"><div class="cmp-bar-title">${esc(FIELD[field]?.label || field)}</div>${vals.map(({ i, m }) => `<div class="cmp-bar-row"><span class="cmp-bar-name">${esc(i.name)}</span>${
      m?.status === "ok"
        ? `<span class="cmp-bar"><span data-chart="${chart}" data-item="${esc(i.key)}" data-field="${field}" data-value="${m.value}" data-src="${esc(srcRef(i.key, mode, field))}" class="${m.kind === "estimated" || m.kind === "mixed" ? "cmp-hatch" : ""}" style="width:${max > 0 ? round((m.value / max) * 100, 2) : 0}%;background-color:${colorOf(i)}"></span></span><span class="cmp-bar-val">${cell(m, srcRef(i.key, mode, field), { single: i.type === "product", compact: true })}</span>`
        : `<span class="cmp-bar-miss">${cell(m, srcRef(i.key, mode, field))}</span>`
    }</div>`).join("")}</div>`;
  }

  /** Radar of the pillar scores of a ranked item (the same numbers as the ranking table). */
  function radar(row, formula, color) {
    const size = 170;
    const c = size / 2;
    const r = 58;
    const ps = formula.pillars.map((p) => p.id);
    if (ps.length < 3) return "";
    const pt = (k, v) => {
      const a = -Math.PI / 2 + (2 * Math.PI * k) / ps.length;
      return [round(c + Math.cos(a) * r * v, 2), round(c + Math.sin(a) * r * v, 2)];
    };
    const rings = [0.25, 0.5, 0.75, 1].map((v) => `<polygon points="${ps.map((_, k) => pt(k, v).join(",")).join(" ")}" class="cmp-ring"/>`).join("");
    const axes = ps.map((p, k) => {
      const [x, y] = pt(k, 1);
      const [lx, ly] = pt(k, 1.34);
      return `<line x1="${c}" y1="${c}" x2="${x}" y2="${y}" class="cmp-axis"/><text x="${lx}" y="${ly}" text-anchor="middle" dominant-baseline="middle" class="cmp-axis-label">${PILLAR_LABEL[p]}</text>`;
    }).join("");
    const pts = ps.map((p, k) => pt(k, row.pillars[p] / 100));
    const marks = ps.map((p, k) => `<circle cx="${pts[k][0]}" cy="${pts[k][1]}" r="3" data-chart="radar" data-item="${esc(row.key)}" data-pillar="${p}" data-value="${row.pillars[p]}" data-score="${esc(row.key)}" style="fill:${color}"><title>${PILLAR_LABEL[p]}: ${row.pillars[p]}</title></circle>`).join("");
    return `<figure class="cmp-radar"><svg viewBox="0 0 ${size} ${size}" role="img" aria-label="${esc(row.name)}: ${esc(ps.map((p) => `${PILLAR_LABEL[p]} ${row.pillars[p]}`).join(", "))}">${rings}${axes}<polygon points="${pts.map((x) => x.join(",")).join(" ")}" style="fill:${color};stroke:${color}" class="cmp-shape"/>${marks}</svg><figcaption>${esc(row.name)}</figcaption></figure>`;
  }

  /** Pillars none of whose fields has a verified value for any item (e.g. Popularity when there is no Zomato data). */
  function pillarsWithoutData(items) {
    const out = [];
    const groups = groupItems((items || []).filter((i) => !i.missing));
    for (const p of PILLARS) {
      const has = groups.some((g) => {
        const basis = chooseBasis(g.items);
        return pillarFields(g.type, p, basis).some((f) => g.items.some((i) => okValue(metricOf(i, "verified", f)) != null));
      });
      if (!has) out.push(p);
    }
    return out;
  }

  /** The ticked fields left out of the score because some item has no verified value for them. */
  function leftOutText(formula) {
    const why = (l) => `${esc(l.name)} (${l.status === "insufficient" ? `n=${l.n}` : "no verified data"})`;
    const lines = (formula.leftOut || []).map((x) => `<li>${esc(FIELD[x.field]?.label || x.field)} [${PILLAR_LABEL[x.pillar]}]: ${x.lacking.map(why).join(", ")}</li>`);
    const unused = (formula.unused || []).map((p) => `${PILLAR_LABEL[p.id]} (weight ${p.weight})`);
    if (!lines.length && !unused.length) return "";
    return `<div class="cmp-leftout" data-left-out-fields><p><b>Left out of the score</b> (no verified value for every item):</p><ul>${lines.join("")}</ul>${unused.length ? `<p>Not used, as none of their fields is left: ${unused.join(", ")}.</p>` : ""}</div>`;
  }

  /** The formula, with this group's weights, fields and basis. */
  function formulaText(score) {
    const { formula, basis } = score;
    const lo = leftOutText(formula);
    if (!formula.pillars.length) return `<div class="cmp-formula"><p>No weighted pillar has a ticked field with verified data for every item, so nothing is ranked.</p>${lo}</div>`;
    const parts = formula.pillars.map((p) => `${p.weight} × ${PILLAR_LABEL[p.id]}`).join(" + ");
    const defs = formula.pillars.map((p) => `<li><b>${PILLAR_LABEL[p.id]}</b> = 100 × mean(${p.fields.map((f) => `norm(${esc(FIELD[f]?.label || f)}${FIELD[f]?.better === "lower" ? ", less is better" : ""})`).join(", ")})</li>`).join("");
    return `<div class="cmp-formula"><p><b>Score</b> = (${parts}) ÷ ${formula.totalWeight}</p><ul>${defs}</ul>
      <p class="cmp-sub">norm(x) = (x − min) ÷ (max − min) over the ranked items of this group (1 − that when less is better; 0.5 when all are equal). Only verified values are used, whatever the view. Price is compared per 100 ${basis.price} and nutrition per 100 ${basis.nutrition} here (the unit more of these items have). ${formula.strict ? "An item missing any field above is not ranked." : "Every item here has a verified value for each field above."} Nothing is imputed. Equal scores share a rank.</p>${lo}</div>`;
  }

  function rankTable(group, score, colors) {
    const byKey = new Map(score.items.map((r) => [r.key, r]));
    const ps = score.formula.pillars;
    const order = [...group.items].sort((a, b) => (byKey.get(a.key)?.rank ?? 1e9) - (byKey.get(b.key)?.rank ?? 1e9) || String(a.name).localeCompare(String(b.name)));
    return `<div class="table-wrap"><table class="cmp-rank" data-table="rank"><thead><tr><th>Rank</th><th></th><th>Score</th>${ps.map((p) => `<th>${PILLAR_LABEL[p.id]}</th>`).join("")}<th>Why</th><th></th></tr></thead><tbody>${order.map((i) => {
      const r = byKey.get(i.key);
      const x = `<button type="button" class="cmp-x" data-cmp-remove="${esc(i.key)}" aria-label="Remove ${esc(i.name)}">×</button>`;
      if (i.missing) return `<tr><td>–</td><td><strong>${esc(i.name)}</strong></td><td colspan="${ps.length + 2}" class="cmp-nodata">not found, or hidden as unverified</td><td>${x}</td></tr>`;
      const sc = (v, p) => (r.ranked ? `<span class="num" tabindex="0" role="button" data-score="${esc(i.key)}"${p ? ` data-pillar="${p}"` : ""} data-value="${v}">${fmt(v, 1)}</span>` : `<span class="cmp-nodata">–</span>`);
      return `<tr><td class="cmp-rank-n">${r.ranked ? `<span class="num" tabindex="0" role="button" data-score="${esc(i.key)}" data-rank="${r.rank}">${r.rank}</span>` : '<span class="cmp-nodata">not ranked</span>'}</td>
        <td><span class="cmp-dot" style="background:${colors.get(i.key)}"></span><strong>${esc(i.name)}</strong><div class="cmp-sub">${esc(i.subtitle || "")}${i.sampled ? ` · first ${fmt(i.sampled, 0)} of ${fmt(i.products, 0)} products` : ""}</div></td>
        <td>${sc(r.total)}</td>${ps.map((p) => `<td>${sc(r.pillars[p.id], p.id)}</td>`).join("")}<td class="cmp-why"><span class="num" tabindex="0" role="button" data-score="${esc(i.key)}" data-reason="1">${esc(r.reason)}</span></td><td>${x}</td></tr>`;
    }).join("")}</tbody></table></div>`;
  }

  const BRAND_ROW = ["products", "price_100g", "price_100ml", "milk_pct", "vegfat_listed"];
  function flavourBrands(item, mode) {
    if (!item.brands?.length) return "";
    return `<h4>${esc(item.name)}: brands that make it</h4><div class="table-wrap"><table class="cmp-facts" data-table="brands"><thead><tr><th>Brand</th>${BRAND_ROW.map((f) => `<th>${esc(FIELD[f].label)}</th>`).join("")}<th></th></tr></thead><tbody>${item.brands
      .map((b) => `<tr><td><strong>${esc(b.name)}</strong></td>${BRAND_ROW.map((f) => `<td>${cell(b.views?.[mode]?.metrics?.[f], srcRef(item.key, mode, f, b.id))}</td>`).join("")}<td>${root.Compare ? root.Compare.button({ type: "brand", id: b.id, label: b.name }) : ""}</td></tr>`)
      .join("")}</tbody></table></div><p class="cmp-sub">Per brand, the same rules apply (n of at least the minimum for a value).</p>`;
  }

  /** The HTML of one group's section of the panel. */
  // Short names for the ranking banner ("price" stands for price per 100 g and per 100 ml).
  const SHORT = { milk_pct: "milk %", vegfat_listed: "vegetable fat", additives: "additives", price: "price", sugar: "sugar", satfat: "sat fat",
    zomato_rating: "Zomato rating", zomato_outlets: "Zomato outlets", countries: "countries", flavours: "flavour count", brands: "brand count" };
  const andList = (xs) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const RANK_BANNER_MIN = 5;
  /** A visible warning above a ranking that rests on fewer than RANK_BANNER_MIN verified fields. */
  function thinRankingBanner(score) {
    const used = [...new Set(score.formula.pillars.flatMap((p) => p.fields).map(offKey))];
    if (!score.items.some((r) => r.ranked) || used.length >= RANK_BANNER_MIN) return "";
    const out = [...new Set((score.formula.leftOut || []).map((x) => offKey(x.field)))].filter((f) => !used.includes(f));
    const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
    return `<p class="cmp-thin" role="note" data-thin-ranking="${used.length}"><b>Ranked on ${used.length} verified field${used.length === 1 ? "" : "s"} (${esc(andList(used.map((f) => SHORT[f] || f)))}).</b>${out.length ? ` ${esc(cap(andList(out.map((f) => SHORT[f] || f))))} ${out.length === 1 ? "is" : "are"} excluded: not enough verified data.` : ""}</p>`;
  }

  function renderGroup(group, { mode = "verified", weights = DEFAULT_WEIGHTS, off = [] } = {}) {
    const present = group.items.filter((i) => !i.missing);
    const score = scoreItems(group.items, weights, { off, type: group.type });
    const byKey = new Map(score.items.map((r) => [r.key, r]));
    const colors = new Map(group.items.map((i, n) => [i.key, COLORS[n % COLORS.length]]));
    const rankedRows = present.map((i) => byKey.get(i.key)).filter((r) => r?.ranked);
    const bars = present.length ? shownFields(present, mode, BAR_FIELDS, group.type).shown.map((f) => barChart(present, mode, f, (i) => colors.get(i.key))).join("") : "";
    return `<section class="cmp-group" data-group="${group.type}">
      <h3>${esc(group.label)} <small>${group.items.length}</small></h3>
      ${thinRankingBanner(score)}
      ${rankTable(group, score, colors)}
      <details class="cmp-formula-box"><summary>Formula and weights for this group</summary>${formulaText(score)}</details>
      ${rankedRows.length ? `<div class="cmp-radars">${rankedRows.map((r) => radar(r, score.formula, colors.get(r.key))).join("")}</div>` : ""}
      ${present.length ? factsTable(present, mode, group.type) : ""}
      ${present.length ? ingredientsBlock(present, mode, group.type) : ""}
      ${bars ? `<h4>Per metric</h4><div class="cmp-bars">${bars}</div>` : ""}
      ${group.type === "flavour" ? present.map((i) => flavourBrands(i, mode)).join("") : ""}
    </section>`;
  }

  // ------------------------------------------------------------------------------------------- popovers
  const EXTRACTION = { api: "the source's own data (API)", structured: "structured page data", manual: "entered by hand", regex: "parsed from label text", llm: "read by a model, checked against the page" };
  /** The popover for one metric: what it is, how it was computed, and its sources (all, when `all` is given). */
  const OPEN_LICENSE_NAMES = ["ODbL-1.0", "CC0-1.0", "public-domain"];
  /** "proprietary (not in the open dataset)" or "ODbL-1.0 (open dataset)". */
  function licenseTag(license) {
    return OPEN_LICENSE_NAMES.includes(license)
      ? `<span class="cmp-lic cmp-lic-open" data-license="${esc(license)}">${esc(license)} (open dataset)</span>`
      : `<span class="cmp-lic cmp-lic-prop" data-license="proprietary">proprietary (not in the open dataset)</span>`;
  }
  function sourcesHtml(metric,{ name = "", field = "", mode = "verified", fx = null, minN = 3, all = null } = {}) {
    const label = FIELD[field]?.label || field;
    const head = `<p class="cmp-pop-title"><b>${esc(name)}</b>: ${esc(label)} <small>(${mode === "verified" ? "verified only" : "incl. estimated / medium confidence"})</small></p>`;
    if (!metric) return head + `<p>No data.</p>`;
    const how = metric.agg === "value" ? "this product's value"
      : metric.agg === "median" ? `median over ${metric.n} product${metric.n === 1 ? "" : "s"}${metric.status === "insufficient" ? ` (fewer than ${minN}, so no value is shown)` : ""}`
        : metric.agg === "share" ? `share of ${metric.n} products${metric.status === "insufficient" ? ` (fewer than ${minN}, so no value is shown)` : ""}`
          : metric.agg === "count" ? `distinct values over ${metric.n} record${metric.n === 1 ? "" : "s"}`
            : metric.agg === "wmean" ? `review-weighted mean over ${metric.n} outlet${metric.n === 1 ? "" : "s"}` : metric.agg === "sum" ? `sum over ${metric.n} outlets` : "";
    const val = metric.status === "ok" ? `<b>${esc(withUnit(field, metric.value))}</b>${metric.min != null && metric.min !== metric.max ? ` (range ${esc(withUnit(field, metric.min))}–${esc(withUnit(field, metric.max))})` : ""}` : metric.status === "insufficient" ? "insufficient data" : "no data";
    const list = all || metric.sources || [];
    const rows = list.map((s) => `<li><span class="cmp-pop-v">${typeof s.value === "number" && metric.agg !== "count" ? esc(withUnit(field, round(s.value, Math.max(2, FIELD[field]?.digits ?? 2)))) : esc(s.label || "")}</span>
      ${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.product || s.url)}</a>` : esc(s.product || "")}
      <div class="cmp-sub">${esc(s.source || "unknown source")} · ${esc(EXTRACTION[s.extraction] || s.extraction || "method unknown")} · ${s.fetched ? `fetched ${esc(String(s.fetched).slice(0, 10))}` : "fetch date unknown"} · ${esc(s.confidence || "?")} confidence${s.kind ? ` · ${esc(s.kind)}` : ""}${s.observed ? ` · price seen ${esc(s.observed)}` : ""}${s.license ? ` · ${licenseTag(s.license)}` : ""}${s.note ? ` · ${esc(s.note)}` : ""}</div>
      ${s.price ? `<div class="cmp-sub">${esc(fmt(s.price.amount, 2))} ${esc(s.price.currency)} for ${esc(fmt(s.price.quantity, 2))} ${esc(s.price.unit)} = ${esc(fmt(s.price.per100, 4))} ${esc(s.price.currency)} per 100 ${esc(s.price.unit)}${s.price.currency !== "INR" ? ` × ₹${esc(fmt(s.price.rate, 4))} per ${esc(s.price.currency)} (${esc(s.price.rateSource || "")}, ${esc(s.price.rateDate || "")})` : ""}</div>` : ""}
      ${s.detail?.length ? `<div class="cmp-sub">${esc(s.detail.slice(0, 12).join("; "))}</div>` : ""}</li>`).join("");
    const more = !all && metric.sourcesTotal > list.length ? `<button type="button" class="cmp-more" data-more="1">Show all ${metric.sourcesTotal} sources</button>` : "";
    const csv = metric.sourcesTotal ? `<button type="button" class="cmp-more" data-sources-csv="1">⬇ Sources CSV</button>` : "";
    const fxLine = field.startsWith("price_") && fx ? `<p class="cmp-sub">Rupee rates: <a href="${esc(fx.url || "")}" target="_blank" rel="noopener">${esc(fx.source)}</a>, ${esc(fx.date)}; a currency the ECB doesn't quote uses the fixed table, dated in its source line.</p>` : "";
    return `${head}<p>${val} · ${esc(how)}${metric.confidence ? ` · lowest confidence used: ${esc(metric.confidence)}` : ""}${metric.kind ? ` · ${esc(metric.kind)}` : ""}</p>${fxLine}${list.length ? `<ol class="cmp-pop-list">${rows}</ol>` : `<p class="cmp-sub">No source row passed the rules for this view.</p>`}${more}${csv}`;
  }

  /** The popover for a rank or score: the formula with this item's numbers. */
  function scoreHtml(group, key, { weights = DEFAULT_WEIGHTS, off = [] } = {}) {
    const s = scoreItems(group.items, weights, { off, type: group.type });
    const r = s.items.find((x) => x.key === key);
    if (!r) return "";
    const lines = s.formula.pillars.map((p) => `<li><b>${PILLAR_LABEL[p.id]}</b> (weight ${p.weight}) = ${r.ranked ? r.pillars[p.id] : "–"}: ${p.fields.map((f) => `${esc(short(f))} ${r.values[f] == null ? "no verified data" : `${esc(withUnit(f, r.values[f]))} → norm ${round(r.norms[f], 3)}`}`).join("; ")}</li>`).join("");
    return `<p class="cmp-pop-title"><b>${esc(r.name)}</b>: ${r.ranked ? `rank ${r.rank}, score ${r.total}` : "not ranked"}</p><ul>${lines}</ul>${r.ranked ? `<p>Score = (${s.formula.pillars.map((p) => `${p.weight} × ${r.pillars[p.id]}`).join(" + ")}) ÷ ${s.formula.totalWeight} = ${r.total}</p>` : `<p>${esc(r.reason)}</p>`}<p class="cmp-sub">Each value is a verified metric; click it in the Facts table for its sources.</p>`;
  }

  // ------------------------------------------------------------------------------------------- CSV
  function csvCell(v) {
    if (v == null) return "";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  /** The comparison: one row per item and field (value, status, n, min, max, kind, confidence), with rank and score. */
  function toCsv(items, weights, fx, { mode = "verified", off = [] } = {}) {
    const rows = [["group", "type", "key", "name", "view", "rank", "score", "why", "field", "label", "value", "status", "n", "min", "max", "kind", "lowest_confidence", "sources", "fx_date", "fx_source"]];
    for (const g of groupItems(items)) {
      const score = scoreItems(g.items, weights, { off, type: g.type });
      const byKey = new Map(score.items.map((r) => [r.key, r]));
      for (const i of g.items) {
        if (i.missing) {
          rows.push([g.label, i.type, i.key, i.name, mode, "", "", "not found or hidden", "", "", "", "", "", "", "", "", "", "", fx?.date || "", fx?.source || ""]);
          continue;
        }
        const r = byKey.get(i.key);
        const lo = [...new Set((score.formula.leftOut || []).map((x) => x.field))];
        const why = r.reason + (r.ranked ? `; scored on: ${score.formula.pillars.flatMap((p) => p.fields).join(" ")}` : "") + (lo.length ? `; left out (not verified for every item): ${lo.join(" ")}` : "");
        const head = [g.label, i.type, i.key, i.name, mode, r.rank ?? "not ranked", r.total ?? "", why];
        for (const [f, m] of Object.entries(i.views?.[mode]?.metrics || {})) {
          rows.push([...head, f, FIELD[f]?.label || f, m.status === "ok" ? m.value : "", m.status, m.n ?? "", m.status === "ok" ? m.min ?? "" : "", m.status === "ok" ? m.max ?? "" : "", m.kind || "", m.confidence || "", m.sourcesTotal ?? 0, fx?.date || "", fx?.source || ""]);
        }
      }
    }
    return rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
  }
  /** Every source behind one metric, as CSV. */
  function sourcesCsv(key, field, mode, metric) {
    const rows = [["item", "field", "view", "product_id", "product", "value", "source", "url", "extraction", "fetched", "confidence", "kind", "license", "note", "price", "currency", "quantity", "unit", "rate_inr", "rate_date", "rate_source"]];
    for (const s of metric?.sources || []) {
      rows.push([key, field, mode, s.pid ?? "", s.product ?? "", typeof s.value === "number" ? s.value : s.label ?? s.value ?? "", s.source ?? "", s.url ?? "", s.extraction ?? "", s.fetched ?? "", s.confidence ?? "", s.kind ?? "", s.license ?? "", s.note ?? "",
        s.price?.amount ?? "", s.price?.currency ?? "", s.price?.quantity ?? "", s.price?.unit ?? "", s.price?.rate ?? "", s.price?.rateDate ?? "", s.price?.rateSource ?? ""]);
    }
    return rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
  }

  root.CompareCore = {
    TYPES, GROUP_ORDER, GROUP_LABEL, MODES, PILLARS, PILLAR_LABEL, PILLAR_FIELDS, DEFAULT_WEIGHTS, FIELD, CATS, CAT_LABEL, RANK_FIELDS, BAR_FIELDS, minN: 3,
    itemKey, parseKey, encodeWeights, decodeWeights, buildCompareQuery, parseCompareQuery, groupItems, chooseBasis, scoreItems, pillarsWithoutData, thinRankingBanner,
    renderGroup, cell, barChart, radar, sourcesHtml, scoreHtml, formulaText, toCsv, sourcesCsv, srcRef, fmt, withUnit, offKey, pillarFields, applicable,
  };
})(typeof window !== "undefined" ? window : globalThis);
