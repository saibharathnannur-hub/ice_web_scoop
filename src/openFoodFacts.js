// Open Food Facts is a free, open database (ODbL) of packaged products, including Indian ice creams.
// It carries the printed ingredient lists that packaged brands rarely publish on their own sites.
//
// Its robots.txt closes the search API (/cgi, /api) to bots, so the scan no longer queries it live. It reads the
// products the crawler stored from Open Food Facts' published data export instead (npm run crawl --
// --source=openfoodfacts). With no database, there are no pack labels.
import { sql } from "drizzle-orm";
import { getDb, rowsOf } from "./db/client.js";
import { normalizeEntityName } from "./db/normalize.js";

const MAX_ITEMS = 30;

/** Rows -> the scan's label items: products that carry a printed ingredient list. */
export function labelItems(rows) {
  return rows
    .filter((r) => r.product_name && r.ingredients)
    .slice(0, MAX_ITEMS)
    .map((r) => ({
      name: r.product_name,
      quantity: r.size || null,
      ingredients: String(r.ingredients).replace(/\s+/g, " ").trim().slice(0, 300),
    }));
}

/** Stored Open Food Facts products for this brand (by name or a merged alias). [] when none, or no database. */
export async function fetchPackagedProducts(brandName, { db = null } = {}) {
  const key = normalizeEntityName(brandName);
  if (!key) return [];
  try {
    const conn = db || (await getDb());
    const rows = rowsOf(
      await conn.execute(sql`SELECT p.product_name, p.size, p.ingredients FROM products p
        JOIN brands b ON b.id = p.brand_id
        WHERE (b.normalized_name = ${key} OR b.id IN (SELECT entity_id FROM aliases WHERE entity_type = 'brand' AND alias = ${key}))
          AND p.ingredients IS NOT NULL
          AND EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name = 'openfoodfacts')
        ORDER BY p.updated_at DESC LIMIT ${MAX_ITEMS}`)
    );
    return labelItems(rows);
  } catch {
    return []; // an optional source must never fail the scan
  }
}

/** Formats packaged-product data as one more page for the model to read. */
export function packagedProductsAsPage(items) {
  if (!items.length) return null;
  return {
    url: "https://world.openfoodfacts.org (product labels)",
    text: `PRODUCT LABELS (Open Food Facts - ingredients printed on the pack)\n${items
      .map((i) => `- ${i.name}${i.quantity ? ` | pack: ${i.quantity}` : ""} | ingredients: ${i.ingredients}`)
      .join("\n")}`,
  };
}
