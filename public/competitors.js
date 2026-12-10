// Competitors page: GET /api/db/competitors?country=&city=&segment= rendered as a table.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const SEGMENT_LABEL = { mass: "Mass", premium: "Premium", artisanal: "Artisanal", kulfi: "Kulfi", d2c: "D2C" };
const CURRENCY = { INR: "₹", USD: "$", EUR: "€", GBP: "£", JPY: "¥", SGD: "S$", AED: "AED ", SAR: "SAR ", THB: "฿", PHP: "₱", MYR: "RM ", IDR: "Rp ", VND: "₫", KRW: "₩", CNY: "¥" };

function money(v, cur) {
  const sym = CURRENCY[cur] ?? `${cur || ""} `;
  return `${sym}${v >= 100 ? Math.round(v) : v.toFixed(v >= 10 ? 0 : 1)}`;
}

function priceCell(p) {
  if (!p) return '<span class="db-muted">–</span>';
  const range = p.min === p.max ? money(p.min, p.currency) : `${money(p.min, p.currency)} – ${money(p.max, p.currency)}`;
  return `${range}<br><span class="db-muted">${p.n} price${p.n === 1 ? "" : "s"}</span>`;
}

function zomatoCell(z) {
  if (!z) return '<span class="db-muted">–</span>';
  return `★ ${z.rating.toFixed(1)}<br><span class="db-muted">${z.outlets} outlet${z.outlets === 1 ? "" : "s"}, ${z.reviews} reviews</span>`;
}

let lastCities = "";
async function load() {
  const params = new URLSearchParams({ country: $("cmp-country").value });
  if ($("cmp-city").value) params.set("city", $("cmp-city").value);
  if ($("cmp-segment").value) params.set("segment", $("cmp-segment").value);
  $("cmp-out").innerHTML = '<p class="db-muted">Loading…</p>';
  try {
    const res = await fetch(`/api/db/competitors?${params}`);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    // Refill the city list when the country changes (keep the chosen city).
    const cityKey = JSON.stringify(d.cities);
    if (cityKey !== lastCities && !$("cmp-city").value) {
      lastCities = cityKey;
      $("cmp-city").innerHTML = '<option value="">Every city</option>' + d.cities.map((c) => `<option value="${esc(c.city)}">${esc(c.city)} (${c.brands})</option>`).join("");
    }
    const withFlavours = d.brands.filter((b) => b.flavours > 0).length;
    $("cmp-summary").textContent = `${d.total} brand${d.total === 1 ? "" : "s"}${d.city ? ` in ${d.city}` : ""}${d.segment ? `, ${SEGMENT_LABEL[d.segment]}` : ""} · ${withFlavours} with flavours on record`;
    if (!d.brands.length) {
      $("cmp-out").innerHTML = '<p class="db-muted">No brands for this filter yet.</p>';
      return;
    }
    $("cmp-out").innerHTML = `<div class="table-wrap"><table class="db-table"><thead><tr>
      <th>Brand</th><th>Segment</th><th>Cities</th><th>Flavours</th><th>Price / 100 ml</th><th>Zomato</th></tr></thead><tbody>
      ${d.brands.map((b) => `<tr>
        <td><a href="database.html?q=${encodeURIComponent(b.name)}&type=brand">${esc(b.name)}</a> ${window.Compare ? window.Compare.button({ type: "brand", id: b.id, label: b.name }) : ""}${b.website ? `<br><a class="db-muted" href="${esc(b.website)}" target="_blank" rel="noopener">site</a>` : ""}</td>
        <td>${esc(SEGMENT_LABEL[b.segment] || "–")}</td>
        <td>${esc(b.cities.join(", ") || "–")}</td>
        <td>${b.flavours}<br><span class="db-muted">${b.products} products</span></td>
        <td>${priceCell(b.price100)}</td>
        <td>${zomatoCell(b.zomato)}</td></tr>`).join("")}
      </tbody></table></div>`;
  } catch (err) {
    $("cmp-out").innerHTML = "";
    $("cmp-off").hidden = false;
    $("cmp-off").textContent = `Couldn't load competitors: ${err.message}`;
  }
}

$("cmp-country").addEventListener("change", () => {
  $("cmp-city").value = "";
  lastCities = "";
  load();
});
$("cmp-city").addEventListener("change", load);
$("cmp-segment").addEventListener("change", load);
const initial = new URLSearchParams(location.search);
if (initial.get("country")) $("cmp-country").value = initial.get("country");
if (initial.get("segment")) $("cmp-segment").value = initial.get("segment");
load().then(() => {
  if (initial.get("city")) {
    $("cmp-city").value = initial.get("city");
    load();
  }
});
