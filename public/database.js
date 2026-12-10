// The Database page: reads /api/db/* only. Nothing here triggers a scrape.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (n) => Number(n || 0).toLocaleString();
const BASE_LABELS = { dairy: "Dairy", vegan: "Vegan", gelato: "Gelato", sorbet: "Sorbet", kulfi: "Kulfi", frozen_yogurt: "Frozen yogurt", ice_pop: "Ice pop", unknown: "Unknown" };
const CURRENCY = { INR: "₹", USD: "$", EUR: "€", GBP: "£" };

async function api(route, params = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "" && v != null));
  const res = await fetch(`/api/db/${route}?${qs}`);
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, disabled: data.enabled === false });
  return data;
}

function price(p) {
  if (p.price == null) return "";
  const n = Number(p.price);
  const sym = CURRENCY[(p.currency || "").toUpperCase()];
  return sym ? `${sym}${n}` : `${n}${p.currency ? ` ${esc(p.currency)}` : ""}`;
}

// The pack price a brand site lists, else the newest shelf price seen (Open Prices), with its price per kg / L.
function productPrice(p) {
  if (p.price != null) return price(p);
  if (p.seen_price == null) return "";
  const per = p.seen_per_kg_l != null ? `<div class="db-muted">${price({ price: p.seen_per_kg_l, currency: p.seen_currency })}/${p.quantity_unit === "g" ? "kg" : "L"}</div>` : "";
  const when = [p.seen_date ? formatDate(p.seen_date) : "", p.seen_country || ""].filter(Boolean).join(" · ");
  return `${price({ price: p.seen_price, currency: p.seen_currency })}${per}${when ? `<div class="db-muted">${esc(when)}</div>` : ""}`;
}

const NUTRIENTS = [["energyKcal", "Energy", "kcal"], ["fat", "Fat", "g"], ["saturatedFat", "of which saturates", "g"], ["carbohydrates", "Carbohydrate", "g"],
  ["sugars", "of which sugars", "g"], ["fiber", "Fibre", "g"], ["proteins", "Protein", "g"], ["salt", "Salt", "g"]];

function productDetails(p) {
  const parts = [];
  if (p.ingredient_list?.length) {
    parts.push(`<div>${p.ingredients_flagged ? `<span class="garbled" title="Read from a photo of the label by OCR; check the pack.">⚠️ may be garbled</span> ` : ""}${p.ingredient_list
      .map((i) => `<span class="ing-chip">${esc(i.name)}${i.percent == null ? "" : i.kind === "estimated"
        ? ` <span class="pct est" title="Estimated by Open Food Facts">≈${esc(Math.round(i.percent * 10) / 10)}%</span>`
        : ` <span class="pct" title="Printed on the pack">${esc(i.percent)}%</span>`}</span>`).join("")}</div>`);
  } else if (p.ingredients) {
    parts.push(`<div>${p.ingredients_flagged ? `<span class="garbled">⚠️ may be garbled</span> ` : ""}${esc(p.ingredients.slice(0, 500))}</div>`);
  }
  if (p.nutrition) {
    const rows = NUTRIENTS.filter(([k]) => p.nutrition[k] != null).map(([k, label, unit]) => `<tr><td>${label}</td><td>${esc(p.nutrition[k])} ${unit}</td></tr>`).join("");
    if (rows) parts.push(`<table class="nutrition"><caption>Per ${p.nutrition.per === "100ml" ? "100 ml" : "100 g"}</caption>${rows}</table>`);
  }
  return parts.length ? `<details class="row-details"><summary>Ingredients &amp; nutrition</summary><div class="details-grid">${parts.join("")}</div></details>` : "";
}

function showError(el, err) {
  el.innerHTML = `<p class="status error">${esc(err.message)}</p>`;
}

