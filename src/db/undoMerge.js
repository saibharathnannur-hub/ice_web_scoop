// Undoing a merge (merge_log action "merged").
//
// exact        merges made by maintenance.js#mergeEntities since merge_log.moved existed: the deleted row is put
//              back with its old id, and the aliases, sources, products, brands and child companies that moved
//              are pointed back at it; the keeper's blanks filled from the loser are emptied again.
// best-effort  older merges, and fuzzy matches made while crawling (the incoming name was attached to an
//              existing row and saved as its alias; no row was deleted): a row is created for the incoming name
//              and the alias moves to it, so later crawls file that name there. Flavours also take back their
//              products: each product whose name reads as the incoming flavour (normalize.js#extractFlavour).
//              Brand and company merges can't tell which products came under the other name: they stay put, and
//              the plan says so.
// Either way merge_log gets undone_at, and a "kept-apart" row so the pair isn't merged again.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { normalizeEntityName, normalizeFlavourName, extractFlavour, flavourFamily } from "./normalize.js";

const TABLE = { company: "companies", brand: "brands", flavour: "flavours" };
const FILLED = {
  company: ["country", "website", "parent_company", "parent_company_id", "founded_year", "description", "wikidata_id"],
  brand: ["website", "country", "wikidata_id"],
  flavour: ["family"],
};

const q = async (db, s) => rowsOf(await db.execute(s));
const one = async (db, s) => (await q(db, s))[0] ?? null;

