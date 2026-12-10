// Data upkeep against the live database: flavour re-checks, merging duplicates, guessed countries, junk flavours.
// Every merge is written to merge_log and keeps the merged name as an alias.
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { flavourFamily, stripAccents, extractFlavour, detectBaseType } from "./normalize.js";
import { Store } from "./store.js";
import { buildVocabulary, ingredientsQuality, QUALITY_FLAG } from "./ingredients.js";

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

/** Families added for Indian flavours (2026-12-09) that are more specific than one a flavour may already carry. */
export const INDIAN_COMPOUND_FAMILIES = ["Rajbhog", "Kesar Pista", "Kesar Badam", "Kaju Draksh / Cashew Raisin"];

/**
 * Moves flavours into a newly added, more specific family ("Kesar Pista Kulfi": "Kesar / Saffron" -> "Kesar Pista").
 * reverifyFlavours never changes a family it finds, so this is the one place that does, and only into `families`.
 * Returns { changed, examples: [{ id, name, from, to }] }.
 */
export async function refileFamilies(db, { families = INDIAN_COMPOUND_FAMILIES, dryRun = false } = {}) {
  const rows = rowsOf(await db.execute(sql`SELECT id, name, family FROM flavours ORDER BY id`));
  const changes = [];
  for (const row of rows) {
    const family = flavourFamily(row.name);
    if (family && families.includes(family) && row.family !== family) changes.push({ id: row.id, name: row.name, from: row.family, to: family });
  }
  if (!dryRun) {
    for (let i = 0; i < changes.length; i += 500) {
      const values = sql.join(changes.slice(i, i + 500).map((c) => sql`(${c.id}::int, ${c.to}::text)`), sql`, `);
      await db.execute(sql`UPDATE flavours f SET family = v.family, verified = true, updated_at = now()
                           FROM (VALUES ${values}) AS v(id, family) WHERE f.id = v.id`);
    }
  }
  return { changed: changes.length, examples: changes.slice(0, 15) };
}

// --- near-duplicates -------------------------------------------------------------------------------------

/**
 * A name with everything but its letters and digits removed: accents, case, spaces, punctuation and hyphens,
 * plus, in names of two or more words, a word-final "s" ("Haagens dazs" / "Häagen-Dazs", "Ben & Jerry" /
 * "Ben & Jerry's"). Two entities whose
 * names squash to the same key are the same name written two ways.
 */
export function squashName(name) {
  const words = stripAccents(String(name ?? "").toLowerCase())
    .replace(/['’`]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // One-word names must match exactly: "Jacob" / "Jacobs" and "Rebel" / "Rebels" were different businesses.
  if (words.length < 2) return words.join("");
  return words.map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w)).join("");
}

const TABLE = { company: sql`companies`, brand: sql`brands`, flavour: sql`flavours` };

async function one(db, query) {
  return rowsOf(await db.execute(query))[0] ?? null;
}

/** Moves every source row of one entity onto another, dropping rows the keeper already has (same source + URL). */
async function moveSources(db, type, fromId, toId) {
  await db.execute(sql`DELETE FROM sources s WHERE s.entity_type = ${type} AND s.entity_id = ${fromId}
    AND EXISTS (SELECT 1 FROM sources k WHERE k.entity_type = ${type} AND k.entity_id = ${toId}
                AND k.source_name = s.source_name AND k.url = s.url)`);
  await db.execute(sql`UPDATE sources SET entity_id = ${toId} WHERE entity_type = ${type} AND entity_id = ${fromId}`);
}

/**
 * Merges entity `loserId` into `keeperId` (company, brand or flavour): everything that pointed at the loser
 * points at the keeper, the keeper's blanks are filled from the loser, the loser's name stays as an alias (so a
 * search for it still finds the keeper), the merge is written to merge_log, and the loser row is deleted.
 * Re-running it after a partial failure finishes the job.
 */
