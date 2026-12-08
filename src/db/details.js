// Per-product details for the brand and flavour pages, fetched for many products in one query each:
// ranked ingredients (declared vs estimated percentages), nutrition per 100 g / ml, and observed prices.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";

const q = async (db, query) => rowsOf(await db.execute(query));
const idList = (ids) => sql.join(ids.map((id) => sql`${id}`), sql`, `);

/** Map(productId -> [{ name, percent, min, max, kind }]) for the first `maxRank` ingredients. */
export async function ingredientLists(db, productIds, { maxRank = 15 } = {}) {
  const out = new Map();
  if (!productIds.length) return out;
  const rows = await q(
    db,
    sql`SELECT pi.product_id, pi.rank, i.name, pi.percent, pi.percent_min, pi.percent_max, pi.percent_kind
        FROM product_ingredients pi JOIN ingredients i ON i.id = pi.ingredient_id
        WHERE pi.product_id IN (${idList(productIds)}) AND pi.rank <= ${maxRank}
        ORDER BY pi.product_id, pi.rank`
  );
  for (const r of rows) {
    const list = out.get(r.product_id) || [];
    list.push({ name: r.name, percent: r.percent, min: r.percent_min, max: r.percent_max, kind: r.percent_kind });
    out.set(r.product_id, list);
  }
  return out;
}

/** Map(productId -> { per, energyKcal, fat, saturatedFat, carbohydrates, sugars, fiber, proteins, salt, source }). */
export async function nutritionFor(db, productIds) {
  const out = new Map();
  if (!productIds.length) return out;
  const rows = await q(db, sql`SELECT * FROM nutrition WHERE product_id IN (${idList(productIds)})`);
  for (const r of rows) {
    out.set(r.product_id, {
      per: r.per, energyKcal: r.energy_kcal, fat: r.fat, saturatedFat: r.saturated_fat, carbohydrates: r.carbohydrates,
      sugars: r.sugars, fiber: r.fiber, proteins: r.proteins, salt: r.salt, source: r.source_name,
    });
  }
  return out;
}

/** Map(productId -> newest prices first, at most `perProduct`, one per country and source). */
export async function pricesFor(db, productIds, { perProduct = 5 } = {}) {
  const out = new Map();
  if (!productIds.length) return out;
  const rows = await q(
    db,
    sql`SELECT * FROM (
          SELECT x.*, row_number() OVER (PARTITION BY x.product_id, x.country, x.source_name ORDER BY x.date DESC NULLS LAST, x.id DESC) AS nth
          FROM prices x WHERE x.product_id IN (${idList(productIds)})
        ) t WHERE nth = 1 ORDER BY product_id, date DESC NULLS LAST`
  );
  for (const r of rows) {
    const list = out.get(r.product_id) || [];
    if (list.length >= perProduct) continue;
    list.push({
      price: Number(r.price), currency: r.currency, perKgL: r.price_per_kg_l == null ? null : Number(r.price_per_kg_l),
      per: r.unit === "g" ? "kg" : r.unit === "ml" ? "L" : null, quantity: r.quantity, unit: r.unit, date: r.date,
      country: r.country, source: r.source_name, sourceUrl: r.source_url, license: r.license,
    });
    out.set(r.product_id, list);
  }
  return out;
}
