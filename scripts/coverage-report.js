// npm run report:coverage [-- --out=review/COVERAGE.md]
// How complete the dataset is: rows per source and country; the share of products with prices, ingredient
// percentages, nutrition and quantity; and the 50 biggest brands with what they are missing. Read-only.
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { openDb, dbMode, rowsOf } from "../src/db/client.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const out = path.resolve(String(args.out || "review/COVERAGE.md"));

const handle = await openDb({ mode: dbMode() });
const q = async (s) => rowsOf(await handle.db.execute(s));
const n = (v) => Number(v ?? 0).toLocaleString("en");
const pct = (a, b) => (Number(b) ? `${((100 * Number(a)) / Number(b)).toFixed(1)}%` : "–");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

// Per product: which facts it has. One pass, reused by every section.
const FACTS = sql`
  WITH f AS (
    SELECT p.id, p.brand_id, p.countries,
      p.barcode IS NOT NULL AS has_barcode,
      p.quantity IS NOT NULL AS has_quantity,
      coalesce(p.ingredients, '') <> '' AS has_ingredients,
      p.ingredients_quality IS NOT NULL AND p.ingredients_quality < 0.75 AS garbled,
      EXISTS (SELECT 1 FROM product_ingredients pi WHERE pi.product_id = p.id AND pi.percent IS NOT NULL) AS has_pct,
      EXISTS (SELECT 1 FROM product_ingredients pi WHERE pi.product_id = p.id AND pi.percent_kind = 'declared') AS has_declared,
      EXISTS (SELECT 1 FROM nutrition nu WHERE nu.product_id = p.id) AS has_nutrition,
      EXISTS (SELECT 1 FROM prices pr WHERE pr.product_id = p.id) OR p.price IS NOT NULL AS has_price,
      EXISTS (SELECT 1 FROM prices pr WHERE pr.product_id = p.id AND pr.license IN ('ODbL-1.0', 'CC0-1.0', 'public-domain')) AS has_open_price
    FROM products p
  )`;
const COUNTS = sql`count(*)::int AS products,
  count(*) FILTER (WHERE has_barcode)::int AS barcode, count(*) FILTER (WHERE has_quantity)::int AS quantity,
  count(*) FILTER (WHERE has_ingredients)::int AS ingredients, count(*) FILTER (WHERE garbled)::int AS garbled,
  count(*) FILTER (WHERE has_pct)::int AS pct, count(*) FILTER (WHERE has_declared)::int AS declared,
  count(*) FILTER (WHERE has_nutrition)::int AS nutrition, count(*) FILTER (WHERE has_price)::int AS price,
  count(*) FILTER (WHERE has_open_price)::int AS open_price`;
const factCells = (r) => [n(r.products), pct(r.ingredients, r.products), pct(r.pct, r.products), pct(r.declared, r.products), pct(r.nutrition, r.products),
  pct(r.price, r.products), pct(r.quantity, r.products), pct(r.barcode, r.products)];
const FACT_HEAD = ["Products", "Ingredients", "Ingr. %", "Declared %", "Nutrition", "Price", "Quantity", "Barcode"];