export async function mergeEntities(db, type, loserId, keeperId, { similarity = null } = {}) {
  if (!TABLE[type]) throw new Error(`unknown entity type ${type}`);
  if (loserId === keeperId) return false;
  const loser = await one(db, sql`SELECT * FROM ${TABLE[type]} WHERE id = ${loserId}`);
  const keeper = await one(db, sql`SELECT * FROM ${TABLE[type]} WHERE id = ${keeperId}`);
  if (!loser || !keeper) return false;

  // What moves, so scripts/undo-merge.js can put it back exactly: the loser row itself and the ids that point at it.
  const ids = async (query) => rowsOf(await db.execute(query)).map((r) => r.id);
  const moved = {
    loser,
    aliases: await ids(sql`SELECT id FROM aliases WHERE entity_type = ${type} AND entity_id = ${loserId}`),
    sources: await ids(sql`SELECT id FROM sources WHERE entity_type = ${type} AND entity_id = ${loserId}`),
    products: type === "company" ? [] : await ids(type === "brand"
      ? sql`SELECT id FROM products WHERE brand_id = ${loserId}`
      : sql`SELECT id FROM products WHERE flavour_id = ${loserId}`),
    brands: type === "company" ? await ids(sql`SELECT id FROM brands WHERE company_id = ${loserId}`) : [],
    childCompanies: type === "company" ? await ids(sql`SELECT id FROM companies WHERE parent_company_id = ${loserId}`) : [],
    keeperBefore: keeper,
  };

  await db.execute(sql`UPDATE aliases SET entity_id = ${keeperId} WHERE entity_type = ${type} AND entity_id = ${loserId}`);
  await db.execute(sql`INSERT INTO aliases (entity_type, entity_id, alias, name) VALUES (${type}, ${keeperId}, ${loser.normalized_name}, ${loser.name})
    ON CONFLICT (entity_type, alias) DO NOTHING`);
  await moveSources(db, type, loserId, keeperId);

  let placeholder = null; // a brand's stand-in company, merged too once it has nothing left
  if (type === "company") {
    await db.execute(sql`UPDATE brands SET company_id = ${keeperId} WHERE company_id = ${loserId}`);
    await db.execute(sql`UPDATE companies SET parent_company_id = CASE WHEN id = ${keeperId} THEN NULL ELSE ${keeperId}::int END
      WHERE parent_company_id = ${loserId}`);
    // Only one row can hold a Wikidata id: take it off the loser before the keeper gets it.
    if (loser.wikidata_id && !keeper.wikidata_id) await db.execute(sql`UPDATE companies SET wikidata_id = NULL WHERE id = ${loserId}`);
    // A placeholder's country is a guess: it never fills in a real company (the same rule as the store).
    const guess = loser.is_inferred && !keeper.is_inferred;
    await db.execute(sql`UPDATE companies SET
        country = COALESCE(country, ${guess ? null : loser.country}),
        website = COALESCE(website, ${guess ? null : loser.website}),
        parent_company = COALESCE(parent_company, ${loser.parent_company}),
        parent_company_id = COALESCE(parent_company_id, ${loser.parent_company_id === keeperId ? null : loser.parent_company_id}::int),
        founded_year = COALESCE(founded_year, ${loser.founded_year}::int),
        description = COALESCE(description, ${loser.description}),
        wikidata_id = COALESCE(wikidata_id, ${loser.wikidata_id}),
        is_inferred = is_inferred AND ${Boolean(loser.is_inferred)},
        updated_at = now()
      WHERE id = ${keeperId}`);
  } else if (type === "brand") {
    // Products keyed by name carry their brand id ("n:<brand id>:<name>:<size>"): re-key them, and fold a
    // product the keeper already has into that one.
    const prefix = `n:${loserId}:`;
    const products = rowsOf(await db.execute(sql`SELECT l.id AS loser_id, k.id AS keeper_id FROM products l
      JOIN products k ON k.dedup_key = ${`n:${keeperId}:`} || substr(l.dedup_key, ${prefix.length + 1})
      WHERE l.brand_id = ${loserId} AND l.dedup_key LIKE ${prefix + "%"}`));
    for (const p of products) {
      // Folded into the keeper's copy: the undo can't split these back, it reports them.
      (moved.foldedProducts ??= []).push({ from: p.loser_id, into: p.keeper_id });
      await moveSources(db, "product", p.loser_id, p.keeper_id);
      await db.execute(sql`DELETE FROM products WHERE id = ${p.loser_id}`);
    }
    await db.execute(sql`UPDATE products SET brand_id = ${keeperId},
        dedup_key = CASE WHEN dedup_key LIKE ${prefix + "%"} THEN ${`n:${keeperId}:`} || substr(dedup_key, ${prefix.length + 1}) ELSE dedup_key END,
        updated_at = now()
      WHERE brand_id = ${loserId}`);
    if (loser.wikidata_id && !keeper.wikidata_id) await db.execute(sql`UPDATE brands SET wikidata_id = NULL WHERE id = ${loserId}`);
    const owners = rowsOf(await db.execute(sql`SELECT id, is_inferred FROM companies WHERE id IN (${keeper.company_id ?? -1}::int, ${loser.company_id ?? -1}::int)`));
    const inferred = (id) => owners.find((o) => o.id === id)?.is_inferred ?? true;
    // A named owner beats a stand-in, whichever side it came from.
    const companyId = keeper.company_id == null || (inferred(keeper.company_id) && loser.company_id != null && !inferred(loser.company_id))
      ? loser.company_id : keeper.company_id;
    await db.execute(sql`UPDATE brands SET
        website = COALESCE(website, ${loser.website}), country = COALESCE(country, ${loser.country}),
        wikidata_id = COALESCE(wikidata_id, ${loser.wikidata_id}), company_id = ${companyId ?? null}::int, updated_at = now()
      WHERE id = ${keeperId}`);
    if (loser.company_id && loser.company_id !== companyId && inferred(loser.company_id)) placeholder = loser.company_id;
  } else {
    await db.execute(sql`UPDATE products SET flavour_id = ${keeperId}, updated_at = now() WHERE flavour_id = ${loserId}`);
    await db.execute(sql`UPDATE flavours SET family = COALESCE(family, ${loser.family}), verified = verified OR ${Boolean(loser.verified)},
        updated_at = now() WHERE id = ${keeperId}`);
  }

  await db.execute(sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action, moved)
    VALUES (${type}, ${keeperId}, ${keeper.name}, ${loser.name}, ${similarity}, 'merged', ${JSON.stringify(moved)}::jsonb)`);
  await db.execute(sql`DELETE FROM ${TABLE[type]} WHERE id = ${loserId}`);

  // The loser brand's stand-in company has nothing left to stand in for: fold it into the brand's owner.
  if (placeholder) {
    const left = await one(db, sql`SELECT
        (SELECT count(*)::int FROM brands WHERE company_id = ${placeholder}) AS brands,
        (SELECT count(*)::int FROM companies WHERE parent_company_id = ${placeholder}) AS children,
        (SELECT company_id FROM brands WHERE id = ${keeperId}) AS owner`);
    if (!left.brands && !left.children && left.owner) await mergeEntities(db, "company", placeholder, left.owner);
  }
  return true;
}

/** Entities of one type with what's needed to pick the survivor of a merge. */
async function entitiesFor(db, type) {
  if (type === "company") {
    return rowsOf(await db.execute(sql`SELECT c.id, c.name, c.country, c.wikidata_id, c.is_inferred, '' AS base_type,
      (SELECT count(*)::int FROM brands b WHERE b.company_id = c.id) AS weight FROM companies c`));
  }
  if (type === "brand") {
    return rowsOf(await db.execute(sql`SELECT b.id, b.name, b.country, b.wikidata_id, '' AS base_type,
      COALESCE((SELECT c.is_inferred FROM companies c WHERE c.id = b.company_id), true) AS is_inferred,
      (SELECT count(*)::int FROM products p WHERE p.brand_id = b.id) AS weight FROM brands b`));
  }
  return rowsOf(await db.execute(sql`SELECT f.id, f.name, NULL AS country, NULL AS wikidata_id, NOT f.verified AS is_inferred, f.base_type,
    (SELECT count(*)::int FROM products p WHERE p.flavour_id = f.id) AS weight FROM flavours f`));
}

// The survivor: the one with a Wikidata id, then a named one (a brand with a named owner; a verified flavour), then the one with most attached, then the oldest.
const survivorOrder = (a, b) =>
  Boolean(b.wikidata_id) - Boolean(a.wikidata_id) || a.is_inferred - b.is_inferred || b.weight - a.weight || a.id - b.id;

/**
 * Pairs of one type whose names squash to the same key (see squashName). Two entities with different Wikidata
 * ids are different things whatever their names, so they are left apart.
 */
export async function squashedDuplicates(db, type) {
  const groups = new Map();
  for (const e of await entitiesFor(db, type)) {
    const key = squashName(e.name);
    if (!key) continue;
    const k = `${e.base_type}|${key}`;
    groups.set(k, [...(groups.get(k) || []), e]);
  }
  const pairs = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [keeper, ...rest] = group.sort(survivorOrder);
    for (const loser of rest) {
      if (loser.wikidata_id && keeper.wikidata_id && loser.wikidata_id !== keeper.wikidata_id) continue;
      pairs.push({ type, keeper, loser });
    }
  }
  return pairs;
}

/** Merges every squashed-name duplicate of the given types. Returns the merges made. */
export async function mergeSquashedDuplicates(db, { types = ["company", "brand", "flavour"], dryRun = false } = {}) {
  const done = [];
  for (const type of types) {
    for (const pair of await squashedDuplicates(db, type)) {
      if (dryRun || (await mergeEntities(db, type, pair.loser.id, pair.keeper.id, { similarity: 1 }))) done.push(pair);
    }
  }
  return done;
}

/**
 * The near-misses the deduplicator held back (merge_log "flagged") whose two sides both still exist, for a
 * human to decide: one row per pair with the trigram score and where each side is from.
 */
export async function nearDuplicatesForReview(db) {
  const rows = rowsOf(await db.execute(sql`
    WITH flagged AS (
      SELECT DISTINCT ON (m.entity_type, m.kept_id, lower(m.incoming_name)) m.entity_type, m.kept_id, m.incoming_name, m.similarity
      FROM merge_log m WHERE m.action = 'flagged' ORDER BY m.entity_type, m.kept_id, lower(m.incoming_name), m.similarity DESC
    )
    SELECT f.entity_type, f.similarity, f.incoming_name,
      COALESCE(c.id, b.id, fl.id) AS a_id, COALESCE(c.name, b.name, fl.name) AS a_name,
      COALESCE(c.country, b.country) AS a_country
    FROM flagged f
    LEFT JOIN companies c ON f.entity_type = 'company' AND c.id = f.kept_id
    LEFT JOIN brands b ON f.entity_type = 'brand' AND b.id = f.kept_id
    LEFT JOIN flavours fl ON f.entity_type = 'flavour' AND fl.id = f.kept_id`));
  // The incoming side was saved under its own name (or, if merged since, under an alias): find it by name.
  const byName = {};
  for (const type of ["company", "brand", "flavour"]) {
    byName[type] = new Map();
    for (const e of await entitiesFor(db, type)) byName[type].set(e.name.toLowerCase(), e);
  }
  const productCountries = new Map(
    rowsOf(await db.execute(sql`SELECT p.flavour_id AS id, array_agg(DISTINCT c) AS countries
      FROM products p, unnest(p.countries) AS c WHERE p.flavour_id IS NOT NULL GROUP BY p.flavour_id`)).map((r) => [r.id, r.countries])
  );
  // Pairs a reviewer already decided to keep apart (merge_log "kept-apart") don't come back.
  const keptApart = new Set(
    rowsOf(await db.execute(sql`SELECT entity_type, kept_id, other_id FROM merge_log WHERE action = 'kept-apart'`))
      .map((r) => [r.entity_type, ...[r.kept_id, r.other_id].sort((x, y) => x - y)].join(":"))
  );
  const countryOf = (type, e) =>
    type === "flavour" ? (productCountries.get(e.id) || []).slice(0, 5).join("; ") : e.country || "";
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r.a_id) continue;
    const b = byName[r.entity_type].get(String(r.incoming_name).toLowerCase());
    if (!b || b.id === r.a_id) continue;
    const key = [r.entity_type, ...[r.a_id, b.id].sort((x, y) => x - y)].join(":");
    if (seen.has(key) || keptApart.has(key)) continue;
    seen.add(key);
    out.push({
      type: r.entity_type, idA: r.a_id, nameA: r.a_name, idB: b.id, nameB: b.name,
      score: r.similarity == null ? "" : Number(r.similarity).toFixed(2),
      countriesA: countryOf(r.entity_type, { id: r.a_id, country: r.a_country }), countriesB: countryOf(r.entity_type, b),
    });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || Number(b.score) - Number(a.score) || a.nameA.localeCompare(b.nameA));
}

/** Rows as CSV text (RFC 4180 quoting). */
export function toCsv(rows, columns) {
  const cell = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(([, title]) => cell(title)).join(","), ...rows.map((r) => columns.map(([key]) => cell(r[key])).join(","))].join("\n") + "\n";
}

// --- guessed company countries ---------------------------------------------------------------------------

/**
 * Named (not stand-in) companies whose country no source backs up: neither a Wikidata record naming that
 * country nor a hand-checked seed list. Before 5bd3fac a stand-in's "sold in" country could land on them, so
 * these countries are guesses. `sold_in` lists where the company's products are sold (for plausibility checks).
 */
export async function companiesWithGuessedCountry(db) {
  return rowsOf(await db.execute(sql`SELECT c.id, c.name, c.country, c.website, c.wikidata_id,
      ARRAY(SELECT DISTINCT x FROM brands b JOIN products p ON p.brand_id = b.id, unnest(p.countries) AS x
            WHERE b.company_id = c.id) AS sold_in
    FROM companies c
    WHERE NOT c.is_inferred AND c.country IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM sources s WHERE s.entity_type = 'company' AND s.entity_id = c.id
        AND (s.source_name = 'seeds'
             OR (s.source_name IN ('wikidata', 'company-site') AND s.raw_json ? 'countries' AND s.raw_json->'countries' ? c.country)))
    ORDER BY c.name`));
}

/**
 * Clears each guessed country and refills it only from Wikidata or the company's own website.
 * `lookup(company)` returns { country, wikidataId?, url, sourceName } or null (the network part, injected).
 * Returns one change row per company.
 */
export async function refillGuessedCountries(db, lookup, { dryRun = false } = {}) {
  const changes = [];
  for (const c of await companiesWithGuessedCountry(db)) {
    let found = null;
    try {
      found = await lookup(c);
    } catch (err) {
      found = { error: err.message };
    }
    const country = found?.country ?? null;
    changes.push({ id: c.id, name: c.name, before: c.country, after: country, via: found?.url || found?.error || "" });
    if (dryRun) continue;
    await db.execute(sql`UPDATE companies SET country = ${country}, updated_at = now() WHERE id = ${c.id}`);
    if (!country) continue;
    if (found.wikidataId && !c.wikidata_id) {
      await db.execute(sql`UPDATE companies SET wikidata_id = ${found.wikidataId} WHERE id = ${c.id}
        AND NOT EXISTS (SELECT 1 FROM companies o WHERE o.wikidata_id = ${found.wikidataId})`);
    }
    await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name, raw_json)
      VALUES ('company', ${c.id}, ${found.url}, ${found.sourceName}, ${JSON.stringify({ countries: [country], refill: true })}::jsonb)
      ON CONFLICT (entity_type, entity_id, source_name, url) DO UPDATE SET fetched_at = now(), raw_json = EXCLUDED.raw_json`);
  }
  return changes;
}

