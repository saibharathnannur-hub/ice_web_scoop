// Compare tray and panel, on every page that loads compare-core.js + compare.js.
//   Compare.button({ type, id | name, label }) -> HTML for a "+ Compare" button (clicks are handled here)
// The tray keeps its items in localStorage (when the browser allows it) and in the URL (?compare=...&w=...&x=...&m=all),
// so a comparison can be shared as a link. The panel reads /api/db/compare (visible rows only); its HTML comes from
// CompareCore.renderGroup. Every number opens its sources on click, Enter or hover: source name, link, extraction
// method, fetch date, confidence, declared / estimated. Scores and ranks open their formula.
(function () {
  "use strict";
  const C = window.CompareCore;
  const STORE_KEY = "iceScout.compare.v2";
  const CHUNK = 12; // items per API request

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ------------------------------------------------------------------------------------------- state
  let tray = []; // [{ key, label }]
  let weights = { ...C.DEFAULT_WEIGHTS };
  let off = []; // unticked ranking fields
  let mode = "verified"; // or "all": include estimated / medium-confidence rows
  let data = null; // { fx, minN, items }
  let loadedFor = "";

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (saved && Array.isArray(saved.tray)) tray = saved.tray.filter((t) => C.parseKey(t.key));
      if (saved?.weights) weights = C.decodeWeights(C.encodeWeights(saved.weights));
      if (Array.isArray(saved?.off)) off = saved.off.filter((f) => C.RANK_FIELDS.includes(f));
      if (saved?.mode === "all") mode = "all";
    } catch {
      /* private mode or blocked storage: the tray lives in the URL only */
    }
    const fromUrl = C.parseCompareQuery(location.search);
    if (fromUrl.keys.length) {
      const labels = new Map(tray.map((t) => [t.key, t.label]));
      tray = fromUrl.keys.map((key) => ({ key, label: labels.get(key) || null }));
      weights = fromUrl.weights;
      off = fromUrl.off;
      mode = fromUrl.mode;
      return true; // opened from a shared link
    }
    return false;
  }
  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ tray, weights, off, mode }));
    } catch {
      /* storage full or blocked */
    }
    syncUrl();
  }
  function syncUrl() {
    const params = new URLSearchParams(location.search);
    for (const k of ["compare", "w", "x", "m"]) params.delete(k);
    for (const [k, v] of new URLSearchParams(C.buildCompareQuery(tray.map((t) => t.key), weights, { off, mode }))) params.set(k, v);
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
    loadedFor = tray.map((t) => t.key).join(",");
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
  const popEl = document.createElement("div");
  popEl.className = "cmp-pop";
  popEl.setAttribute("role", "dialog");
  popEl.hidden = true;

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
    closePop();
    document.body.classList.remove("cmp-locked");
  }
  const head = (extra = "") => `<div class="cmp-head"><h2>Compare</h2>${extra}<button type="button" class="cmp-close" aria-label="Close">×</button></div>`;
  async function openPanel() {
    if (!tray.length) return;
    panelEl.hidden = false;
    document.body.classList.add("cmp-locked");
    const want = tray.map((t) => t.key).join(",");
    if (data && loadedFor === want) return renderPanel();
    panelEl.innerHTML = `${head()}<p class="cmp-loading">Loading ${tray.length} item${tray.length === 1 ? "" : "s"} and their sources…</p>`;
    try {
      const keys = tray.map((t) => t.key);
      const parts = [];
      for (let i = 0; i < keys.length; i += CHUNK) {
        const res = await fetch(`/api/db/compare?items=${encodeURIComponent(keys.slice(i, i + CHUNK).join(","))}`);
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        parts.push(body);
      }
      data = { fx: parts[0]?.fx, minN: parts[0]?.minN ?? 3, items: parts.flatMap((p) => p.items) };
      C.minN = data.minN;
      loadedFor = want;
      for (const t of tray) if (!t.label) t.label = data.items.find((i) => i.key === t.key)?.name || t.key;
      save();
      renderTray();
      renderPanel();
    } catch (err) {
      panelEl.innerHTML = `${head()}<p class="status error">The comparison couldn't load: ${esc(err.message)}</p>`;
    }
  }

  const FIELD_LABEL = { milk_pct: "milk solids + milk fat", vegfat_listed: "vegetable fat listed", additives: "stabilisers / emulsifiers", price: "price", sugar: "sugar", satfat: "saturated fat", zomato_rating: "Zomato rating", zomato_outlets: "Zomato outlets", countries: "countries", flavours: "flavours (brands, companies)", brands: "brands making it (flavours)" };
  const PILLAR_OF = { milk_pct: "quality", vegfat_listed: "quality", additives: "quality", price: "value", sugar: "health", satfat: "health", zomato_rating: "popularity", zomato_outlets: "popularity", countries: "popularity", flavours: "range", brands: "range" };
  function controls() {
    return `<div class="cmp-controls">
      <label class="cmp-mode"><input type="checkbox" data-mode ${mode === "all" ? "checked" : ""}/> Include estimated / medium-confidence data <small>(shown and labelled; the ranking always uses verified values only)</small></label>
      <details class="cmp-weights"><summary>Ranking weights and fields</summary>
      ${C.PILLARS.map((p) => `<div class="cmp-pillar"><label class="cmp-slider"><span>${C.PILLAR_LABEL[p]}</span>
        <input type="range" min="0" max="100" step="5" value="${weights[p]}" data-weight="${p}" aria-label="${C.PILLAR_LABEL[p]} weight" />
        <output>${weights[p]}</output></label>
        <div class="cmp-ticks">${C.RANK_FIELDS.filter((f) => PILLAR_OF[f] === p).map((f) => `<label><input type="checkbox" data-field="${f}" ${off.includes(f) ? "" : "checked"}/> ${esc(FIELD_LABEL[f])}</label>`).join("")}</div></div>`).join("")}
      <p class="cmp-sub">An item is ranked only if it has a verified value for every ticked field of every weighted pillar. Untick a field, or set a pillar's weight to 0, to rank on the rest; nothing is ever filled in.</p>
      <button type="button" class="cmp-untick">Untick fields some items lack</button> <button type="button" class="cmp-reset">Reset</button>
      </details></div>`;
  }

  function renderPanel() {
    if (!data) return;
    closePop();
    const groups = C.groupItems(data.items);
    panelEl.innerHTML = `
      ${head(`<div class="cmp-head-actions">
          <a class="cmp-method" href="methodology.html" target="_blank" rel="noopener">How we compare</a>
          <button type="button" class="cmp-share">🔗 Copy link</button>
          <button type="button" class="cmp-csv">⬇ CSV</button>
        </div>`)}
      ${controls()}
      <p class="cmp-sub">${mode === "verified" ? "Showing <b>verified data only</b>: high-confidence rows, percentages declared on the pack, no flagged rows." : "Showing verified <b>and</b> estimated / medium-confidence data; estimates are labelled and hatched."} Click any number for its sources. Brand, company and flavour values are medians over products, with n and the range; with fewer than ${esc(data.minN)} products a value shows as “insufficient data”.</p>
      ${groups.map((g) => C.renderGroup(g, { mode, weights, off })).join("")}
      <p class="cmp-foot">Hidden (unverified) and plausibility-flagged rows are never used. Prices are per 100 g or per 100 ml (never mixed), only where the pack size and its unit are known and the currency is stated, in rupees at the ${esc(data.fx?.source || "")} rate of ${esc(data.fx?.date || "")}. Zomato figures are outlet-level and proprietary. <a href="methodology.html" target="_blank" rel="noopener">How we compare</a>.</p>`;
  }

  // ------------------------------------------------------------------------------------------- popovers
  function closePop() {
    popEl.hidden = true;
    popEl.innerHTML = "";
    popEl._ref = null;
  }
  function placePop(target) {
    if (window.matchMedia?.("(max-width: 720px)").matches) {
      popEl.classList.add("cmp-pop-sheet");
      return;
    }
    popEl.classList.remove("cmp-pop-sheet");
    const r = target.getBoundingClientRect();
    const w = Math.min(460, window.innerWidth - 24);
    popEl.style.width = `${w}px`;
    popEl.style.left = `${Math.max(12, Math.min(r.left, window.innerWidth - w - 12))}px`;
    const below = r.bottom + 8;
    popEl.style.top = `${below + 320 > window.innerHeight ? Math.max(12, r.top - 328) : below}px`;
  }
  function findMetric(ref) {
    const [key, m, field, brand] = ref.split("|");
    const item = data?.items.find((i) => i.key === key);
    if (!item) return null;
    const b = brand ? item.brands?.find((x) => String(x.id) === brand) : null;
    const views = brand ? b?.views : item.views;
    return { item, mode: m, field, brand: brand || null, metric: views?.[m]?.metrics?.[field] || null, name: b ? `${item.name} · ${b.name}` : item.name };
  }
  function popHtml(found, all = null) {
    return `<button type="button" class="cmp-pop-close" aria-label="Close">×</button>${C.sourcesHtml(found.metric, { name: found.name, field: found.field, mode: found.mode, fx: data.fx, minN: data.minN, all })}`;
  }
  function showSources(target) {
    const found = findMetric(target.dataset.src);
    if (!found) return;
    popEl.innerHTML = popHtml(found);
    popEl._ref = target.dataset.src;
    popEl.hidden = false;
    placePop(target);
  }
  function showScore(target) {
    const key = target.dataset.score;
    const item = data?.items.find((i) => i.key === key);
    const group = item && C.groupItems(data.items).find((g) => g.type === item.type);
    if (!group) return;
    popEl.innerHTML = `<button type="button" class="cmp-pop-close" aria-label="Close">×</button>${C.scoreHtml(group, key, { weights, off })}`;
    popEl._ref = null;
    popEl.hidden = false;
    placePop(target);
  }
  async function allSources(ref) {
    const found = findMetric(ref);
    const params = new URLSearchParams({ item: found.item.key, field: found.field, mode: found.mode });
    if (found.brand) params.set("brand", found.brand);
    const res = await fetch(`/api/db/compare-sources?${params}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return { found, metric: body.metric };
  }
  function download(text, name) {
    const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }
  popEl.addEventListener("click", async (e) => {
    if (e.target.closest(".cmp-pop-close")) return closePop();
    const ref = popEl._ref;
    const btn = e.target.closest("[data-more],[data-sources-csv]");
    if (!ref || !btn) return;
    btn.disabled = true;
    btn.textContent = "Loading…";
    try {
      const { found, metric } = await allSources(ref);
      if (btn.dataset.sourcesCsv) {
        download(C.sourcesCsv(found.item.key, found.field, found.mode, metric), `sources-${found.item.key.replace(/[^a-z0-9]+/gi, "-")}-${found.field}-${found.mode}.csv`);
        btn.textContent = "⬇ Sources CSV";
        btn.disabled = false;
      } else {
        popEl.innerHTML = popHtml(found, metric.sources);
      }
    } catch (err) {
      btn.textContent = `Couldn't load: ${err.message}`;
    }
  });
  document.addEventListener("click", (e) => {
    if (popEl.hidden || popEl.contains(e.target) || e.target.closest("[data-src],[data-score]")) return;
    closePop();
  });

  // ------------------------------------------------------------------------------------------- panel events
  let rerender = null;
  const later = () => {
    clearTimeout(rerender);
    rerender = setTimeout(() => {
      const open = panelEl.querySelector(".cmp-weights")?.open;
      const scroll = panelEl.scrollTop;
      renderPanel();
      if (open) panelEl.querySelector(".cmp-weights").open = true;
      panelEl.scrollTop = scroll;
    }, 120);
  };
  panelEl.addEventListener("input", (e) => {
    const s = e.target.closest("[data-weight]");
    if (s) {
      weights[s.dataset.weight] = Number(s.value);
      s.nextElementSibling.textContent = s.value;
      save();
      return later();
    }
    const t = e.target.closest("input[data-field]");
    if (t) {
      off = t.checked ? off.filter((f) => f !== t.dataset.field) : [...new Set([...off, t.dataset.field])];
      save();
      return later();
    }
    if (e.target.closest("[data-mode]")) {
      mode = e.target.checked ? "all" : "verified";
      save();
      later();
    }
  });
  panelEl.addEventListener("click", async (e) => {
    if (e.target.closest(".cmp-close")) return closePanel();
    const x = e.target.closest("[data-cmp-remove]");
    if (x) return remove(x.dataset.cmpRemove);
    const src = e.target.closest("[data-src]");
    if (src) return showSources(src);
    const sc = e.target.closest("[data-score]");
    if (sc) return showScore(sc);
    if (e.target.closest(".cmp-reset")) {
      weights = { ...C.DEFAULT_WEIGHTS };
      off = [];
      save();
      return renderPanel();
    }
    if (e.target.closest(".cmp-untick")) {
      // Untick each ranking field that some present item lacks a verified value for (visible and reversible).
      const lacking = new Set();
      for (const g of C.groupItems(data.items)) {
        const basis = C.chooseBasis(g.items);
        for (const p of C.PILLARS) {
          for (const f of C.pillarFields(g.type, p, basis)) {
            if (g.items.some((i) => !i.missing && i.views.verified.metrics[f]?.status !== "ok")) lacking.add(C.offKey(f));
          }
        }
      }
      off = [...new Set([...off, ...lacking])];
      save();
      renderPanel();
      panelEl.querySelector(".cmp-weights").open = true;
      return;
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
    if (e.target.closest(".cmp-csv") && data) download(C.toCsv(data.items, weights, data.fx, { mode, off }), `ice-cream-comparison-${mode}-${new Date().toISOString().slice(0, 10)}.csv`);
  });
  panelEl.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const t = e.target.closest("[data-src],[data-score]");
    if (!t) return;
    e.preventDefault();
    t.dataset.src ? showSources(t) : showScore(t);
  });
  // Hovering a number shows its sources too (pointer devices); clicking pins them.
  let hoverTimer = null;
  panelEl.addEventListener("mouseover", (e) => {
    const t = e.target.closest("[data-src],[data-score]");
    if (!t || !window.matchMedia?.("(hover: hover)").matches) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => (t.dataset.src ? showSources(t) : showScore(t)), 450);
  });
  panelEl.addEventListener("mouseout", () => clearTimeout(hoverTimer));
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!popEl.hidden) return closePop();
    if (panelOpen()) closePanel();
  });

  // ------------------------------------------------------------------------------------------- start
  const shared = load();
  function start() {
    document.body.append(trayEl, panelEl, popEl);
    renderTray();
    refreshButtons();
    syncUrl();
    if (shared) openPanel();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  window.Compare = { button, refreshButtons, add, remove, open: openPanel, keys: () => tray.map((t) => t.key) };
})();