// --- totals --------------------------------------------------------------------------------------------
async function loadStats() {
  try {
    const s = await api("stats");
    const t = s.totals;
    const tiles = [
      [t.companies, `companies (${num(t.companies_confirmed)} confirmed)`],
      [t.brands, "brands"],
      [t.flavours, `flavours (${num(t.flavours_verified)} verified)`],
      [t.products, "products"],
      [t.countries, "countries"],
      [t.sources, "source records"],
    ];
    $("stats").innerHTML = tiles.map(([n, label]) => `<div class="stat"><strong>${num(n)}</strong><span>${esc(label)}</span></div>`).join("");
    if (s.lastCrawl) {
      const when = formatDateTime(s.lastCrawl.finished_at);
      const per = s.sources.map((r) => `${r.source} ${formatDate(r.finished_at)}`).join(" · ");
      $("last-crawl").textContent = `Last crawl: ${s.lastCrawl.source}, ${when} (${num(s.lastCrawl.items_new)} new rows). By source: ${per}`;
    } else {
      $("last-crawl").textContent = "No crawl has run yet. Run `npm run crawl` to fill the database.";
    }
    $("f-base").innerHTML += s.baseTypes.map((b) => `<option value="${esc(b.base_type)}">${esc(BASE_LABELS[b.base_type] || b.base_type)} (${num(b.n)})</option>`).join("");
    return true;
  } catch (err) {
    $("db-off").hidden = false;
    $("db-off").textContent = err.disabled
      ? "The database isn't connected on this deployment yet (DATABASE_URL isn't set). The brand scanner still works with live lookups."
      : `Couldn't load the database: ${err.message}`;
    document.querySelectorAll("form").forEach((f) => f.querySelectorAll("input, select, button").forEach((x) => (x.disabled = true)));
    return false;
  }
}

// --- search --------------------------------------------------------------------------------------------
const TYPE_LABELS = { company: "Companies", brand: "Brands", flavour: "Flavours", product: "Products" };

const cmpBtn = (item) => (window.Compare ? window.Compare.button(item) : "");

function itemLine(type, it) {
  return itemText(type, it) + " " + cmpBtn(type === "flavour" ? { type, name: it.name, label: it.name } : { type, id: it.id, label: type === "product" ? `${it.brand} ${it.name}` : it.name });
}

function itemText(type, it) {
  if (type === "company") {
    return `<button class="link-btn" data-company="${it.id}">${esc(it.name)}</button>
      ${it.country ? `<span class="db-muted">· ${esc(it.country)}</span>` : ""}
      <span class="db-muted">· ${num(it.brands)} brands · ${num(it.products)} products</span>${it.inferred ? `<span class="badge">owner unknown</span>` : ""}`;
  }
  if (type === "brand") {
    const name = it.company_id ? `<button class="link-btn" data-company="${it.company_id}">${esc(it.name)}</button>` : esc(it.name);
    return `${name} ${it.company && it.company !== it.name ? `<span class="db-muted">· by ${esc(it.company)}</span>` : ""}
      ${it.country ? `<span class="db-muted">· ${esc(it.country)}</span>` : ""} <span class="db-muted">· ${num(it.products)} products</span>`;
  }
  if (type === "flavour") {
    return `<strong>${esc(it.name)}</strong> <span class="badge">${esc(BASE_LABELS[it.base_type] || it.base_type)}</span>
      ${it.verified ? `<span class="badge ok">${esc(it.family)}</span>` : `<span class="badge">unverified</span>`}
      <span class="db-muted">· ${num(it.products)} products</span>`;
  }
  return `<strong>${esc(it.name)}</strong> <span class="db-muted">· ${esc(it.brand)}${it.flavour ? ` · ${esc(it.flavour)}` : ""}${it.size ? ` · ${esc(it.size)}` : ""}${it.price != null ? ` · ${price(it)}` : ""}${it.barcode ? ` · ${esc(it.barcode)}` : ""}</span>`;
}

function pager(page, pageSize, total, onGo) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const wrap = document.createElement("div");
  wrap.className = "pager";
  wrap.innerHTML = `<button type="button" ${page <= 1 ? "disabled" : ""}>← Prev</button><span>Page ${page} of ${pages} · ${num(total)} results</span><button type="button" ${page >= pages ? "disabled" : ""}>Next →</button>`;
  const [prev, next] = wrap.querySelectorAll("button");
  prev.onclick = () => onGo(page - 1);
  next.onclick = () => onGo(page + 1);
  return wrap;
}