// --- junk flavours ---------------------------------------------------------------------------------------

/** Unverified flavours no product uses: names the lexicon doesn't know and nothing sells. */
export async function junkFlavours(db) {
  return rowsOf(await db.execute(sql`SELECT f.id, f.name, f.base_type FROM flavours f
    WHERE NOT f.verified AND NOT EXISTS (SELECT 1 FROM products p WHERE p.flavour_id = f.id) ORDER BY f.id`));
}

/** Flavours no product uses (any, verified or not). */
export async function unusedFlavours(db) {
  return rowsOf(await db.execute(sql`SELECT f.id, f.name, f.base_type FROM flavours f
    WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.flavour_id = f.id) ORDER BY f.id`));
}

/**
 * Deletes the junk flavours (unverified, no products) with their aliases and source rows; with `anyUnused`, every
 * flavour no product uses. Returns how many flavours went.
 */
export async function deleteJunkFlavours(db, { anyUnused = false } = {}) {
  const junk = anyUnused
    ? sql`SELECT f.id FROM flavours f WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.flavour_id = f.id)`
    : sql`SELECT f.id FROM flavours f WHERE NOT f.verified AND NOT EXISTS (SELECT 1 FROM products p WHERE p.flavour_id = f.id)`;
  await db.execute(sql`DELETE FROM aliases WHERE entity_type = 'flavour' AND entity_id IN (${junk})`);
  await db.execute(sql`DELETE FROM sources WHERE entity_type = 'flavour' AND entity_id IN (${junk})`);
  return rowsOf(await db.execute(sql`DELETE FROM flavours WHERE id IN (${junk}) RETURNING id`)).length;
}