try {
  const [totals] = await q(sql`SELECT
    (SELECT count(*) FROM companies)::int AS companies, (SELECT count(*) FROM brands)::int AS brands,
    (SELECT count(*) FROM flavours)::int AS flavours, (SELECT count(*) FROM products)::int AS products,
    (SELECT count(*) FROM product_ingredients)::int AS product_ingredients, (SELECT count(*) FROM ingredients)::int AS ingredients,
    (SELECT count(*) FROM nutrition)::int AS nutrition, (SELECT count(*) FROM prices)::int AS prices,
    (SELECT count(*) FROM sources)::int AS sources, pg_size_pretty(pg_database_size(current_database())) AS size`);
  const [all] = await q(sql`${FACTS} SELECT ${COUNTS} FROM f`);
  const bySource = await q(sql`${FACTS}
    SELECT s.source_name AS source, s.license, ${COUNTS} FROM f JOIN (SELECT DISTINCT entity_id, source_name, license FROM sources WHERE entity_type = 'product') s ON s.entity_id = f.id
    GROUP BY 1, 2 ORDER BY 3 DESC`);
  const entitySources = await q(sql`SELECT source_name AS source, coalesce(license, '?') AS license,
      count(*) FILTER (WHERE entity_type = 'company')::int AS companies, count(*) FILTER (WHERE entity_type = 'brand')::int AS brands,
      count(*) FILTER (WHERE entity_type = 'product')::int AS products, count(*)::int AS total
    FROM sources GROUP BY 1, 2 ORDER BY total DESC`);
  const priceSources = await q(sql`SELECT source_name AS source, coalesce(license, '?') AS license, count(*)::int AS prices,
      count(DISTINCT product_id)::int AS products, count(DISTINCT country)::int AS countries, count(*) FILTER (WHERE price_per_kg_l IS NOT NULL)::int AS per_kg_l
    FROM prices GROUP BY 1, 2 ORDER BY 3 DESC`);
  const byCountry = await q(sql`${FACTS}
    SELECT c AS country, ${COUNTS} FROM f, unnest(coalesce(f.countries, ARRAY['(unknown)'])) c GROUP BY 1 ORDER BY 2 DESC LIMIT 40`);
  const brandCountries = await q(sql`SELECT coalesce(country, '(unknown)') AS country, count(*)::int AS brands FROM brands GROUP BY 1 ORDER BY 2 DESC LIMIT 25`);
  const topBrands = await q(sql`${FACTS}
    SELECT b.name AS brand, coalesce(b.country, '') AS country, ${COUNTS}, (b.website IS NOT NULL) AS has_website
    FROM f JOIN brands b ON b.id = f.brand_id GROUP BY b.id ORDER BY 3 DESC LIMIT 50`);
  // --- storage -------------------------------------------------------------------------------------------
  const LIMIT_MB = 400;
  const tables = await q(sql`SELECT relname AS name, pg_total_relation_size(relid)::bigint AS bytes, n_live_tup::bigint AS rows
    FROM pg_stat_user_tables ORDER BY 2 DESC`);
  const [db] = await q(sql`SELECT pg_database_size(current_database())::bigint AS bytes, (SELECT count(*) FROM products)::int AS products`);
  const sourcesT = tables.find((x) => x.name === "sources");
  const perSourceRow = sourcesT && Number(sourcesT.rows) ? Number(sourcesT.bytes) / Number(sourcesT.rows) : 0;
  // Brand / flavour citations bulk sources wrote per product before 2026-12-08 (no longer written).
  const [cit] = await q(sql`SELECT
      count(*) FILTER (WHERE entity_type IN ('brand', 'flavour'))::int AS dropped,
      count(DISTINCT entity_id) FILTER (WHERE entity_type = 'product')::int AS products
    FROM sources WHERE source_name IN ('openfoodfacts', 'openfoodfacts-india', 'usda')`);
  const perProduct = Number(db.bytes) / Math.max(1, db.products);
  const perNewBulk = perProduct - (cit.products ? (cit.dropped / cit.products) * perSourceRow : 0);
  // Weekly intake, measured on days without a bulk load (a run with --limit above the scheduled 5,000).
  const days = await q(sql`WITH d AS (SELECT generate_series(date_trunc('day', min(created_at)), date_trunc('day', now()) - interval '1 day', interval '1 day') AS day FROM products),
      bulk AS (SELECT DISTINCT date_trunc('day', started_at) AS day FROM crawl_runs WHERE coalesce((args->>'limit')::int, 0) > 5000)
    SELECT d.day::date AS day, (SELECT count(*) FROM products p WHERE date_trunc('day', p.created_at) = d.day)::int AS products
    FROM d WHERE d.day NOT IN (SELECT day FROM bulk) ORDER BY 1`);
  const perWeek = days.length ? (days.reduce((s, d) => s + d.products, 0) / days.length) * 7 : null;
  const mbPerWeek = perWeek == null ? null : (perWeek * perNewBulk) / 1048576;
  const usedMb = Number(db.bytes) / 1048576;
  const MIN_DAYS = 3;
  const scale = `For scale: every 1,000 new products adds about ${((1000 * perNewBulk) / 1048576).toFixed(1)} MB, so ${n(Math.floor(((LIMIT_MB - usedMb) * 1048576) / perNewBulk))} more products fit in the budget.`;
  const growth = days.length < MIN_DAYS
    ? `not measurable yet: only ${days.length} day${days.length === 1 ? "" : "s"} without a bulk load so far (it needs ${MIN_DAYS}). It is measured automatically once the scheduled daily crawl has run on its own for a few days. ${scale}`
    : `${scale} Measured: about ${n(Math.round(perWeek))} new products a week, measured on ${days.length} day${days.length === 1 ? "" : "s"} without a bulk load (${days.map((d) => `${d.day}: ${d.products}`).join(", ")}), so about **${mbPerWeek.toFixed(1)} MB a week**${mbPerWeek > 0 ? `, or **${n(Math.floor((LIMIT_MB - usedMb) / mbPerWeek))} weeks** until ${LIMIT_MB} MB` : ""}.${days.length < 7 ? " The sample is small, so treat this as a rough figure." : ""}`;
  const storageMd = `## Storage

Database: ${usedMb.toFixed(0)} MB of the ${LIMIT_MB} MB budget. Indexes are included in each table's size.

${table(["Table", "MB", "Rows", "Bytes / row"], tables.filter((x) => Number(x.bytes) > 256 * 1024).map((x) => [x.name, (Number(x.bytes) / 1048576).toFixed(1), n(x.rows), Number(x.rows) ? n(Math.round(Number(x.bytes) / Number(x.rows))) : "–"]))}

- About **${n(Math.round(perProduct))} bytes per product** today, everything included. A new Open Food Facts or USDA product
  now costs about **${n(Math.round(perNewBulk))} bytes**: since 2026-12-08 these sources no longer write a brand and a flavour
  citation per product (${cit.dropped ? `${n(cit.dropped)} such rows are still stored, about ${((cit.dropped * perSourceRow) / 1048576).toFixed(0)} MB, to be removed with \`db:cleanup --step=prune-citations\`` : "the older ones were removed with `db:cleanup --step=prune-citations`"}).