/** The plan for undoing merge_log row `mergeId`, and (apply = true) the undo itself. Returns { mode, steps, warnings }. */
export async function undoMerge(db, mergeId, { apply = false } = {}) {
  const m = await one(db, sql`SELECT * FROM merge_log WHERE id = ${mergeId}`);
  if (!m) throw new Error(`merge_log ${mergeId} not found`);
  if (m.action !== "merged") throw new Error(`merge_log ${mergeId} is "${m.action}", not a merge`);
  if (m.undone_at) throw new Error(`merge_log ${mergeId} was already undone at ${m.undone_at}`);
  const type = m.entity_type;
  const table = sql.raw(TABLE[type]);
  const keeper = await one(db, sql`SELECT * FROM ${table} WHERE id = ${m.kept_id}`);
  if (!keeper) throw new Error(`the kept ${type} ${m.kept_id} no longer exists (merged again later?)`);
  const steps = [];
  const warnings = [];
  const run = async (label, query) => {
    steps.push(label);
    if (apply) await db.execute(query);
  };
  const moved = m.moved;
  let restoredId;

  if (moved?.loser) {
    // ------------------------------------------------------------------------------------------------ exact
    const loser = moved.loser;
    restoredId = loser.id;
    if (await one(db, sql`SELECT id FROM ${table} WHERE id = ${loser.id}`)) throw new Error(`${type} ${loser.id} exists again; nothing to restore`);
    const clash = await one(db, type === "flavour"
      ? sql`SELECT id FROM flavours WHERE normalized_name = ${loser.normalized_name} AND base_type = ${loser.base_type}`
      : sql`SELECT id FROM ${table} WHERE normalized_name = ${loser.normalized_name}`);
    if (clash) throw new Error(`another ${type} (${clash.id}) now has the name key "${loser.normalized_name}"`);
    // The keeper's blanks that the merge filled from the loser go back to blank (the loser's wikidata id first,
    // since only one row may hold it).
    const before = moved.keeperBefore || {};
    const reset = FILLED[type].filter((c) => before[c] == null && keeper[c] != null && String(keeper[c]) === String(loser[c]));
    if (reset.length) await run(`empty the keeper's ${reset.join(", ")} (filled from the merged row)`,
      sql`UPDATE ${table} SET ${sql.join(reset.map((c) => sql`${sql.raw(c)} = NULL`), sql`, `)} WHERE id = ${keeper.id}`);
    await run(`re-create ${type} ${loser.id} "${loser.name}"`,
      sql`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, ${JSON.stringify(loser)}::jsonb)`);
    await run(`delete the alias "${loser.normalized_name}" on the keeper`,
      sql`DELETE FROM aliases WHERE entity_type = ${type} AND entity_id = ${keeper.id} AND alias = ${loser.normalized_name}`);
    if (moved.aliases?.length) await run(`${moved.aliases.length} aliases back`, sql`UPDATE aliases SET entity_id = ${loser.id} WHERE id IN ${moved.aliases}`);
    if (moved.sources?.length) {
      const still = await q(db, sql`SELECT id FROM sources WHERE id IN ${moved.sources}`);
      if (still.length < moved.sources.length) warnings.push(`${moved.sources.length - still.length} source rows were duplicates of the keeper's and were dropped by the merge`);
      if (still.length) await run(`${still.length} sources back`, sql`UPDATE sources SET entity_id = ${loser.id} WHERE id IN ${still.map((s) => s.id)} AND entity_type = ${type}`);
    }
    if (type === "brand" && moved.products?.length) {
      const from = `n:${keeper.id}:`;
      await run(`${moved.products.length} products back to the brand (name keys re-keyed)`,
        sql`UPDATE products SET brand_id = ${loser.id},
            dedup_key = CASE WHEN dedup_key LIKE ${from + "%"} THEN ${`n:${loser.id}:`} || substr(dedup_key, ${from.length + 1}) ELSE dedup_key END,
            updated_at = now()
          WHERE id IN ${moved.products} AND brand_id = ${keeper.id}`);
      if (moved.foldedProducts?.length) warnings.push(`${moved.foldedProducts.length} products were folded into the keeper's copy and stay there: ${moved.foldedProducts.map((f) => `${f.from}->${f.into}`).join(", ")}`);
    }
    if (type === "flavour" && moved.products?.length) await run(`${moved.products.length} products back to the flavour`,
      sql`UPDATE products SET flavour_id = ${loser.id}, updated_at = now() WHERE id IN ${moved.products} AND flavour_id = ${keeper.id}`);
    if (type === "company") {
      if (moved.brands?.length) await run(`${moved.brands.length} brands back to the company`, sql`UPDATE brands SET company_id = ${loser.id} WHERE id IN ${moved.brands} AND company_id = ${keeper.id}`);
      if (moved.childCompanies?.length) await run(`${moved.childCompanies.length} child companies back`, sql`UPDATE companies SET parent_company_id = ${loser.id} WHERE id IN ${moved.childCompanies}`);
    }
  } else {
    // ------------------------------------------------------------------------------------------------ best effort
    const name = m.incoming_name;
    const key = type === "flavour" ? normalizeFlavourName(name) : normalizeEntityName(name);
    if (!key) throw new Error(`"${name}" has no name key`);
    const existing = await one(db, type === "flavour"
      ? sql`SELECT id FROM flavours WHERE normalized_name = ${key} AND base_type = ${keeper.base_type}`
      : sql`SELECT id FROM ${table} WHERE normalized_name = ${key}`);
    if (existing && existing.id !== keeper.id) {
      restoredId = existing.id;
      steps.push(`"${name}" already has its own ${type} (${existing.id}); use it`);
    } else if (existing) {
      throw new Error(`the keeper's own name key is "${key}": the names only differ in spelling, nothing to split`);
    } else {
      steps.push(`create ${type} "${name}"`);
      if (apply) {
        const ins = type === "flavour"
          ? sql`INSERT INTO flavours (name, normalized_name, base_type, family, verified, extraction, status)
                VALUES (${name}, ${key}, ${keeper.base_type}, ${flavourFamily(name)}, ${flavourFamily(name) != null}, ${keeper.extraction}, ${keeper.status ?? "ok"}) RETURNING id`
          : type === "brand"
            ? sql`INSERT INTO brands (name, normalized_name, company_id, status) VALUES (${name}, ${key}, ${keeper.company_id}, ${keeper.status ?? "ok"}) RETURNING id`
            : sql`INSERT INTO companies (name, normalized_name, is_inferred) VALUES (${name}, ${key}, true) RETURNING id`;
        restoredId = (await one(db, ins)).id;
      }
    }
    await run(`move the alias "${key}" off the keeper (the new row's own name now matches first)`,
      sql`DELETE FROM aliases WHERE entity_type = ${type} AND entity_id = ${keeper.id} AND alias = ${key}`);
    if (type === "flavour") {
      const prods = await q(db, sql`SELECT p.id, p.product_name, b.name AS brand FROM products p JOIN brands b ON b.id = p.brand_id WHERE p.flavour_id = ${keeper.id}`);
      const mine = prods.filter((p) => extractFlavour(p.product_name, { brandNames: [p.brand] })?.normalizedName === key);
      steps.push(`${mine.length} of the keeper's ${prods.length} products read as "${name}" and move to it${mine.length ? `: ${mine.slice(0, 5).map((p) => p.product_name).join("; ")}${mine.length > 5 ? " …" : ""}` : ""}`);
      if (apply && mine.length) await db.execute(sql`UPDATE products SET flavour_id = ${restoredId}, updated_at = now() WHERE id IN ${mine.map((p) => p.id)}`);
    } else {
      warnings.push(`older ${type} merge: the products / brands filed under "${name}" can't be told apart from the keeper's and stay with "${keeper.name}"; later crawls file the name under its own ${type}`);
    }
  }

  steps.push(`mark merge_log ${m.id} undone and keep the pair apart`);
  if (apply) {
    await db.execute(sql`UPDATE merge_log SET undone_at = now() WHERE id = ${m.id}`);
    await db.execute(sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action, other_id)
      VALUES (${type}, ${keeper.id}, ${keeper.name}, ${m.incoming_name}, ${m.similarity}, 'kept-apart', ${restoredId ?? null})`);
  }
  return { mode: moved?.loser ? "exact" : "best-effort", type, kept: { id: keeper.id, name: keeper.name }, incoming: m.incoming_name, restoredId, steps, warnings };
}