// --- review tiers and decisions --------------------------------------------------------------------------

/**
 * Which review pile a near-duplicate pair goes in:
 *   1  companies / brands scoring 0.9 or more whose countries agree (or one is blank): the likely duplicates
 *   2  the other companies / brands
 *   3  flavours
 */
export function reviewTier(pair) {
  if (pair.type === "flavour") return 3;
  const a = String(pair.countriesA || "").trim();
  const b = String(pair.countriesB || "").trim();
  return Number(pair.score) >= 0.9 && (!a || !b || a === b) ? 1 : 2;
}

/** RFC 4180 CSV text -> rows of objects keyed by the header line. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const src = String(text).replace(/^\uFEFF/, ""); // Excel's byte-order mark
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell), rows.push(row), (row = []), (cell = "");
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const [header = [], ...body] = rows.filter((r) => r.some((v) => v.trim() !== ""));
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? "").trim()])));
}

export const REVIEW_COLUMNS = [
  ["decision", "decision"], ["keep", "keep"], ["type", "type"], ["nameA", "name A"], ["nameB", "name B"], ["score", "score"],
  ["countriesA", "countries A"], ["countriesB", "countries B"], ["idA", "id A"], ["idB", "id B"],
];

/**
 * Applies a reviewer's decisions from review CSV rows (columns as REVIEW_COLUMNS):
 *   decision "merge"  merges the pair; "keep" says which survives (A or B; blank: the usual survivor rule)
 *   decision "keep"   keeps them apart for good (merge_log "kept-apart"), so the pair isn't offered again
 *   blank             skipped
 * A row whose ids or names no longer match the database (merged or renamed since) is reported, not applied.
 */