- **Weekly growth:** ${growth}
`;

  const gaps = (r) => {
    const g = [];
    const share = (k) => Number(r[k]) / Number(r.products);
    if (share("price") < 0.1) g.push("prices");
    if (share("nutrition") < 0.3) g.push("nutrition");
    if (share("pct") < 0.3) g.push("ingredient %");
    if (share("ingredients") < 0.5) g.push("ingredients");
    if (share("garbled") > 0.1) g.push("garbled text");
    if (share("quantity") < 0.5) g.push("quantity");
    if (!r.has_website) g.push("website");
    return g.join(", ") || "–";
  };

  const md = `# Dataset coverage report

Generated ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC from ${dbMode() === "neon" ? "Neon (production branch)" : "local PGlite"}. Database size: ${totals.size}.

## Totals

${table(["Companies", "Brands", "Flavours", "Products", "Ingredient rows", "Distinct ingredients", "Nutrition rows", "Prices", "Source rows"],
  [[n(totals.companies), n(totals.brands), n(totals.flavours), n(totals.products), n(totals.product_ingredients), n(totals.ingredients), n(totals.nutrition), n(totals.prices), n(totals.sources)]])}

## How complete are the products?

Share of products with each fact. "Ingr. %" = at least one ingredient with a percentage (declared or estimated); "Declared %" = a percentage printed on the pack. "Price" includes brand-site prices; ${pct(all.open_price, all.products)} have an openly licensed price. ${pct(all.garbled, all.ingredients)} of ingredient texts are flagged as probably garbled.

${table(FACT_HEAD, [factCells(all)])}

### By source (a product counts once for each source that saw it)

${table(["Source", "Licence", ...FACT_HEAD], bySource.map((r) => [r.source, r.license, ...factCells(r)]))}

### Rows per source

${table(["Source", "Licence", "Company rows", "Brand rows", "Product rows", "All rows"], entitySources.map((r) => [r.source, r.license, n(r.companies), n(r.brands), n(r.products), n(r.total)]))}

### Prices per source

${prices(priceSources)}

## By country (where products are sold; top 40)

${table(["Country", ...FACT_HEAD], byCountry.map((r) => [r.country, ...factCells(r)]))}

Brands per home country (top 25): ${brandCountries.map((r) => `${r.country} ${n(r.brands)}`).join(" · ")}

## The 50 biggest brands and their gaps

Biggest = most stored products. A gap means: prices on under 10% of products, nutrition or ingredient percentages on under 30%, ingredient text on under 50%, over 10% garbled text, quantity on under 50%, or no website.

${table(["#", "Brand", "Country", ...FACT_HEAD, "Gaps"], topBrands.map((r, i) => [i + 1, r.brand.replace(/\|/g, "/"), r.country, ...factCells(r), gaps(r)]))}

${storageMd}`;
  function prices(rows) {
    return rows.length
      ? table(["Source", "Licence", "Prices", "Products", "Countries", "With price per kg/L"], rows.map((r) => [r.source, r.license, n(r.prices), n(r.products), n(r.countries), pct(r.per_kg_l, r.prices)]))
      : "_No prices stored yet._";
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, md);
  console.log(`wrote ${out}`);
} finally {
  await handle.close();
}