async function runSearch(page = 1) {
  const q = $("db-q").value.trim();
  const type = $("db-type").value;
  const out = $("search-results");
  if (q.length < 2) {
    out.innerHTML = `<p class="db-muted">Type at least 2 characters.</p>`;
    return;
  }
  out.innerHTML = `<p class="db-muted">Searching…</p>`;
  try {
    const data = await api("search", { q, type, page, pageSize: type === "all" ? 6 : 20 });
    out.innerHTML = "";
    const groups = type === "all" ? Object.values(data.results) : [data];
    let any = false;
    for (const g of groups) {
      if (!g.total) continue;
      any = true;
      const div = document.createElement("div");
      div.className = "db-group";
      div.innerHTML = `<h3>${TYPE_LABELS[g.type]} <span class="db-muted">(${num(g.total)})</span></h3>
        <ul class="db-list">${g.items.map((it) => `<li>${itemLine(g.type, it)}</li>`).join("")}</ul>`;
      if (type === "all" && g.total > g.items.length) {
        const more = document.createElement("button");
        more.className = "link-btn";
        more.textContent = `See all ${num(g.total)} ${TYPE_LABELS[g.type].toLowerCase()} →`;
        more.onclick = () => {
          $("db-type").value = g.type;
          runSearch(1);
        };
        div.appendChild(more);
      }
      if (type !== "all") div.appendChild(pager(g.page, g.pageSize, g.total, runSearch));
      out.appendChild(div);
    }
    if (!any) out.innerHTML = `<p class="db-muted">Nothing stored matches “${esc(q)}”. The brand scanner can look it up live.</p>`;
  } catch (err) {
    showError(out, err);
  }
}

// --- one company ---------------------------------------------------------------------------------------
async function showCompany(id) {
  const el = $("company");
  el.hidden = false;
  el.innerHTML = `<p class="db-muted">Loading…</p>`;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  try {
    const d = await api("company", { id });
    const c = d.company;
    history.replaceState(null, "", `#company=${c.id}`);
    // Every entry is HTML: plain values are escaped here, links are built from escaped parts.
    const meta = [
      c.country ? esc(c.country) : null,
      c.founded_year ? `founded ${esc(c.founded_year)}` : null,
      c.parent_name ? `part of <button class="link-btn" data-company="${c.parent_company_id}">${esc(c.parent_name)}</button>` : null,
      c.website ? `<a href="${esc(c.website)}" target="_blank" rel="noopener">${esc(c.website)}</a>` : null,
      c.wikidata_id ? `<a href="https://www.wikidata.org/wiki/${esc(c.wikidata_id)}" target="_blank" rel="noopener">Wikidata ${esc(c.wikidata_id)}</a>` : null,
    ].filter(Boolean);
    el.innerHTML = `
      <h2>🏢 ${esc(c.name)}${c.is_inferred ? ` <span class="badge">owner not yet known</span>` : ""} ${cmpBtn({ type: "company", id: c.id, label: c.name })}</h2>
      <p class="company-meta">${meta.join(" · ")}</p>
      ${c.description ? `<p>${esc(c.description)}</p>` : ""}
      ${d.subsidiaries.length ? `<p class="found-label">Companies it owns</p><div class="chips">${d.subsidiaries.map((s) => `<button class="link-btn tag" data-company="${s.id}">${esc(s.name)}</button>`).join(" ")}</div>` : ""}
      <p class="found-label">Brands (${d.brands.length})</p>
      <div class="chips">${d.brands.map((b) => `<span class="tag">${esc(b.name)} · ${num(b.products)} ${cmpBtn({ type: "brand", id: b.id, label: b.name })}</span>`).join("") || `<span class="db-muted">none stored</span>`}</div>
      <p class="found-label">Flavours (${d.flavours.length})</p>
      <div class="chips">${d.flavours.map((f) => `<span class="tag" title="${esc(BASE_LABELS[f.base_type] || f.base_type)}">${esc(f.name)}${f.verified ? "" : "*"}</span>`).join("") || `<span class="db-muted">none stored</span>`}</div>
      ${d.flavours.some((f) => !f.verified) ? `<p class="db-muted">* not in the flavour list yet (kept, unverified)</p>` : ""}
      <p class="found-label">Products (${d.products.length})</p>
      ${d.products.length ? `<div class="table-wrap"><table class="db-table"><thead><tr><th></th><th>Product</th><th>Brand</th><th>Flavour</th><th>Size</th><th>Price</th><th>Source</th></tr></thead><tbody>
        ${d.products.map((p) => `<tr>
          <td>${p.image_url ? `<img src="${esc(p.image_url)}" alt="" loading="lazy" />` : ""}</td>
          <td>${esc(p.product_name)} ${cmpBtn({ type: "product", id: p.id, label: `${p.brand} ${p.product_name}` })}${p.barcode ? `<div class="db-muted">${esc(p.barcode)}</div>` : ""}${productDetails(p)}</td>
          <td>${esc(p.brand)}</td>
          <td>${p.flavour ? `${esc(p.flavour)} <span class="badge">${esc(BASE_LABELS[p.base_type] || p.base_type)}</span>` : ""}</td>
          <td>${esc(p.size || (p.quantity ? `${p.quantity} ${p.quantity_unit || ""}` : ""))}</td>
          <td>${productPrice(p)}</td>
          <td>${p.source_url ? `<a href="${esc(p.source_url)}" target="_blank" rel="noopener">↗</a>` : ""}</td>
        </tr>`).join("")}</tbody></table></div>` : `<p class="db-muted">No products stored yet.</p>`}
      <p class="found-label">Sources</p>
      <ul class="db-list">${d.sources.map((s) => `<li><span class="badge">${esc(s.source_name)}</span> <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.url)}</a> <span class="db-muted">· ${formatDate(s.fetched_at)}</span></li>`).join("") || `<li class="db-muted">From its brands' records</li>`}</ul>`;
  } catch (err) {
    showError(el, err);
  }
}