export async function applyReviewDecisions(db, rows, { dryRun = false } = {}) {
  const out = { merged: [], keptApart: [], skipped: 0, problems: [] };
  for (const [i, r] of rows.entries()) {
    const line = i + 2; // the header is line 1
    const decision = String(r.decision || "").toLowerCase();
    if (!decision) {
      out.skipped++;
      continue;
    }
    if (!["merge", "keep"].includes(decision)) {
      out.problems.push(`line ${line}: decision must be "merge" or "keep", not "${r.decision}"`);
      continue;
    }
    const type = r.type;
    if (!TABLE[type]) {
      out.problems.push(`line ${line}: unknown type "${type}"`);
      continue;
    }
    const idA = Number(r["id A"]);
    const idB = Number(r["id B"]);
    const found = rowsOf(await db.execute(sql`SELECT id, name FROM ${TABLE[type]} WHERE id IN (${idA}, ${idB})`));
    const a = found.find((e) => e.id === idA);
    const b = found.find((e) => e.id === idB);
    if (!a || !b || a.name !== r["name A"] || b.name !== r["name B"]) {
      out.problems.push(`line ${line}: ${r["name A"]} / ${r["name B"]} changed since the file was written (merged or renamed); skipped`);
      continue;
    }
    if (decision === "keep") {
      out.keptApart.push({ type, a, b });
      if (!dryRun) {
        await db.execute(sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action, other_id)
          VALUES (${type}, ${a.id}, ${a.name}, ${b.name}, ${Number(r.score) || null}, 'kept-apart', ${b.id})`);
      }
      continue;
    }
    const keep = String(r.keep || "").toUpperCase();
    if (keep && !["A", "B"].includes(keep)) {
      out.problems.push(`line ${line}: keep must be A, B or blank, not "${r.keep}"`);
      continue;
    }
    let keeper = keep === "A" ? a : keep === "B" ? b : null;
    if (!keeper) {
      const both = (await entitiesFor(db, type)).filter((e) => e.id === a.id || e.id === b.id).sort(survivorOrder);
      keeper = both[0].id === a.id ? a : b;
    }
    const loser = keeper === a ? b : a;
    out.merged.push({ type, keeper, loser });
    if (!dryRun) await mergeEntities(db, type, loser.id, keeper.id, { similarity: Number(r.score) || null });
  }
  return out;
}

// --- re-deriving flavours from product names ------------------------------------------------------------

/**
 * Re-reads every stored product's flavour from its name under today's rules (extractFlavour), the way a fresh
 * crawl would, without re-downloading anything. Each product is re-pointed at the flavour its name now gives
 * (found or created through the deduplicating store, keeping the old flavour's base type) and the flavour
 * cites the product's own sources. Returns counts and before/after examples; with dryRun nothing is written.
 * `only(row)` limits it to some products (row: product_name, old_name); the others are left as they are.
 */
export async function rederiveFlavours(db, { dryRun = false, examples = 20, batchSize = 500, log = () => {}, only = null } = {}) {
  const all = rowsOf(await db.execute(sql`SELECT p.id, p.product_name, p.ingredients, p.flavour_id, f.name AS old_name,
      f.normalized_name AS old_key, f.base_type, b.name AS brand,
      ARRAY(SELECT a.name FROM aliases a WHERE a.entity_type = 'brand' AND a.entity_id = b.id) AS brand_aliases
    FROM products p JOIN brands b ON b.id = p.brand_id LEFT JOIN flavours f ON f.id = p.flavour_id ORDER BY p.id`));
  const rows = only ? all.filter(only) : all;
  const counts = { products: rows.length, unchanged: 0, changed: 0, cleared: 0, added: 0 };
  const changes = [];
  for (const r of rows) {
    const next = extractFlavour(r.product_name, { brandNames: [r.brand, ...(r.brand_aliases || [])] });
    const key = next?.normalizedName ?? null;
    const kind = key === (r.old_key ?? null) ? "unchanged" : !key ? "cleared" : !r.old_key ? "added" : "changed";
    counts[kind]++;
    if (kind !== "unchanged") changes.push({ ...r, kind, next });
  }
  // Examples from every kind of change, most common first.
  const sample = [];
  for (const kind of ["changed", "cleared", "added"]) {
    const ofKind = changes.filter((c) => c.kind === kind);
    const share = Math.ceil((examples * ofKind.length) / Math.max(changes.length, 1));
    const step = Math.max(1, Math.floor(ofKind.length / Math.max(share, 1)));
    sample.push(...ofKind.filter((_, i) => i % step === 0).slice(0, share));
  }
  const result = {
    counts,
    examples: sample.slice(0, examples).map((c) => ({ product: c.product_name, before: c.old_name ?? null, after: c.next?.name ?? null, kind: c.kind })),
  };
  if (dryRun) return result;

  const store = new Store(db);
  const updates = [];
  for (const [i, c] of changes.entries()) {
    let flavourId = null;
    if (c.next) {
      const baseType = c.base_type || detectBaseType(c.product_name, c.ingredients);
      flavourId = (await store.flavour({ ...c.next, baseType }))?.id ?? null;
    }
    if (flavourId !== c.flavour_id) updates.push([c.id, flavourId]);
    if (i % 1000 === 999) log(`${i + 1} / ${changes.length} resolved`);
  }
  for (let i = 0; i < updates.length; i += batchSize) {
    const values = sql.join(updates.slice(i, i + batchSize).map(([p, f]) => sql`(${p}::int, ${f}::int)`), sql`, `);
    await db.execute(sql`UPDATE products p SET flavour_id = v.fid, updated_at = now() FROM (VALUES ${values}) AS v(pid, fid) WHERE p.id = v.pid`);
    await db.execute(sql`INSERT INTO sources (entity_type, entity_id, url, source_name)
      SELECT 'flavour', v.fid, s.url, s.source_name FROM (VALUES ${values}) AS v(pid, fid)
      JOIN sources s ON s.entity_type = 'product' AND s.entity_id = v.pid WHERE v.fid IS NOT NULL
      ON CONFLICT (entity_type, entity_id, source_name, url) DO NOTHING`);
  }
  result.updated = updates.length;
  return result;
}

/**
 * Scores every stored ingredient text for OCR garbling (0..1, see ingredientsQuality) against a vocabulary built
 * from the whole corpus, and writes products.ingredients_quality where it changed. Returns
 * { scored, changed, flagged, buckets, examples } - with dryRun nothing is written.
 */
export async function scoreIngredientsQuality(db, { dryRun = false, batchSize = 500, examples = 15 } = {}) {
  const rows = rowsOf(await db.execute(sql`SELECT id, ingredients, ingredients_quality AS q FROM products WHERE ingredients IS NOT NULL AND ingredients <> ''`));
  const vocab = buildVocabulary(rows.map((r) => r.ingredients));
  const buckets = {};
  const changes = [];
  const low = [];
  for (const r of rows) {
    const score = ingredientsQuality(r.ingredients, { vocab });
    if (score == null) continue;
    const q = Math.round(score * 1000) / 1000;
    const b = (Math.floor(q * 10) / 10).toFixed(1);
    buckets[b] = (buckets[b] || 0) + 1;
    if (q < QUALITY_FLAG) low.push({ id: r.id, q, text: r.ingredients.slice(0, 140) });
    if (r.q == null || Math.abs(Number(r.q) - q) > 0.0005) changes.push([r.id, q]);
  }
  if (!dryRun) {
    for (let i = 0; i < changes.length; i += batchSize) {
      const values = sql.join(changes.slice(i, i + batchSize).map(([id, q]) => sql`(${id}::int, ${q}::real)`), sql`, `);
      await db.execute(sql`UPDATE products p SET ingredients_quality = v.q FROM (VALUES ${values}) AS v(id, q) WHERE p.id = v.id`);
    }
  }
  low.sort(() => Math.random() - 0.5);
  return { scored: rows.length, changed: changes.length, flagged: low.length, buckets, examples: low.slice(0, examples) };
}

/**
 * USDA's category "Ice Cream & Frozen Yogurt" made every product in it a frozen yogurt (fixed in the adapter on
 * 2026-12-08). Re-derives the base type of each such product from its name alone and moves it to the flavour of
 * that base type. Products whose name says yogurt keep theirs. Returns { products, moves: [{ from, to, base, n }] }.
 */
export async function repairUsdaBaseTypes(db, { dryRun = false, batchSize = 500 } = {}) {
  const rows = rowsOf(await db.execute(sql`
    SELECT p.id, p.product_name, f.id AS flavour_id, f.name, f.normalized_name, f.family, f.verified
    FROM products p JOIN flavours f ON f.id = p.flavour_id
    WHERE f.base_type = 'frozen_yogurt'
      AND EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name = 'usda')`));
  const groups = new Map(); // "<flavour id>|<base>" -> { flavour, base, ids }
  for (const r of rows) {
    const base = detectBaseType(r.product_name, ["ice cream"]);
    if (base === "frozen_yogurt") continue;
    const k = `${r.flavour_id}|${base}`;
    const g = groups.get(k) || { flavour: r, base, ids: [] };
    g.ids.push(r.id);
    groups.set(k, g);
  }
  const moves = [];
  const store = new Store(db);
  for (const { flavour, base, ids } of groups.values()) {
    let to = null;
    if (!dryRun) {
      to = (await store.flavour({ name: flavour.name, normalizedName: flavour.normalized_name, family: flavour.family, verified: flavour.verified, baseType: base }))?.id;
      if (!to) continue;
      for (let i = 0; i < ids.length; i += batchSize) {
        const list = sql.join(ids.slice(i, i + batchSize).map((id) => sql`${id}`), sql`, `);
        await db.execute(sql`UPDATE products SET flavour_id = ${to}, updated_at = now() WHERE id IN (${list})`);
      }
    }
    moves.push({ from: flavour.flavour_id, name: flavour.name, to, base, n: ids.length });
  }
  return { products: moves.reduce((s, m) => s + m.n, 0), moves };
}

/** Prices stored without a pack size get the product's, and with it a price per kg / L. Returns how many. */
export async function fillPricePerUnit(db, { dryRun = false } = {}) {
  const where = sql`x.product_id = p.id AND x.price_per_kg_l IS NULL AND x.quantity IS NULL AND p.quantity > 0 AND p.quantity_unit IS NOT NULL`;
  if (dryRun) return rowsOf(await db.execute(sql`SELECT count(*)::int AS n FROM prices x, products p WHERE ${where}`))[0].n;
  const rows = rowsOf(await db.execute(sql`
    UPDATE prices x SET quantity = p.quantity, unit = p.quantity_unit, price_per_kg_l = round(x.price * 1000 / p.quantity::numeric, 2)
    FROM products p WHERE ${where} RETURNING x.id`));
  return rows.length;
}

const BULK_SOURCES = ["openfoodfacts", "openfoodfacts-india", "usda"];

/**
 * Storage plan step 2: the per-product citations bulk sources wrote before 2026-12-08. Deletes their brand and flavour
 * citations (a brand and a flavour stay traceable through their products' citations) and every company citation but
 * the earliest per company and source. Returns { brandFlavour, company } counts; with dryRun nothing is deleted.
 */
export async function pruneBulkCitations(db, { dryRun = false, vacuum = false } = {}) {
  const list = sql.join(BULK_SOURCES.map((s) => sql`${s}`), sql`, `);
  const brandFlavour = sql`entity_type IN ('brand', 'flavour') AND source_name IN (${list})`;
  const extraCompany = sql`id IN (SELECT id FROM (
      SELECT id, row_number() OVER (PARTITION BY entity_id, source_name ORDER BY id) AS nth
      FROM sources WHERE entity_type = 'company' AND source_name IN (${list})) x WHERE nth > 1)`;
  const [counts] = rowsOf(await db.execute(sql`SELECT
      (SELECT count(*) FROM sources WHERE ${brandFlavour})::int AS brand_flavour,
      (SELECT count(*) FROM sources WHERE ${extraCompany})::int AS company`));
  if (!dryRun) {
    await db.execute(sql`DELETE FROM sources WHERE ${brandFlavour}`);
    await db.execute(sql`DELETE FROM sources WHERE ${extraCompany}`);
    if (vacuum) await db.execute(sql`VACUUM FULL sources`);
  }
  return { brandFlavour: counts.brand_flavour, company: counts.company };
}

/** Storage plan step 3: raw Open Food Facts payloads stored before bulk sources stopped keeping them. */
export async function clearBulkRawJson(db, { dryRun = false, vacuum = false } = {}) {
  const list = sql.join(BULK_SOURCES.map((s) => sql`${s}`), sql`, `);
  const where = sql`raw_json IS NOT NULL AND source_name IN (${list})`;
  const [{ n }] = rowsOf(await db.execute(sql`SELECT count(*)::int AS n FROM sources WHERE ${where}`));
  if (!dryRun) {
    await db.execute(sql`UPDATE sources SET raw_json = NULL WHERE ${where}`);
    if (vacuum) await db.execute(sql`VACUUM FULL sources`);
  }
  return n;
}
