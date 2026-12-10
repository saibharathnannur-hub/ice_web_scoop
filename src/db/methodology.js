// GET /api/db/methodology — the live facts behind public/methodology.html ("How we compare"): the ingredient mapping
// table, the minimum n, the exchange rates in use, and how recent each source's data is.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { mappingTable, CATEGORY_LABELS } from "./ingredientCategories.js";
import { MIN_N, FIELDS } from "./compareData.js";
import { inrRates } from "../fx.js";

const iso = (d) => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));

export async function methodology(db) {
  const q = async (s) => rowsOf(await db.execute(s));
  const [sources, prices, nutrition, zomato, fx] = await Promise.all([
    q(sql`SELECT source_name, license, count(DISTINCT entity_id)::int AS products, min(fetched_at) AS oldest, max(fetched_at) AS newest
          FROM sources WHERE entity_type = 'product' GROUP BY source_name, license ORDER BY products DESC`),
    q(sql`SELECT source_name, count(*)::int AS prices, min(date) AS oldest, max(date) AS newest FROM prices GROUP BY source_name ORDER BY prices DESC`),
    q(sql`SELECT source_name, count(*)::int AS rows, max(updated_at) AS newest FROM nutrition GROUP BY source_name ORDER BY rows DESC`),
    q(sql`SELECT count(*)::int AS lookups, min(fetched_at) AS oldest, max(fetched_at) AS newest FROM fetch_cache WHERE source = 'zomato'`),
    inrRates(),
  ]);
  return {
    minN: MIN_N,
    fields: Object.keys(FIELDS),
    mapping: mappingTable(),
    categories: CATEGORY_LABELS,
    fx: { date: fx.date, source: fx.source, rates: Object.fromEntries(Object.entries(fx.perCurrency).map(([c, v]) => [c, v])) },
    dataDates: {
      products: sources.map((r) => ({ source: r.source_name, license: r.license, products: r.products, oldest: iso(r.oldest), newest: iso(r.newest) })),
      prices: prices.map((r) => ({ source: r.source_name, prices: r.prices, oldest: r.oldest, newest: r.newest })),
      nutrition: nutrition.map((r) => ({ source: r.source_name, rows: r.rows, newest: iso(r.newest) })),
      zomato: { lookups: zomato[0]?.lookups ?? 0, oldest: iso(zomato[0]?.oldest), newest: iso(zomato[0]?.newest) },
    },
  };
}
