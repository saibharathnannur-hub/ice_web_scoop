// "How we compare": fills the live parts of methodology.html from /api/db/methodology (sources and their dates, the
// exchange rates in use, the ingredient mapping table, the minimum n) and from compare-core.js (the ranking formula
// and default weights the panel uses), so this page can't drift from the code.
(function () {
  const C = window.CompareCore;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const day = (d) => (d ? String(d).slice(0, 10) : "—");
  const $ = (id) => document.getElementById(id);

  const SOURCE_INFO = {
    openfoodfacts: ["Open Food Facts", "https://world.openfoodfacts.org", "Crowd-sourced product labels: ingredients (declared and estimated %), nutrition, countries. Read from its data export and product pages."],
    usda: ["USDA FoodData Central (Branded Foods)", "https://fdc.nal.usda.gov", "US branded products: nutrition per 100 g / ml and the ingredient statement."],
    openprices: ["Open Prices", "https://prices.openfoodfacts.org", "Crowd-sourced shelf prices with the shop, country and date."],
    brandsites: ["Brand websites (structured data)", null, "Products, flavours and listed prices read from schema.org markup and shop feeds on the brands' own sites."],
    "live-scan": ["Brand websites (scanner)", null, "Flavours and prices read from brand pages by the scanner; language-model rows must be grounded on the page."],
    wikidata: ["Wikidata", "https://www.wikidata.org", "Companies, brands and their countries."],
    wikipedia: ["Wikipedia", "https://en.wikipedia.org", "Companies and brands."],
    manual: ["Entered by hand", null, "Facts entered and checked by a person."],
  };
  const info = (name) => SOURCE_INFO[name] || [name, null, ""];
  const table = (head, rows) => `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;

  function sources(d) {
    const prod = d.dataDates.products.map((r) => {
      const [label, url, what] = info(r.source);
      return `<tr><td>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label)}<br><small class="db-muted">${esc(what)}</small></td>
        <td>${esc(r.license || "—")}</td><td>${Number(r.products).toLocaleString("en-IN")}</td><td>${day(r.oldest)} → ${day(r.newest)}</td></tr>`;
    });
    const prices = d.dataDates.prices.map((r) => `<tr><td>${esc(info(r.source).at(0))}</td><td>${Number(r.prices).toLocaleString("en-IN")}</td><td>${day(r.oldest)} → ${day(r.newest)}</td></tr>`);
    const nut = d.dataDates.nutrition.map((r) => `<tr><td>${esc(info(r.source).at(0))}</td><td>${Number(r.rows).toLocaleString("en-IN")}</td><td>${day(r.newest)}</td></tr>`);
    const z = d.dataDates.zomato;
    return `<h3>Products, by source</h3>${table(["Source", "Licence", "Products", "Fetched (oldest → newest)"], prod)}
      <h3>Prices</h3>${table(["Source", "Prices", "Observed (oldest → newest)"], prices)}
      <h3>Nutrition</h3>${table(["Source", "Rows", "Last updated"], nut)}
      <h3>Zomato (proprietary, outlet-level)</h3><p>${Number(z.lookups).toLocaleString("en-IN")} outlet lookups, read ${day(z.oldest)} → ${day(z.newest)}.</p>`;
  }

  function fx(d) {
    const rows = Object.entries(d.fx.rates).filter(([c]) => c !== "INR").sort(([a], [b]) => a.localeCompare(b))
      .map(([c, r]) => `<tr><td>${esc(c)}</td><td>₹${Number(r.rate).toLocaleString("en-IN", { maximumFractionDigits: 4 })}</td><td>${esc(r.source)}</td><td>${day(r.date)}</td></tr>`);
    return `<p>Rupees per unit of each currency. Rates come from <a href="https://api.frankfurter.dev/v1/latest?base=INR" target="_blank" rel="noopener">Frankfurter</a>
      (European Central Bank reference rates) and are refreshed daily; currencies it doesn't cover use a fixed table, dated.</p>
      ${table(["Currency", "Rate", "Source", "Date"], rows)}`;
  }

  function mapping(d) {
    const rows = d.mapping.map((m) => `<tr><td>${m.order}</td><td><b>${esc(m.label)}</b></td><td>${esc(m.covers || "")}</td><td><code>${esc(m.pattern)}</code></td></tr>`);
    return `<p>An ingredient's name (and its Open Food Facts taxonomy id, when there is one) is tested against these rules in
      order; the first that matches decides its group. Anything no rule matches is <b>${esc(d.categories.unmapped || "unmapped")}</b>.</p>
      ${table(["#", "Group", "Covers", "Pattern"], rows)}`;
  }

  function ranking() {
    const w = C.DEFAULT_WEIGHTS;
    const total = Object.values(w).reduce((a, b) => a + b, 0);
    const pillars = C.PILLARS.map((p) => {
      const fields = C.PILLAR_FIELDS[p].map((f) => {
        const def = C.FIELD[f.replace("{u}", "g")] || {};
        const label = (def.label || f).replace(/ per 100 g.*$/i, "").replace(/\s*\((?:g|kcal) \/ 100 (?:g|ml)\)$/, "").replace(/\s*\(₹\)$/, "");
        const unit = f.includes("{u}") ? " per 100 g or 100 ml" : "";
        return `${esc(label)}${unit} (${def.better === "lower" ? "less is better" : "more is better"})`;
      });
      return `<li><b>${esc(C.PILLAR_LABEL[p])}</b> (default weight ${w[p]}) = 100 × mean of the normalised ${fields.join(", ")}</li>`;
    }).join("");
    return `<p class="formula">score = Σ weight<sub>p</sub> × pillar<sub>p</sub> ÷ Σ weight<sub>p</sub> &nbsp; (default: ${C.PILLARS.map((p) => `${w[p]} × ${esc(C.PILLAR_LABEL[p])}`).join(" + ")}) ÷ ${total}</p>
      <ul>${pillars}</ul>
      <p class="formula">norm(x) = (x − min) ÷ (max − min) over the items being ranked; 1 − norm(x) when less is better; 0.5 when all are equal</p>
      <p>Zomato fields apply to brands and companies only; a flavour's range is the number of brands making it. Price and
        nutrition use per 100 g or per 100 ml, whichever more of the compared items have. Equal scores share a rank.</p>`;
  }

  $("meth-ranking").innerHTML = ranking();
  fetch("/api/db/methodology")
    .then((r) => (r.ok ? r.json() : r.json().then((e) => Promise.reject(new Error(e.error || r.statusText)))))
    .then((d) => {
      $("meth-minn").textContent = d.minN;
      $("meth-sources").innerHTML = sources(d);
      $("meth-fx").innerHTML = fx(d);
      $("meth-mapping").innerHTML = mapping(d);
    })
    .catch((e) => {
      const el = $("meth-error");
      el.hidden = false;
      el.textContent = `Couldn't load the live tables: ${e.message}`;
    });
})();
