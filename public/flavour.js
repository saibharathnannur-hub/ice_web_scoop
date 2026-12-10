// "Search by flavour" tab. Uses app.js's helpers (escapeHtml, formatPrice, ingredientChips, garbledBadge, perUnit)
// and format.js's formatDate: classic scripts share one global scope.
(() => {
  const tabBrand = document.getElementById("tab-brand");
  const tabFlavour = document.getElementById("tab-flavour");
  const brandPanel = document.getElementById("brand-panel");
  const flavourPanel = document.getElementById("flavour-panel");
  const form = document.getElementById("flavour-form");
  const input = document.getElementById("flavour-input");
  const countryInput = document.getElementById("flavour-country");
  const btn = document.getElementById("flavour-btn");
  const statusEl = document.getElementById("flavour-status");
  const resultsEl = document.getElementById("flavour-results");
  const titleEl = document.getElementById("flavour-title");
  const subEl = document.getElementById("flavour-sub");
  const barText = document.getElementById("flavour-bar-text");
  const onlineBtn = document.getElementById("flavour-online");
  const countriesEl = document.getElementById("flavour-countries");
  const webBtn = document.getElementById("flavour-web");
  const cmpBtn = (item) => (window.Compare ? window.Compare.button(item) : "");

  let last = null; // { q, country, data }

  function showTab(which) {
    const flavour = which === "flavour";
    tabBrand.classList.toggle("active", !flavour);
    tabFlavour.classList.toggle("active", flavour);
    tabBrand.setAttribute("aria-selected", String(!flavour));
    tabFlavour.setAttribute("aria-selected", String(flavour));
    brandPanel.hidden = flavour;
    flavourPanel.hidden = !flavour;
    if (flavour) input.focus();
    history.replaceState(null, "", flavour ? "#flavour" : location.pathname + location.search);
  }
  tabBrand.addEventListener("click", () => showTab("brand"));
  tabFlavour.addEventListener("click", () => showTab("flavour"));
  if (location.hash === "#flavour") showTab("flavour");

  function setStatus(text, isError = false) {
    statusEl.hidden = !text;
    statusEl.textContent = text || "";
    statusEl.classList.toggle("error", isError);
  }

  function productLine(p) {
    const price = p.price
      ? `<strong>${escapeHtml(formatPrice(p.price.price, p.price.currency))}</strong>${perUnit(p.price.perKgL, p.price.perKgL != null ? (p.unit === "g" ? "kg" : "L") : null, p.price.currency)}<span class="flavour-muted">${
          p.price.date ? ` · ${escapeHtml(formatDate(p.price.date))}` : ""}${p.price.country ? ` · ${escapeHtml(p.price.country)}` : ""}</span>`
      : `<span class="missing">No price yet</span>`;
    const ingredients = p.ingredients?.length
      ? garbledBadge(p.ingredientsFlagged) + ingredientChips(p.ingredients)
      : p.ingredientsText
        ? garbledBadge(p.ingredientsFlagged) + escapeHtml(p.ingredientsText.slice(0, 400))
        : `<span class="missing">Ingredients not found</span>`;
    const name = p.sourceUrl
      ? `<a href="${escapeHtml(p.sourceUrl)}" target="_blank" rel="noopener">${escapeHtml(p.name)}</a>`
      : escapeHtml(p.name);
    return `<li class="flavour-product">
        <div class="flavour-product-head">${name} ${cmpBtn({ type: "product", id: p.id, label: p.name })}${p.size ? ` <span class="size-chip">${escapeHtml(p.size)}</span>` : ""} ${price}</div>
        <div class="flavour-ingredients">${ingredients}</div>
      </li>`;
  }

  function render(data) {
    const shown = data.shown < data.total ? ` (showing ${data.shown.toLocaleString()})` : "";
    titleEl.innerHTML = `🍨 ${escapeHtml(data.family || data.query)} ${cmpBtn({ type: "flavour", name: data.family || data.query, label: data.family || data.query })}`;
    subEl.textContent = `${data.total.toLocaleString()} product${data.total === 1 ? "" : "s"} in ${data.countries.length} countr${data.countries.length === 1 ? "y" : "ies"}${shown}`;

    const words = data.mode === "family" ? `Searched as: ${data.terms.slice(0, 10).join(", ")}.` : "";
    const updated = data.lastUpdated ? `Last updated ${formatDate(data.lastUpdated)}.` : "";
    const o = data.online;
    let online = "";
    if (o?.error) online = o.error;
    else if (o?.searchedAt) {
      online = o.fromCache
        ? `Searched online on ${formatDate(o.searchedAt)} (${o.found} found): stored results shown, no new online search.`
        : `Searched online just now: ${o.found} found, ${o.saved} saved.`;
    }
    const w = data.web;
    let web = "";
    if (w?.error) web = w.error;
    else if (w?.searchedAt) {
      const sites = w.sites.map((x) => `${x.brand} (${x.error ? "couldn't be read" : `${x.grounded == null ? `${x.rows} rows (read earlier)` : `${x.grounded} of ${x.rows} rows confirmed on the page`}`})`).join(", ");
      web = `🌐 Web search ${w.fromCache ? `on ${formatDate(w.searchedAt)}` : "just now"}: ${w.sites.length ? `read ${sites}.` : "no brand menu pages found."}`;
    }
    barText.textContent = ["📦 From the saved database.", updated, words, online, web].filter(Boolean).join(" ");
    webBtn.textContent = w?.fromCache ? "🌐 Search the web again" : "🌐 Find brands on the web";
    onlineBtn.textContent = o?.fromCache ? "🔎 Search online again" : "🔎 Search online";

    countriesEl.innerHTML = data.countries.length
      ? data.countries
          .map(
            (c, i) => `<details class="flavour-country"${i < 3 ? " open" : ""}>
              <summary><strong>${escapeHtml(c.country)}</strong> <span class="flavour-muted">${c.products} product${c.products === 1 ? "" : "s"} · ${c.brands.length} brand${c.brands.length === 1 ? "" : "s"}</span></summary>
              ${c.brands
                .map(
                  (b) => `<div class="flavour-brand"><h3>${escapeHtml(b.name)} ${cmpBtn({ type: "brand", id: b.id, label: b.name })}</h3><ul>${b.products.map(productLine).join("")}</ul></div>`
                )
                .join("")}
            </details>`
          )
          .join("")
      : `<p class="missing">Nothing stored for this flavour yet. Try “Search online” or “Find brands on the web”.</p>`;
    window.Compare?.refreshButtons();
    resultsEl.hidden = false;
  }

  async function run({ online = false, fresh = false } = {}) {
    const q = input.value.trim();
    if (!q) return;
    const country = countryInput.value.trim();
    btn.disabled = onlineBtn.disabled = true;
    setStatus(online || fresh ? `Searching open sources online for “${q}”… (a few seconds)` : `Searching for “${q}”…`);
    try {
      const params = new URLSearchParams({ q });
      if (country) params.set("country", country);
      if (online) params.set("online", "1");
      if (fresh) params.set("fresh", "1");
      const res = await fetch(`/api/flavour?${params}`);
      const data = await res.json().catch(() => ({ error: `Unexpected response (HTTP ${res.status}).` }));
      if (!res.ok) throw new Error(data.error || "The flavour search failed.");
      last = { q, country, data };
      setStatus("");
      render(data);
      // A database miss also searches the web for brands that sell it (once a week per flavour, then from the tables).
      if (!online && !fresh && data.total === 0 && !data.web) runWeb();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      btn.disabled = onlineBtn.disabled = false;
    }
  }

  // Web search: Tavily finds brand pages, Gemini picks the brand-owned ones, each is read live with the grounding
  // check (same as a brand scan), and the stored flavour search is shown again with what was saved.
  async function runWeb({ fresh = false } = {}) {
    const q = last?.q || input.value.trim();
    if (!q) return;
    const country = last?.country ?? countryInput.value.trim();
    btn.disabled = onlineBtn.disabled = webBtn.disabled = true;
    setStatus(`Searching the web for brands that sell “${q}” and reading their menus… (up to a minute or two)`);
    try {
      const params = new URLSearchParams({ q });
      if (country) params.set("country", country);
      if (fresh) params.set("fresh", "1");
      const res = await fetch(`/api/flavour-web?${params}`);
      const data = await res.json().catch(() => ({ error: `Unexpected response (HTTP ${res.status}).` }));
      if (!res.ok) throw new Error(data.error || "The web search failed.");
      last = { q, country, data: { ...data, online: last?.data?.online ?? data.online } };
      setStatus("");
      render(last.data);
    } catch (err) {
      setStatus(`${err.message} Stored results are still shown.`, true);
    } finally {
      btn.disabled = onlineBtn.disabled = webBtn.disabled = false;
    }
  }
  webBtn.addEventListener("click", () => runWeb({ fresh: Boolean(last?.data?.web?.fromCache) }));

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    run();
  });
  // First click: online unless this query was searched online within the week (then the stored answer is shown
  // and the button offers a forced search).
  onlineBtn.addEventListener("click", () => run(last?.data?.online?.fromCache ? { fresh: true } : { online: true }));
})();
