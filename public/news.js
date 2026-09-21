// News & Trends page: search -> live report.
(() => {
  const $ = (id) => document.getElementById(id);
  const form = $("news-form");
  const input = $("news-query");
  const btn = $("news-btn");
  const statusEl = $("news-status");
  const reportEl = $("report");
  const tooltip = $("tooltip");

  const QUICK_TOPICS = [
    ["Industry pulse", ""], ["Launches & new flavours", "new flavour launch"], ["Pistachio", "pistachio"],
    ["Mango", "mango"], ["Protein / healthy", "protein OR sugar-free OR low calorie"], ["Plant-based", "plant-based OR vegan OR dairy-free"],
    ["Quick commerce", "Blinkit OR Zepto OR Instamart OR Swiggy"], ["FSSAI & recalls", "FSSAI OR recall"],
    ["Kulfi & Indian flavours", "kulfi OR kesar OR paan OR gulkand"], ["Amul", "Amul"], ["Reliance / Bombay Creamery", "Bombay Creamery OR Reliance"],
    ["Gelato", "gelato"],
  ];
  const STORIES_STEP = 10;
  const ARTICLES_STEP = 50;

  let report = null;
  let controller = null;
  let storiesShown = STORIES_STEP;
  let articlesShown = ARTICLES_STEP;
  let termFilter = null; // { field, term }
  let storyRegion = ""; // "" | "India" | "Global"
  let timerId = null;

  // ------------------------------------------------------------------ helpers
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");
  const plural = (n, word, many = word + "s") => `${n} ${n === 1 ? word : many}`;
  const fmtDay = (iso) => {
    if (!iso) return "";
    const d = new Date(iso + "T00:00:00");
    return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  };

  function setStatus(html, isError = false) {
    statusEl.hidden = !html;
    statusEl.innerHTML = html || "";
    statusEl.classList.toggle("error", isError);
  }

  function showTip(evt, html) {
    tooltip.innerHTML = html;
    tooltip.hidden = false;
    const pad = 14;
    const { innerWidth: w, innerHeight: h } = window;
    const r = tooltip.getBoundingClientRect();
    let x = evt.clientX + pad, y = evt.clientY + pad;
    if (x + r.width > w - 8) x = evt.clientX - r.width - pad;
    if (y + r.height > h - 8) y = evt.clientY - r.height - pad;
    tooltip.style.left = `${Math.max(8, x)}px`;
    tooltip.style.top = `${Math.max(8, y)}px`;
  }
  const hideTip = () => { tooltip.hidden = true; };

  // ------------------------------------------------------------------ search
  QUICK_TOPICS.forEach(([label, q]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = label;
    b.addEventListener("click", () => { input.value = q; run(); });
    $("quick-topics").appendChild(b);
  });

  form.addEventListener("submit", (e) => { e.preventDefault(); run(); });
  ["opt-region", "opt-days", "opt-deep"].forEach((id) => $(id).addEventListener("change", () => { if (report) run(); }));

  function currentParams() {
    return { query: input.value.trim(), region: $("opt-region").value, days: Number($("opt-days").value), deep: $("opt-deep").checked };
  }

  function syncUrl(p) {
    const u = new URL(location.href);
    u.search = "";
    if (p.query) u.searchParams.set("q", p.query);
    if (p.region !== "all") u.searchParams.set("region", p.region);
    if (p.days !== 14) u.searchParams.set("days", p.days);
    if (p.deep) u.searchParams.set("deep", "1");
    history.replaceState(null, "", u);
  }

  async function run() {
    const p = currentParams();
    syncUrl(p);
    if (controller) controller.abort();
    controller = new AbortController();
    const started = Date.now();
    const what = p.query ? `“${esc(p.query)}”` : "the ice cream industry";
    const tick = () => {
      const s = Math.round((Date.now() - started) / 1000);
      setStatus(`<span class="spinner"></span>Scanning Google News, Bing News and trade press for ${what}… ${s ? s + "s" : ""}${p.deep ? " (reading articles in full takes up to ~30s)" : ""}`);
    };
    tick();
    clearInterval(timerId);
    timerId = setInterval(tick, 1000);
    btn.disabled = true;
    try {
      const res = await fetch("/api/news", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(p),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
      report = data;
      termFilter = null;
      storiesShown = STORIES_STEP;
      articlesShown = ARTICLES_STEP;
      render();
      setStatus("");
      loadInsights(p);
    } catch (err) {
      if (err.name === "AbortError") return;
      setStatus(esc(err.message || "Something went wrong."), true);
    } finally {
      clearInterval(timerId);
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------------ render
  function render() {
    const r = report;
    const m = r.meta;
    reportEl.hidden = false;
    $("report-title").textContent = m.query ? `“${m.query}”` : "Ice cream industry pulse";
    const regionLabel = { all: "India + Global", india: "India", global: "Global" }[m.region];
    const when = new Date(m.generatedAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    $("report-sub").textContent =
      `${regionLabel} · last ${m.days} days · ${m.feedsOk}/${m.feedsTotal} sources answered · ${m.rawItems} results scanned` +
      `${m.deep ? ` · ${m.readInFull} articles read in full` : ""} · ${when}${m.cached ? " (cached)" : ""} · ${(m.tookMs / 1000).toFixed(1)}s`;

    renderKpis(r);
    renderOwnBrand(r);
    $("insights").hidden = true;
    renderTimeline(r.timeline);
    renderStories();
    const catalogue = new Set(m.catalogueFlavours || []);
    $("flavour-note").textContent = catalogue.size ? "Badge = in your range" : "";
    renderTerms("terms-flavours", r.flavours, "flavours", 14, catalogue);
    renderTerms("terms-ingredients", r.ingredients, "ingredients", 10);
    renderTerms("terms-brands", r.brands, "brands", 12);
    renderTerms("terms-formats", r.formats, "formats", 10);
    renderCategories(r.categories);
    fillCategoryFilter(r.categories);
    renderArticles();
    renderFeeds(m.feeds);
  }

  function renderKpis(r) {
    const k = r.kpis;
    const cards = [
      ["Articles", k.articles, `${k.india} India · ${k.global} global`],
      ["Stories", k.stories, "distinct events"],
      ["Top story", r.stories[0] ? plural(r.stories[0].articles, "article") : "–", r.stories[0] ? r.stories[0].category : ""],
      ["Main theme", k.topCategory ? r.categories[0].count : "–", k.topCategory || ""],
      ["Busiest day", k.busiestDay ? k.busiestDay.articles : "–", k.busiestDay ? fmtDay(k.busiestDay.date) : ""],
    ];
    if (r.meta.query) cards.splice(2, 0, ["Mention your search", k.headlineMatches, "in headline or snippet"]);
    $("kpis").innerHTML = cards
      .map(([label, value, sub]) => `<div class="kpi"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="sub">${esc(sub)}</div></div>`)
      .join("");
  }

  function renderOwnBrand(r) {
    const el = $("own-brand");
    if (!r.ownBrand.length) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = `<h3>🎉 Your brand is in the news</h3><ul class="story-articles">${r.ownBrand
      .map((a) => `<li><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">${esc(a.title)}</a> <span class="src">${esc(a.source)} · ${fmtDay(a.date)}</span></li>`)
      .join("")}</ul>`;
  }

  // Stacked columns (India bottom, Global top) with a 2px gap between segments.
  function renderTimeline(days) {
    const el = $("timeline");
    const W = Math.max(320, el.clientWidth || 900), H = 190, padL = 30, padB = 22, padT = 8;
    const innerW = W - padL - 4, innerH = H - padB - padT;
    const max = Math.max(1, ...days.map((d) => d.india + d.global));
    const step = max <= 5 ? 1 : max <= 12 ? 2 : max <= 30 ? 5 : max <= 60 ? 10 : max <= 150 ? 25 : 50;
    const top = Math.ceil(max / step) * step;
    const y = (v) => padT + innerH - (v / top) * innerH;
    const slot = innerW / days.length;
    const bw = Math.max(4, Math.min(28, slot * 0.62));
    const labelEvery = Math.ceil(days.length / Math.max(2, Math.floor(innerW / 64)));
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Articles per day, India and Global"><g class="grid">`;
    for (let v = 0; v <= top; v += step) svg += `<line x1="${padL}" x2="${W - 4}" y1="${y(v)}" y2="${y(v)}" /><text class="axis" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end" fill="currentColor" style="fill:var(--muted);font-size:11px">${v}</text>`;
    svg += `</g>`;
    days.forEach((d, i) => {
      const cx = padL + slot * i + slot / 2;
      const x = cx - bw / 2;
      const hI = (d.india / top) * innerH, hG = (d.global / top) * innerH;
      const gap = d.india && d.global ? 2 : 0;
      svg += `<g class="col" data-i="${i}">`;
      if (d.india) svg += `<path class="bar" fill="var(--india)" d="${colPath(x, y(0) - hI, bw, hI, !d.global)}" />`;
      if (d.global) svg += `<path class="bar" fill="var(--global)" d="${colPath(x, y(0) - hI - gap - Math.max(0, hG - gap), bw, Math.max(1, hG - gap), true)}" />`;
      svg += `<rect class="hit" x="${padL + slot * i}" y="${padT}" width="${slot}" height="${innerH}" /></g>`;
      const isLast = i === days.length - 1;
      if ((i % labelEvery === 0 && !(days.length - 1 - i < labelEvery && i !== days.length - 1)) || isLast) {
        svg += `<text x="${cx}" y="${H - 6}" text-anchor="middle" style="fill:var(--muted);font-size:11px">${esc(fmtDay(d.date))}</text>`;
      }
    });
    svg += `</svg>`;
    el.innerHTML = svg;
    el.querySelectorAll(".col").forEach((g) => {
      const d = days[Number(g.dataset.i)];
      g.addEventListener("mousemove", (e) =>
        showTip(e, `<b>${esc(fmtDay(d.date))}</b><div class="t-row"><span class="sw india"></span>India ${d.india}</div><div class="t-row"><span class="sw global"></span>Global ${d.global}</div>`));
      g.addEventListener("mouseleave", hideTip);
    });
  }

  // A column with a 4px rounded top (data end) and a square base on the axis.
  function colPath(x, yTop, w, h, roundTop) {
    const r = roundTop ? Math.min(4, h, w / 2) : 0;
    return `M${x},${yTop + h} L${x},${yTop + r} Q${x},${yTop} ${x + r},${yTop} L${x + w - r},${yTop} Q${x + w},${yTop} ${x + w},${yTop + r} L${x + w},${yTop + h} Z`;
  }

  function tagList(s) {
    const t = [];
    s.brands.slice(0, 3).forEach((b) => t.push(`<span class="tag brand">${esc(b)}</span>`));
    s.flavours.slice(0, 3).forEach((f) => t.push(`<span class="tag flav">${esc(f)}</span>`));
    s.ingredients.slice(0, 2).forEach((f) => t.push(`<span class="tag ingr">${esc(f)}</span>`));
    return t.join("");
  }

  function renderStories() {
    // India / Global tabs rank stories by how many of their articles come from that region.
    const regionCount = (s) => (storyRegion === "India" ? s.indiaArticles : s.articles - s.indiaArticles);
    const list = report.stories
      .filter((s) => (!s.promo || report.stories.length < 5) && (!storyRegion || regionCount(s) > 0))
      .sort((a, b) => (storyRegion ? regionCount(b) - regionCount(a) : 0) || b.articles - a.articles);
    const shown = list.slice(0, storiesShown);
    $("stories").innerHTML = shown.length
      ? shown
          .map((s) => {
            const dates = s.first === s.latest ? fmtDay(s.latest) : `${fmtDay(s.first)} – ${fmtDay(s.latest)}`;
            const pubs = s.publishers > 1 ? ` · ${s.publishers} publishers` : "";
            return `<li id="story-${esc(s.id)}">
              <div class="story-size"><b>${s.articles}</b><span>${s.articles === 1 ? "article" : "articles"}</span></div>
              <div>
                <a class="story-title" href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener">${esc(s.headline)}</a>
                <div class="story-meta">${esc(s.source)}${pubs} · ${esc(dates)} · ${esc(s.region)} · <span class="tag cat">${esc(s.category)}</span></div>
                ${s.summary ? `<p class="story-summary">${esc(s.summary)}</p>` : ""}
                <div>${tagList(s)}</div>
                ${s.articles > 1 ? `<button type="button" class="story-more" data-story="${esc(s.id)}">See all ${s.articles} articles ▾</button><ul class="story-articles" hidden></ul>` : ""}
              </div></li>`;
          })
          .join("")
      : `<li class="empty">No ${storyRegion ? storyRegion + " " : ""}stories matched. Try a broader search or a longer period.</li>`;
    $("more-stories").hidden = list.length <= storiesShown;
    $("stories").querySelectorAll(".story-more").forEach((b) =>
      b.addEventListener("click", () => {
        const ul = b.nextElementSibling;
        if (!ul.hidden) { ul.hidden = true; b.textContent = b.textContent.replace("▴", "▾"); return; }
        const arts = report.articles.filter((a) => a.storyId === b.dataset.story);
        ul.innerHTML = arts
          .map((a) => `<li><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">${esc(a.title)}</a> <span class="src">${esc(a.source)} · ${fmtDay(a.date)}</span></li>`)
          .join("");
        ul.hidden = false;
        b.textContent = b.textContent.replace("▾", "▴");
      }));
  }
  $("more-stories").addEventListener("click", () => { storiesShown += STORIES_STEP; renderStories(); });
  $("story-tabs").querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => {
      storyRegion = b.dataset.region;
      $("story-tabs").querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      storiesShown = STORIES_STEP;
      renderStories();
    }));

  function trendBadge(t) {
    if (t.count < 3) return "";
    if (t.recent > t.earlier * 1.5 && t.recent - t.earlier >= 2) return `<span class="trend up" title="More in the most recent half of the period">▲</span>`;
    if (t.earlier > t.recent * 1.5 && t.earlier - t.recent >= 2) return `<span class="trend down" title="Less in the most recent half of the period">▼</span>`;
    return "";
  }

  function barRow(t, max, field, badge) {
    const wI = (t.india / max) * 100, wG = (t.global / max) * 100;
    const segs = `${t.india ? `<span class="seg india" style="width:${wI}%"></span>` : ""}${t.global ? `<span class="seg global" style="width:${wG}%"></span>` : ""}`;
    return `<button type="button" class="bar-row" data-field="${field}" data-term="${esc(t.term)}">
      <span class="bar-label" title="${esc(t.term)}">${esc(t.term)}${badge ? `<span class="badge">${badge}</span>` : ""}</span>
      <span class="bar-track">${segs}</span>
      <span class="bar-num">${t.count}${trendBadge(t)}</span></button>`;
  }

  function wireBars(container, items, field) {
    container.querySelectorAll(".bar-row").forEach((row, i) => {
      const t = items[i];
      row.addEventListener("mousemove", (e) => {
        const ex = (t.examples || [])[0];
        showTip(e, `<b>${esc(t.term)}</b>${t.group ? ` <span style="opacity:.7">(${esc(t.group)})</span>` : ""}
          <div class="t-row"><span class="sw india"></span>India ${t.india}</div><div class="t-row"><span class="sw global"></span>Global ${t.global}</div>
          ${t.stories ? `<div>${plural(t.stories, "story", "stories")}</div>` : ""}
          ${t.recent || t.earlier ? `<div>Newer half of period: ${t.recent} · older half: ${t.earlier}</div>` : ""}
          ${ex ? `<div class="t-ex">e.g. “${esc(ex.title)}”</div>` : ""}<div class="t-ex">Click to see the articles</div>`);
      });
      row.addEventListener("mouseleave", hideTip);
      row.addEventListener("click", () => setTermFilter(field, t.term));
    });
  }

  function renderTerms(id, items, field, limit, catalogue) {
    const el = $(id);
    const list = (items || []).slice(0, limit);
    if (!list.length) { el.innerHTML = `<div class="empty">None mentioned in these headlines.${report.meta.deep ? "" : " Tick “Read top articles in full” to look inside the articles."}</div>`; return; }
    const max = Math.max(...list.map((t) => t.count));
    el.innerHTML = list.map((t) => barRow(t, max, field, catalogue && catalogue.has(t.term) ? "yours" : "")).join("");
    wireBars(el, list, field);
  }

  function renderCategories(cats) {
    const el = $("categories");
    if (!cats.length) { el.innerHTML = `<div class="empty">No articles.</div>`; return; }
    const items = cats.map((c) => ({ term: c.name, count: c.count, india: c.india, global: c.global, recent: 0, earlier: 0 }));
    const max = Math.max(...items.map((t) => t.count));
    el.innerHTML = items.map((t) => barRow(t, max, "category", "")).join("");
    wireBars(el, items, "category");
  }

  // ------------------------------------------------------------------ articles
  function fillCategoryFilter(cats) {
    $("f-category").innerHTML = `<option value="">All categories</option>` + cats.map((c) => `<option>${esc(c.name)}</option>`).join("");
  }

  function setTermFilter(field, term) {
    if (field === "category") {
      $("f-category").value = term;
      termFilter = null;
    } else {
      termFilter = { field, term };
    }
    articlesShown = ARTICLES_STEP;
    renderArticles();
    const card = $("articles-card");
    card.scrollIntoView({ behavior: "smooth", block: "start" });
    card.classList.remove("highlight");
    void card.offsetWidth;
    card.classList.add("highlight");
  }

  function filteredArticles() {
    const text = $("f-text").value.trim().toLowerCase();
    const cat = $("f-category").value;
    const reg = $("f-region").value;
    return report.articles.filter((a) =>
      (!text || `${a.title} ${a.source} ${a.summary}`.toLowerCase().includes(text)) &&
      (!cat || a.category === cat) &&
      (!reg || a.region === reg) &&
      (!termFilter || (a[termFilter.field] || []).includes(termFilter.term)));
  }

  function renderArticles() {
    const list = filteredArticles();
    const tf = $("f-term");
    if (termFilter) {
      tf.hidden = false;
      tf.innerHTML = `${esc(termFilter.term)} <button type="button" aria-label="Clear filter">×</button>`;
      tf.querySelector("button").addEventListener("click", () => { termFilter = null; renderArticles(); });
    } else tf.hidden = true;
    $("articles-count").textContent = `(${list.length}${list.length !== report.articles.length ? ` of ${report.articles.length}` : ""})`;
    const shown = list.slice(0, articlesShown);
    $("articles-body").innerHTML = shown.length
      ? shown
          .map((a) => {
            const tags = [
              a.ownBrand ? `<span class="tag own">You</span>` : "",
              ...a.brands.slice(0, 3).map((b) => `<span class="tag brand">${esc(b)}</span>`),
              ...a.flavours.slice(0, 3).map((f) => `<span class="tag flav">${esc(f)}</span>`),
              ...a.ingredients.slice(0, 2).map((f) => `<span class="tag ingr">${esc(f)}</span>`),
            ].join("");
            return `<tr><td>${esc(fmtDay(a.date))}</td>
              <td><a href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener">${esc(a.title)}</a>
                <div class="a-src">${esc(a.source)} · ${esc(a.region)}${a.storySize > 1 ? ` · part of a ${a.storySize}-article story` : ""}</div>
                ${a.summary ? `<div class="a-sum">${esc(a.summary.slice(0, 220))}${a.summary.length > 220 ? "…" : ""}</div>` : ""}</td>
              <td><span class="tag cat">${esc(a.category)}</span></td>
              <td>${tags || `<span class="missing">–</span>`}</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="4" class="empty">No articles match these filters.</td></tr>`;
    $("more-articles").hidden = list.length <= articlesShown;
  }
  ["f-text", "f-category", "f-region"].forEach((id) => $(id).addEventListener("input", () => { articlesShown = ARTICLES_STEP; renderArticles(); }));
  $("more-articles").addEventListener("click", () => { articlesShown += ARTICLES_STEP; renderArticles(); });

  function renderFeeds(feeds) {
    $("feeds-body").innerHTML = `<div class="table-wrap"><table><thead><tr><th>Source</th><th>Type</th><th>Edition</th><th>Status</th><th>Results</th><th>Time</th></tr></thead><tbody>${feeds
      .map((f) => `<tr><td>${esc(f.name)}</td><td>${esc(f.via.replace("_", " "))}</td><td>${esc(f.edition || "–")}</td>
        <td class="${f.status === "ok" ? "ok" : "bad"}">${esc(f.status)}</td><td>${f.found}</td><td>${(f.ms / 1000).toFixed(1)}s</td></tr>`)
      .join("")}</tbody></table></div>`;
  }

  // ------------------------------------------------------------------ insights (optional, needs GEMINI_API_KEY)
  async function loadInsights(p) {
    const r = report;
    if (!r.stories.length) return;
    const box = $("insights");
    const body = $("insights-body");
    box.hidden = false;
    body.innerHTML = `<p class="status"><span class="spinner"></span>Writing takeaways…</p>`;
    try {
      const res = await fetch("/api/news-insights", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: r.meta.query, days: r.meta.days,
          stories: r.stories.slice(0, 25).map(({ id, headline, articles, category, region, latest }) => ({ id, headline, articles, category, region, latest })),
          flavours: r.flavours.slice(0, 12), ingredients: r.ingredients.slice(0, 12), brands: r.brands.slice(0, 12),
        }),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (report !== r) return; // a newer search replaced this report
      if (res.status === 501) { box.hidden = true; return; } // no Gemini key: quietly skip
      if (!res.ok) throw new Error(data.error || "Couldn't write takeaways.");
      body.innerHTML = `<ul>${data.takeaways
        .map((t) => `<li>${esc(t.point)}${t.stories.map((s) => ` <a class="ref" href="#story-${esc(s)}" data-story="${esc(s)}">[${esc(s)}]</a>`).join("")}</li>`)
        .join("")}</ul>${data.watch?.length ? `<div class="watch"><h4>Worth testing</h4><ul>${data.watch.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : ""}
        <div class="model">AI-written from the headlines above (${esc(data.model)}). Check the linked stories before acting on it.</div>`;
      body.querySelectorAll(".ref").forEach((a) =>
        a.addEventListener("click", (e) => {
          const id = a.dataset.story;
          const idx = report.stories.findIndex((s) => s.id === id);
          if (idx >= storiesShown) { storiesShown = idx + 1; renderStories(); }
          const li = $(`story-${id}`);
          if (li) { e.preventDefault(); li.scrollIntoView({ behavior: "smooth", block: "center" }); li.classList.remove("highlight"); void li.offsetWidth; li.classList.add("highlight"); }
        }));
    } catch (err) {
      if (err.name === "AbortError" || report !== r) return;
      body.innerHTML = `<p class="status error">${esc(err.message)}</p>`;
    }
  }

  // ------------------------------------------------------------------ CSV + share
  function csv(rows) {
    return "﻿" + rows.map((r) => r.map((v) => {
      const s = Array.isArray(v) ? v.join("; ") : String(v ?? "");
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(",")).join("\r\n");
  }
  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const slug = () => `${(report.meta.query || "pulse").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}_${report.meta.generatedAt.slice(0, 10)}`;

  $("dl-articles").addEventListener("click", () => {
    const rows = [["Date", "Headline", "Source", "Region", "Category", "Tags", "Flavours", "Ingredients / formulation", "Brands", "Formats", "Story", "Story size", "Summary", "URL"]];
    for (const a of filteredArticles()) {
      rows.push([a.date, a.title, a.source, a.region, a.category, a.tags, a.flavours, a.ingredients, a.brands, a.formats, a.storyId, a.storySize, a.summary, a.url]);
    }
    download(`icecream-articles_${slug()}.csv`, csv(rows));
  });
  $("dl-stories").addEventListener("click", () => {
    const rows = [["Story", "Headline", "Articles", "Publishers", "First reported", "Latest", "Category", "Region", "Brands", "Flavours", "Ingredients", "Covered by", "URL"]];
    for (const s of report.stories) {
      rows.push([s.id, s.headline, s.articles, s.publishers, s.first, s.latest, s.category, s.region, s.brands, s.flavours, s.ingredients, s.publisherSample, s.url]);
    }
    download(`icecream-stories_${slug()}.csv`, csv(rows));
  });
  $("copy-link").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $("copy-link").textContent = "✓ Copied";
      setTimeout(() => { $("copy-link").textContent = "🔗 Copy link"; }, 1500);
    } catch {
      setStatus(`Copy this link: <a href="${esc(location.href)}">${esc(location.href)}</a>`);
    }
  });

  window.addEventListener("resize", () => { if (report) renderTimeline(report.timeline); });

  // ------------------------------------------------------------------ start: run straight away
  const params = new URLSearchParams(location.search);
  input.value = params.get("q") || "";
  if (params.get("region")) $("opt-region").value = params.get("region");
  if (params.get("days")) $("opt-days").value = params.get("days");
  $("opt-deep").checked = params.get("deep") === "1";
  run();
})();