// --- flavours ------------------------------------------------------------------------------------------
async function loadFlavours(page = 1) {
  const out = $("flavour-results");
  out.innerHTML = `<p class="db-muted">Loading…</p>`;
  try {
    const d = await api("flavours", {
      q: $("f-q").value.trim(), country: $("f-country").value.trim(), brand: $("f-brand").value.trim(),
      base_type: $("f-base").value, verified: $("f-verified").value, page, pageSize: 25,
    });
    if (!d.total) {
      out.innerHTML = `<p class="db-muted">No flavours match those filters.</p>`;
      return;
    }
    out.innerHTML = `<div class="table-wrap"><table class="db-table"><thead><tr><th>Flavour</th><th>Base</th><th>Family</th><th>Products</th><th>Brands</th></tr></thead><tbody>
      ${d.items.map((f) => `<tr>
        <td><strong>${esc(f.name)}</strong>${f.verified ? "" : ` <span class="badge">unverified</span>`} ${cmpBtn({ type: "flavour", name: f.name, label: f.name })}</td>
        <td>${esc(BASE_LABELS[f.base_type] || f.base_type)}</td>
        <td>${esc(f.family || "")}</td>
        <td>${num(f.products)}</td>
        <td>${(f.brands || []).map(esc).join(", ")}</td>
      </tr>`).join("")}</tbody></table></div>`;
    out.appendChild(pager(d.page, d.pageSize, d.total, loadFlavours));
  } catch (err) {
    showError(out, err);
  }
}

// --- wiring --------------------------------------------------------------------------------------------
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-company]");
  if (btn) showCompany(btn.dataset.company);
});
$("db-search").addEventListener("submit", (e) => {
  e.preventDefault();
  runSearch(1);
});
$("flavour-filters").addEventListener("submit", (e) => {
  e.preventDefault();
  loadFlavours(1);
});

loadStats().then((ok) => {
  if (!ok) return;
  loadFlavours(1);
  const m = /company=(\d+)/.exec(location.hash);
  if (m) showCompany(m[1]);
  // Links from other pages (Competitors): database.html?q=Amul&type=brand runs that search.
  const params = new URLSearchParams(location.search);
  if (params.get("q")) {
    $("db-q").value = params.get("q");
    if ([...$("db-type").options].some((o) => o.value === params.get("type"))) $("db-type").value = params.get("type");
    runSearch(1);
  }
});
