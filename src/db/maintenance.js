// Data upkeep that only ever updates rows (never deletes), safe to run against the live database.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { flavourFamily } from "./normalize.js";

/**
 * Re-checks every stored flavour name against the flavour lexicon and its translations, so flavours saved
 * before the lexicon grew get their family and become verified. A verified flavour is never downgraded.
 * Returns how many rows changed.
 */
export async function reverifyFlavours(db, { batchSize = 500 } = {}) {
  const rows = rowsOf(await db.execute(sql`SELECT id, name, family, verified FROM flavours ORDER BY id`));
  const changes = [];
  for (const row of rows) {
    const family = flavourFamily(row.name);
    // Only rows that gain something: unverified, or verified without a family. A row whose stored family
    // differs from today's guess keeps it, so it isn't counted (or touched) on every run.
    if (family && (!row.verified || row.family == null)) changes.push([row.id, row.family ?? family]);
  }
  // Keep an existing family (a source may have set a more specific one); fill it when missing.
  for (let i = 0; i < changes.length; i += batchSize) {
    const values = sql.join(changes.slice(i, i + batchSize).map(([id, family]) => sql`(${id}::int, ${family}::text)`), sql`, `);
    await db.execute(
      sql`UPDATE flavours f SET family = COALESCE(f.family, v.family), verified = true, updated_at = now()
          FROM (VALUES ${values}) AS v(id, family) WHERE f.id = v.id`
    );
  }
  return changes.length;
}
