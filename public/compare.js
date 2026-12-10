// Compare tray and panel, on every page that loads compare-core.js + compare.js.
//   Compare.button({ type, id | name, label }) -> HTML for a "+ Compare" button (clicks are handled here)
// The tray keeps its items in localStorage (when the browser allows it) and in the URL (?compare=...&w=...), so a
// comparison can be shared as a link. The panel reads /api/db/compare (visible rows only) and ranks each group of
// like items (brands with brands, flavours with flavours, ...) with the weights on the sliders.
(function () {
  "use strict";
  const C = window.CompareCore;
  const STORE_KEY = "iceScout.compare.v1";
  const CHUNK = 20; // items per API request
  const COLORS = ["#e4572e", "#2e86ab", "#76b041", "#f2a541", "#8e5bd8", "#17a398", "#d63a8a", "#5c6f84", "#b3802a", "#3a5ad6"];
  const CAT_COLORS = { dairy: "#7fa8d4", milkFat: "#f4d35e", vegFat: "#c98a3e", sugar: "#f2a6c0", cocoa: "#6b4226", fruit: "#e4572e", nuts: "#a7c957", stabilisers: "#8e5bd8", other: "#c9c9c9" };
  const CAT_LABEL = { dairy: "Milk solids / dairy", milkFat: "Milk fat", vegFat: "Vegetable fat", sugar: "Sugar", cocoa: "Cocoa", fruit: "Fruit", nuts: "Nuts", stabilisers: "Stabilisers / emulsifiers", other: "Other (water, flavourings, …)" };

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fmt = (v, d = 1) => (v == null ? null : Number(v).toLocaleString("en-IN", { maximumFractionDigits: d }));
  const noData = '<span class="cmp-nodata">no data</span>';
  const show = (v, unit = "", d = 1) => (v == null ? noData : `${fmt(v, d)}${unit}`);

  // ------------------------------------------------------------------------------------------- state
  let tray = []; // [{ key, label }]
  let weights = { ...C.DEFAULT_WEIGHTS };
  let data = null; // { fx, items }
  let loadedFor = "";

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (saved && Array.isArray(saved.tray)) tray = saved.tray.filter((t) => C.parseKey(t.key));
      if (saved && saved.weights) weights = C.decodeWeights(C.encodeWeights(saved.weights));
    } catch {
      /* private mode or blocked storage: the tray lives in the URL only */
    }
    const fromUrl = C.parseCompareQuery(location.search);
    if (fromUrl.keys.length) {
      const labels = new Map(tray.map((t) => [t.key, t.label]));
      tray = fromUrl.keys.map((key) => ({ key, label: labels.get(key) || null }));
      weights = fromUrl.weights;
      return true; // opened from a shared link
    }
    return false;
  }
  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ tray, weights }));
    } catch {
      /* storage full or blocked */
    }
    syncUrl();
  }
  function syncUrl() {
    const params = new URLSearchParams(location.search);
    params.delete("compare");
    params.delete("w");
    const extra = C.buildCompareQuery(tray.map((t) => t.key), weights);
    for (const [k, v] of new URLSearchParams(extra)) params.set(k, v);
    const qs = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
  }
  const has = (key) => tray.some((t) => t.key === key);
  function add(key, label) {
    if (!key || has(key)) return;
    tray.push({ key, label });
    save();
    renderTray();
    refreshButtons();
  }
  function remove(key) {
    tray = tray.filter((t) => t.key !== key);
    if (data) data.items = data.items.filter((i) => i.key !== key);
    save();
    renderTray();
    refreshButtons();
    if (panelOpen()) tray.length ? renderPanel() : closePanel();
  }

  // ------------------------------------------------------------------------------------------- buttons
  function button(item) {
    const key = C.itemKey(item);
    if (!key) return "";
    const label = item.label || item.name || key;
    return `<button type="button" class="cmp-add${has(key) ? " is-in" : ""}" data-cmp-key="${esc(key)}" data-cmp-label="${esc(label)}" title="Add to the comparison">${has(key) ? "✓ In compare" : "+ Compare"}</button>`;
  }
  function refreshButtons() {
    for (const b of document.querySelectorAll(".cmp-add")) {
      const inTray = has(b.dataset.cmpKey);
      b.classList.toggle("is-in", inTray);
      b.textContent = inTray ? "✓ In compare" : "+ Compare";
    }
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest(".cmp-add");
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    has(b.dataset.cmpKey) ? remove(b.dataset.cmpKey) : add(b.dataset.cmpKey, b.dataset.cmpLabel);
  });

  // ------------------------------------------------------------------------------------------- tray
  const trayEl = document.createElement("div");
  trayEl.className = "cmp-tray";
  trayEl.setAttribute("role", "region");
  trayEl.setAttribute("aria-label", "Comparison tray");
  const panelEl = document.createElement("aside");
  panelEl.className = "cmp-panel";
  panelEl.setAttribute("aria-label", "Comparison");
  panelEl.hidden = true;

  function renderTray() {
    trayEl.hidden = tray.length === 0;
    if (!tray.length) return (trayEl.innerHTML = "");
    const groups = C.groupItems(tray.map((t) => ({ ...t, type: C.parseKey(t.key).type })));
    trayEl.innerHTML = `
      <div class="cmp-tray-items">${groups
        .map((g) => `<span class="cmp-tray-group">${esc(g.label)}:</span>${g.items
          .map((t) => `<span class="cmp-chip">${esc(t.label || t.key)}<button type="button" class="cmp-x" data-cmp-remove="${esc(t.key)}" aria-label="Remove ${esc(t.label || t.key)}">×</button></span>`)
          .join("")}`)
        .join("")}</div>
      <div class="cmp-tray-actions">
        <button type="button" class="cmp-open">Compare ${tray.length}</button>
        <button type="button" class="cmp-clear">Clear</button>
      </div>`;
  }
  trayEl.addEventListener("click", (e) => {
    const x = e.target.closest("[data-cmp-remove]");
    if (x) return remove(x.dataset.cmpRemove);
    if (e.target.closest(".cmp-open")) return openPanel();
    if (e.target.closest(".cmp-clear")) {
      tray = [];
      data = null;
      save();
      renderTray();
      refreshButtons();
      closePanel();
    }
  });

  // ------------------------------------------------------------------------------------------- panel
  const panelOpen = () => !panelEl.hidden;
  function closePanel() {
    panelEl.hidden = true;
    document.body.classList.remove("cmp-locked");
  }
  async function openPanel() {
    if (!tray.length) return;
    panelEl.hidden = false;
    document.body.classList.add("cmp-locked");
    const want = tray.map((t) => t.key).join(",");
    if (data && loadedFor === want) return renderPanel();
    panelEl.innerHTML = `<div class="cmp-head"><h2>Compare</h2><button type="button" class="cmp-close" aria-label="Close">×</button></div><p class="cmp-loading">Loading ${tray.length} item${tray.length === 1 ? "" : "s"}…</p>`;
    try {
      const keys = tray.map((t) => t.key);
      const parts = [];
      for (let i = 0; i < keys.length; i += CHUNK) {
        const res = await fetch(`/api/db/compare?items=${encodeURIComponent(keys.slice(i, i + CHUNK).join(","))}`);
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        parts.push(body);
      }
      data = { fx: parts[0]?.fx, items: parts.flatMap((p) => p.items) };
      loadedFor = want;
      // Names from the database replace the labels a shared link arrived without.
      for (const t of tray) if (!t.label) t.label = data.items.find((i) => i.key === t.key)?.name || t.key;
      save();
      renderTray();
      renderPanel();
    } catch (err) {
      panelEl.innerHTML = `<div class="cmp-head"><h2>Compare</h2><button type="button" class="cmp-close" aria-label="Close">×</button></div><p class="status error">The comparison couldn't load: ${esc(err.message)}</p>`;
    }
  }

  function sliders() {
    return `<details class="cmp-weights" open><summary>Ranking weights</summary>
      ${C.PILLARS.map((p) => `<label class="cmp-slider"><span title="${esc(C.PILLAR_HELP[p])}">${C.PILLAR_LABEL[p]}</span>
        <input type="range" min="0" max="100" step="5" value="${weights[p]}" data-weight="${p}" aria-label="${C.PILLAR_LABEL[p]} weight" />
        <output>${weights[p]}</output></label>`).join("")}
      <p class="cmp-help">${C.PILLARS.map((p) => `<b>${C.PILLAR_LABEL[p]}</b>: ${esc(C.PILLAR_HELP[p])}.`).join(" ")} Each value is compared with the others in its group (best = 100). Missing data is “no data”, never 0; an item whose data covers less than half the weight is not ranked.</p>
      <button type="button" class="cmp-reset">Reset weights</button>
    </details>`;
  }

  function renderPanel() {
    if (!data) return;
    const items = data.items;
    const groups = C.groupItems(items);
    panelEl.innerHTML = `
      <div class="cmp-head">
        <h2>Compare <small>${items.length} item${items.length === 1 ? "" : "s"}</small></h2>
        <div class="cmp-head-actions">
          <button type="button" class="cmp-share">🔗 Copy link</button>
          <button type="button" class="cmp-csv">⬇ CSV</button>
          <button type="button" class="cmp-close" aria-label="Close">×</button>
        </div>
      </div>
      ${sliders()}
      ${groups.map((g) => groupSection(g)).join("")}
      <p class="cmp-foot">Only visible rows are used: rows hidden as unverified never enter a comparison. Prices are per 100 ml / 100 g in rupees at the ${esc(data.fx?.source || "")} rate of ${esc(data.fx?.date || "")} (each currency's rate and date are shown with the price). Ingredient shares come from the label's percentages: “declared” are printed on the pack, “estimated” are calculations (not label values).</p>`;
  }

  function groupSection(g) {
    const present = g.items.filter((i) => !i.missing);
    const scores = C.scoreItems(g.items, weights);
    const byKey = new Map(scores.map((s) => [s.key, s]));
    const color = new Map(g.items.map((i, n) => [i.key, COLORS[n % COLORS.length]]));
    const order = [...g.items].sort((a, b) => (byKey.get(a.key)?.rank ?? 1e9) - (byKey.get(b.key)?.rank ?? 1e9));
    return `<section class="cmp-group">
      <h3>${esc(g.label)} <small>${g.items.length}</small></h3>
      <div class="table-wrap"><table class="cmp-rank"><thead><tr><th>Rank</th><th></th><th>Score</th><th>Why</th><th></th></tr></thead><tbody>
      ${order.map((i) => {
        const s = byKey.get(i.key);
        if (i.missing) return `<tr><td>–</td><td>${esc(i.name)}</td><td colspan="2" class="cmp-nodata">not found, or hidden as unverified</td><td><button type="button" class="cmp-x" data-cmp-remove="${esc(i.key)}" aria-label="Remove">×</button></td></tr>`;
        return `<tr><td class="cmp-rank-n">${s.rank ?? '<span class="cmp-nodata">not ranked</span>'}</td>
          <td><span class="cmp-dot" style="background:${color.get(i.key)}"></span><strong>${esc(i.name)}</strong><div class="cmp-sub">${esc(i.subtitle || "")}${i.sampled ? ` · based on ${i.sampled} of ${i.products} products` : ""}</div></td>
          <td>${s.total ?? noData}</td><td class="cmp-why">${esc(s.reason)}</td>
          <td><button type="button" class="cmp-x" data-cmp-remove="${esc(i.key)}" aria-label="Remove ${esc(i.name)}">×</button></td></tr>`;
      }).join("")}
      </tbody></table></div>
      ${present.length ? `<div class="cmp-radars">${order.filter((i) => !i.missing).map((i) => radar(i, byKey.get(i.key), color.get(i.key))).join("")}</div>` : ""}
      ${present.length ? ingredientsBlock(order.filter((i) => !i.missing), color) : ""}
      ${present.length ? metricBars(order.filter((i) => !i.missing), color) : ""}
      ${present.length ? factsTable(order.filter((i) => !i.missing), g.type) : ""}
      ${g.type === "flavour" ? present.map(flavourBrands).join("") : ""}
    </section>`;
  }

  // Radar of the five pillar scores (0..100); a pillar without data is drawn at the centre and labelled "no data".
  function radar(item, s, color) {
    const size = 170;
    const c = size / 2;
    const r = 58;
    const n = C.PILLARS.length;
    const pt = (k, v) => {
      const a = -Math.PI / 2 + (2 * Math.PI * k) / n;
      return [c + Math.cos(a) * r * v, c + Math.sin(a) * r * v];
    };
    const rings = [0.25, 0.5, 0.75, 1].map((v) => `<polygon points="${C.PILLARS.map((_, k) => pt(k, v).join(",")).join(" ")}" class="cmp-ring"/>`).join("");
    const axes = C.PILLARS.map((p, k) => {
      const [x, y] = pt(k, 1);
      const [lx, ly] = pt(k, 1.32);
      const sc = s.pillars[p].score;
      return `<line x1="${c}" y1="${c}" x2="${x}" y2="${y}" class="cmp-axis"/><text x="${lx}" y="${ly}" text-anchor="middle" dominant-baseline="middle" class="cmp-axis-label">${C.PILLAR_LABEL[p]}${sc == null ? " –" : ""}</text>`;
    }).join("");
    const shape = C.PILLARS.map((p, k) => pt(k, (s.pillars[p].score ?? 0) / 100).join(",")).join(" ");
    const title = C.PILLARS.map((p) => `${C.PILLAR_LABEL[p]}: ${s.pillars[p].score ?? "no data"}`).join(", ");
    return `<figure class="cmp-radar"><svg viewBox="0 0 ${size} ${size}" role="img" aria-label="${esc(`${item.name}: ${title}`)}"><title>${esc(title)}</title>${rings}${axes}<polygon points="${shape}" style="fill:${color};stroke:${color}" class="cmp-shape"/></svg><figcaption>${esc(item.name)}</figcaption></figure>`;
  }

  function ingredientsBar(ing) {
    if (!ing) return `<div class="cmp-stack cmp-stack-empty">${noData}</div>`;
    return `<div class="cmp-stack">${C.CATS.filter((c) => ing.ratios[c] > 0)
      .map((c) => `<span style="width:${ing.ratios[c]}%;background:${CAT_COLORS[c]}" title="${esc(CAT_LABEL[c])}: ${ing.ratios[c]}%"></span>`)
      .join("")}</div>`;
  }
  function ingredientMeta(ing) {
    if (!ing) return "";
    const kind = ing.kind === "declared" ? "declared on the pack" : ing.kind === "estimated" ? "estimated (not label values)" : `mixed: ${Math.round(ing.declaredShare * 100)}% of products declared`;
    return `<span class="cmp-badge cmp-${ing.kind}">${esc(kind)}</span> <span class="cmp-badge cmp-conf-${ing.confidence}">${esc(ing.confidence)} confidence</span> <span class="cmp-sub">${ing.products} product${ing.products === 1 ? "" : "s"}</span>`;
  }
  function ingredientsBlock(items) {
    return `<h4>Ingredient ratios</h4>
      <div class="cmp-legend">${C.CATS.map((c) => `<span><i style="background:${CAT_COLORS[c]}"></i>${esc(CAT_LABEL[c])}</span>`).join("")}</div>
      ${items.map((i) => `<div class="cmp-stack-row"><div class="cmp-stack-name">${esc(i.name)} ${ingredientMeta(i.ingredients)}</div>${ingredientsBar(i.ingredients)}</div>`).join("")}`;
  }

  // One bar chart per measured value; missing values are listed as "no data", not drawn as 0.
  const BAR_METRICS = [
    { label: "Milk solids + milk fat (%)", get: (i) => (i.ingredients ? i.ingredients.ratios.dairy + i.ingredients.ratios.milkFat : null) },
    { label: "Vegetable fat (%)", get: (i) => i.ingredients?.ratios.vegFat ?? null },
    { label: "Stabilisers / emulsifiers (%)", get: (i) => i.ingredients?.ratios.stabilisers ?? null },
    { label: "kcal per 100 g", get: (i) => i.nutrition?.kcal ?? null },
    { label: "Fat (g / 100 g)", get: (i) => i.nutrition?.fat ?? null },
    { label: "Saturated fat (g / 100 g)", get: (i) => i.nutrition?.satFat ?? null },
    { label: "Sugar (g / 100 g)", get: (i) => i.nutrition?.sugar ?? null },
    { label: "Protein (g / 100 g)", get: (i) => i.nutrition?.protein ?? null },
    { label: "Price per 100 ml/g (₹)", get: (i) => i.price?.inrPer100 ?? null, d: 2 },
    { label: "Zomato rating", get: (i) => i.popularity?.zomato?.rating ?? null },
    { label: "Flavours", get: (i) => (i.type === "product" ? null : i.range?.flavours ?? null), d: 0 },
    { label: "Countries", get: (i) => i.range?.countries ?? null, d: 0 },
  ];
  function metricBars(items, color) {
    return `<h4>Per metric</h4><div class="cmp-bars">${BAR_METRICS.map((m) => {
      const vals = items.map((i) => ({ i, v: m.get(i) }));
      const max = Math.max(0, ...vals.filter((x) => x.v != null).map((x) => x.v));
      if (!vals.some((x) => x.v != null)) return "";
      return `<div class="cmp-bar-chart"><div class="cmp-bar-title">${esc(m.label)}</div>${vals.map(({ i, v }) => `<div class="cmp-bar-row"><span class="cmp-bar-name">${esc(i.name)}</span>${
        v == null ? noData : `<span class="cmp-bar"><span style="width:${max ? (v / max) * 100 : 0}%;background:${color.get(i.key)}"></span></span><span class="cmp-bar-val">${fmt(v, m.d ?? 1)}</span>`
      }</div>`).join("")}</div>`;
    }).join("")}</div>`;
  }

  function priceCell(p) {
    if (!p) return noData;
    const orig = p.original.map((o) => `${fmt(o.median, 2)} ${esc(o.currency)}${o.currency !== "INR" && o.rate ? ` <span class="cmp-sub">(₹${fmt(o.rate, 3)}/${esc(o.currency)}, ${esc(o.rateDate)}${/fixed/.test(o.rateSource || "") ? ", fixed table" : ""})</span>` : ""}`).join("<br>");
    return `<strong>₹${fmt(p.inrPer100, 2)}</strong>${p.min !== p.max ? ` <span class="cmp-sub">₹${fmt(p.min, 2)}–₹${fmt(p.max, 2)}</span>` : ""}<div class="cmp-sub">${orig} · ${p.products} product${p.products === 1 ? "" : "s"}</div>`;
  }
  function factsTable(items, type) {
    const company = type === "brand" || type === "company";
    const rows = [
      ["Products", (i) => show(i.products, "", 0)],
      ...(type !== "product" ? [["Flavours", (i) => show(i.range?.flavours, "", 0)]] : []),
      ...(type === "flavour" || type === "company" ? [["Brands", (i) => show(i.range?.brands, "", 0)]] : []),
      ["Countries", (i) => show(i.range?.countries, "", 0)],
      ...(company ? [["Zomato", (i) => (i.popularity?.zomato ? `★ ${fmt(i.popularity.zomato.rating)} · ${fmt(i.popularity.zomato.reviews, 0)} reviews · ${i.popularity.zomato.outlets} outlet${i.popularity.zomato.outlets === 1 ? "" : "s"}` : noData)]] : []),
      ...(type !== "flavour" ? [["Segment", (i) => (i.segment ? esc(i.segment) : noData)]] : []),
      ["kcal / 100 g", (i) => show(i.nutrition?.kcal)],
      ["Fat", (i) => show(i.nutrition?.fat, " g")],
      ["Sat. fat", (i) => show(i.nutrition?.satFat, " g")],
      ["Sugar", (i) => show(i.nutrition?.sugar, " g")],
      ["Protein", (i) => show(i.nutrition?.protein, " g")],
      ["Price / 100 ml·g", (i) => priceCell(i.price)],
    ];
    return `<h4>Facts</h4><div class="table-wrap"><table class="cmp-facts"><thead><tr><th></th>${items.map((i) => `<th>${esc(i.name)}</th>`).join("")}</tr></thead><tbody>
      ${rows.map(([label, f]) => `<tr><th>${esc(label)}</th>${items.map((i) => `<td>${f(i)}</td>`).join("")}</tr>`).join("")}
      </tbody></table></div><p class="cmp-sub">Nutrition is the median over each item's products with a nutrition table${items.some((i) => i.nutrition?.per === "100 ml") ? " (some per 100 ml)" : ""}.</p>`;
  }

  function flavourBrands(item) {
    if (!item.brands?.length) return "";
    return `<h4>${esc(item.name)}: brands that make it</h4><div class="table-wrap"><table class="cmp-facts"><thead><tr><th>Brand</th><th>Products</th><th>Price / 100 ml·g</th><th>Ingredient ratios</th><th></th></tr></thead><tbody>
      ${item.brands.map((b) => `<tr><td><strong>${esc(b.name)}</strong></td><td>${b.products}</td><td>${priceCell(b.price)}</td><td>${ingredientsBar(b.ingredients)}<div>${ingredientMeta(b.ingredients)}</div></td><td>${button({ type: "brand", id: b.id, label: b.name })}</td></tr>`).join("")}
      </tbody></table></div>`;
  }

  panelEl.addEventListener("input", (e) => {
    const s = e.target.closest("[data-weight]");
    if (!s) return;
    weights[s.dataset.weight] = Number(s.value);
    s.nextElementSibling.textContent = s.value;
    save();
    clearTimeout(panelEl._t);
    panelEl._t = setTimeout(() => {
      const open = panelEl.querySelector(".cmp-weights")?.open;
      const scroll = panelEl.scrollTop;
      renderPanel();
      if (open === false) panelEl.querySelector(".cmp-weights").open = false;
      panelEl.scrollTop = scroll;
    }, 120);
  });
  panelEl.addEventListener("click", async (e) => {
    if (e.target.closest(".cmp-close")) return closePanel();
    const x = e.target.closest("[data-cmp-remove]");
    if (x) return remove(x.dataset.cmpRemove);
    if (e.target.closest(".cmp-reset")) {
      weights = { ...C.DEFAULT_WEIGHTS };
      save();
      return renderPanel();
    }
    if (e.target.closest(".cmp-share")) {
      syncUrl();
      const b = e.target.closest(".cmp-share");
      try {
        await navigator.clipboard.writeText(location.href);
        b.textContent = "✓ Link copied";
      } catch {
        prompt("Copy this link:", location.href);
      }
      setTimeout(() => (b.textContent = "🔗 Copy link"), 2000);
    }
    if (e.target.closest(".cmp-csv") && data) {
      const blob = new Blob([C.toCsv(data.items, weights, data.fx)], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `ice-cream-comparison-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 1000);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panelOpen()) closePanel();
  });

  // ------------------------------------------------------------------------------------------- start
  const shared = load();
  function start() {
    document.body.append(trayEl, panelEl);
    renderTray();
    refreshButtons();
    syncUrl();
    if (shared) openPanel();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  window.Compare = { button, refreshButtons, add, remove, open: openPanel, keys: () => tray.map((t) => t.key) };
})();
