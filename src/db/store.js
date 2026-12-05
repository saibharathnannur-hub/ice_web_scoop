// Writes crawled records into the database, deduplicating as it goes.
//
// How an incoming company / brand / flavour finds its existing row, strongest evidence first:
//   1. same Wikidata id
//   2. same normalized name (normalize.js: "AMUL Ice Cream" and "Amul Pvt. Ltd." are both "amul")
//   3. a known alias (a spelling that was merged before)
//   4. fuzzy: pg_trgm finds the closest few names, then normalize.js#fuzzyVerdict scores them by edit distance
//        "merge" and no conflicting country / Wikidata id  -> merged, alias saved, logged in merge_log
//        "flag"                                            -> kept apart, logged as "flagged" for review
// Only after all four miss is a new row inserted. Every record also gets a `sources` row (url + fetch time).
import { sql } from "drizzle-orm";
import { rowsOf } from "./client.js";
import { normalizeEntityName, normalizeFlavourName, tidyName, fuzzyVerdict, MIN_FUZZY_KEY } from "./normalize.js";

const TABLES = {
  company: { table: sql.raw("companies") },
  brand: { table: sql.raw("brands") },
  flavour: { table: sql.raw("flavours") },
};

const first = (result) => rowsOf(result)[0] ?? null;
const clip = (s, n = 2000) => (s == null ? null : String(s).slice(0, n));

export class Store {
  constructor(db, { runId = null } = {}) {
    this.db = db;
    this.runId = runId;
    this.stats = { new: 0, updated: 0 };
    // Within one run the same company / brand / flavour arrives again and again (every Open Food Facts product
    // repeats its brand). Applying an identical input twice changes nothing (the updates only fill blanks),
    // so the second time we reuse the answer instead of paying the round trips to a remote database again.
    this.memo = new Map();
  }

  async memoized(type, input, resolve) {
    const memoKey = `${type}|${JSON.stringify(input)}`;
    if (this.memo.has(memoKey)) return this.memo.get(memoKey);
    const result = await resolve();
    if (this.memo.size > 50000) this.memo.clear();
    if (result) this.memo.set(memoKey, { id: result.id, created: false });
    return result;
  }

  async exec(query) {
    return rowsOf(await this.db.execute(query));
  }

  // ---------------------------------------------------------------------------------------------------
  // Matching
  // ---------------------------------------------------------------------------------------------------

  /** Finds the row an incoming name belongs to, or null. `extra` narrows the search (flavours: base type). */
  async match(type, { key, rawName, wikidataId, country, baseType }) {
    const { table } = TABLES[type];
    const sameBase = type === "flavour" ? sql` AND base_type = ${baseType}` : sql``;

    if (wikidataId && type !== "flavour") {
      const row = first(await this.db.execute(sql`SELECT id, name FROM ${table} WHERE wikidata_id = ${wikidataId}`));
      if (row) return { row, how: "wikidata" };
    }
    let row = first(await this.db.execute(sql`SELECT id, name FROM ${table} WHERE normalized_name = ${key}${sameBase}`));
    if (row) return { row, how: "exact" };

    row = first(
      await this.db.execute(
        sql`SELECT t.id, t.name FROM aliases a JOIN ${table} t ON t.id = a.entity_id
            WHERE a.entity_type = ${type} AND a.alias = ${key}${type === "flavour" ? sql` AND t.base_type = ${baseType}` : sql``}`
      )
    );
    if (row) return { row, how: "alias" };

    if (key.length < MIN_FUZZY_KEY) return null;
    // Trigrams only shortlist (they score one-letter typos in short names too low to decide on);
    // the edit-distance verdict decides.
    const extraCols = type === "flavour" ? sql`NULL AS country, NULL AS wikidata_id` : sql`country, wikidata_id`;
    const candidates = await this.exec(
      sql`SELECT id, name, normalized_name, ${extraCols} FROM ${table}
          WHERE normalized_name % ${key}${sameBase} AND length(normalized_name) >= ${MIN_FUZZY_KEY}
          ORDER BY similarity(normalized_name, ${key}) DESC LIMIT 5`
    );
    const best = candidates
      .map((c) => ({ c, ...fuzzyVerdict(key, c.normalized_name, { flagContained: type !== "flavour" }) }))
      .filter((x) => x.verdict)
      .sort((a, b) => b.similarity - a.similarity)[0];
    if (!best) return null;

    const { c, similarity } = best;
    const conflict =
      (wikidataId && c.wikidata_id && c.wikidata_id !== wikidataId) || (country && c.country && country !== c.country);
    if (best.verdict === "merge" && !conflict) {
      await this.logMerge(type, c, rawName, similarity, "merged");
      return { row: c, how: "fuzzy" };
    }
    await this.logMerge(type, c, rawName, similarity, "flagged");
    return null;
  }

  async logMerge(type, kept, incomingName, similarity, action) {
    await this.db.execute(
      sql`INSERT INTO merge_log (entity_type, kept_id, kept_name, incoming_name, similarity, action, crawl_run_id)
          VALUES (${type}, ${kept.id}, ${kept.name}, ${incomingName}, ${similarity}, ${action}, ${this.runId})`
    );
  }

  async addAlias(type, id, key, rawName) {
    await this.db.execute(
      sql`INSERT INTO aliases (entity_type, entity_id, alias, name) VALUES (${type}, ${id}, ${key}, ${rawName})
          ON CONFLICT (entity_type, alias) DO NOTHING`
    );
  }

  // ---------------------------------------------------------------------------------------------------
  // Entities
  // ---------------------------------------------------------------------------------------------------

  /**
   * Finds or creates a company. Fields already set are kept; blanks are filled from the incoming record.
   * A company that was only inferred from a brand name is upgraded when a real source describes it.
   * Returns { id, created } or null when the name is empty / generic.
   */
  async company(c) {
    return this.memoized("company", c, () => this.resolveCompany(c));
  }

  async resolveCompany(c) {
    const name = tidyName(c.name);
    const key = normalizeEntityName(name);
    if (!key) return null;
    const inferred = Boolean(c.inferred);
    const found = await this.match("company", { key, rawName: name, wikidataId: c.wikidataId, country: c.country });

    if (found) {
      const id = found.row.id;
      // A placeholder's country is only where one product was sold (Open Food Facts listed "Unilever" as the
      // brand of a Czech-only product, which made Unilever Czech): it never fills in a real company.
      const guess = inferred ? sql`AND is_inferred` : sql``;
      await this.db.execute(
        sql`UPDATE companies SET
              country = CASE WHEN country IS NULL ${guess} THEN ${c.country ?? null} ELSE country END,
              website = CASE WHEN website IS NULL ${guess} THEN ${c.website ?? null} ELSE website END,
              parent_company = COALESCE(parent_company, ${c.parentCompany ?? null}),
              parent_company_id = COALESCE(parent_company_id, ${c.parentCompanyId ?? null}::int),
              founded_year = COALESCE(founded_year, ${c.foundedYear ?? null}),
              description = COALESCE(description, ${clip(c.description, 1000)}),
              wikidata_id = COALESCE(wikidata_id, ${c.wikidataId ?? null}),
              is_inferred = is_inferred AND ${inferred},
              updated_at = now()
            WHERE id = ${id}`
      );
      if (found.how !== "exact") await this.addAlias("company", id, key, name);
      this.stats.updated++;
      return { id, created: false };
    }

    const row = first(
      await this.db.execute(
        sql`INSERT INTO companies (name, normalized_name, country, website, parent_company, parent_company_id, founded_year, description, wikidata_id, is_inferred)
            VALUES (${name}, ${key}, ${c.country ?? null}, ${c.website ?? null}, ${c.parentCompany ?? null}, ${c.parentCompanyId ?? null}::int,
                    ${c.foundedYear ?? null}, ${clip(c.description, 1000)}, ${c.wikidataId ?? null}, ${inferred})
            ON CONFLICT (normalized_name) DO UPDATE SET updated_at = now()
            RETURNING id, (xmax = 0) AS inserted`
      )
    );
    if (row.inserted) this.stats.new++;
    return { id: row.id, created: Boolean(row.inserted) };
  }

  /**
   * Finds or creates a brand. When `companyId` is given it becomes the brand's owner if the brand has none,
   * or if its current owner was only inferred (a real owner always beats a guess).
   */
  async brand(b) {
    return this.memoized("brand", b, () => this.resolveBrand(b));
  }

  async resolveBrand(b) {
    const name = tidyName(b.name);
    const key = normalizeEntityName(name);
    if (!key) return null;
    const found = await this.match("brand", { key, rawName: name, wikidataId: b.wikidataId, country: b.country });
    const companyId = b.companyId ?? null;

    if (found) {
      const id = found.row.id;
      await this.db.execute(
        sql`UPDATE brands SET
              website = COALESCE(website, ${b.website ?? null}),
              country = COALESCE(country, ${b.country ?? null}),
              wikidata_id = COALESCE(wikidata_id, ${b.wikidataId ?? null}),
              company_id = CASE
                WHEN ${companyId}::int IS NULL THEN company_id
                WHEN company_id IS NULL THEN ${companyId}::int
                WHEN company_id <> ${companyId}::int
                     AND (SELECT is_inferred FROM companies WHERE id = brands.company_id)
                     AND NOT (SELECT is_inferred FROM companies WHERE id = ${companyId}::int) THEN ${companyId}::int
                ELSE company_id END,
              updated_at = now()
            WHERE id = ${id}`
      );
      if (found.how !== "exact") await this.addAlias("brand", id, key, name);
      this.stats.updated++;
      return { id, created: false };
    }

    const row = first(
      await this.db.execute(
        sql`INSERT INTO brands (company_id, name, normalized_name, website, country, wikidata_id)
            VALUES (${companyId}, ${name}, ${key}, ${b.website ?? null}, ${b.country ?? null}, ${b.wikidataId ?? null})
            ON CONFLICT (normalized_name) DO UPDATE SET updated_at = now()
            RETURNING id, (xmax = 0) AS inserted`
      )
    );
    if (row.inserted) this.stats.new++;
    return { id: row.id, created: Boolean(row.inserted) };
  }

  /** Finds or creates a flavour (unique per name + base type). Unverified names are kept, never dropped. */
  async flavour(f) {
    return this.memoized("flavour", f, () => this.resolveFlavour(f));
  }

  async resolveFlavour(f) {
    const key = f.normalizedName || normalizeFlavourName(f.name);
    if (!key || key.length < 3) return null;
    const baseType = f.baseType || "unknown";
    const found = await this.match("flavour", { key, rawName: f.name, baseType });
    if (found) {
      const id = found.row.id;
      await this.db.execute(
        sql`UPDATE flavours SET family = COALESCE(family, ${f.family ?? null}), verified = verified OR ${Boolean(f.verified)},
            updated_at = now() WHERE id = ${id}`
      );
      if (found.how === "fuzzy") await this.addAlias("flavour", id, key, f.name);
      return { id, created: false };
    }
    const row = first(
      await this.db.execute(
        sql`INSERT INTO flavours (name, normalized_name, base_type, family, verified)
            VALUES (${f.name}, ${key}, ${baseType}, ${f.family ?? null}, ${Boolean(f.verified)})
            ON CONFLICT (normalized_name, base_type) DO UPDATE SET updated_at = now()
            RETURNING id, (xmax = 0) AS inserted`
      )
    );
    if (row.inserted) this.stats.new++;
    return { id: row.id, created: Boolean(row.inserted) };
  }

  /** Inserts or refreshes one product. Newer non-empty values win over stored ones. */
  async product(p) {
    const normalizedName = normalizeFlavourName(p.productName);
    const dedupKey = p.barcode ? `b:${p.barcode}` : `n:${p.brandId}:${normalizedName}:${(p.size || "").toLowerCase().replace(/\s+/g, "")}`;
    const countries = p.countries?.length ? p.countries : null;
    const row = first(
      await this.db.execute(
        sql`INSERT INTO products (brand_id, flavour_id, product_name, dedup_key, format, size, size_ml, price, currency,
                                  ingredients, image_url, barcode, countries)
            VALUES (${p.brandId}, ${p.flavourId ?? null}, ${clip(p.productName, 300)}, ${dedupKey}, ${p.format ?? null},
                    ${clip(p.size, 80)}, ${p.sizeMl ?? null}, ${p.price ?? null}, ${p.currency ?? null},
                    ${clip(p.ingredients, 4000)}, ${p.imageUrl ?? null}, ${p.barcode ?? null},
                    ${countries ? sql`ARRAY[${sql.join(countries.map((c) => sql`${c}`), sql`, `)}]::text[]` : sql`NULL`})
            ON CONFLICT (dedup_key) DO UPDATE SET
              brand_id = EXCLUDED.brand_id,
              flavour_id = COALESCE(EXCLUDED.flavour_id, products.flavour_id),
              product_name = EXCLUDED.product_name,
              format = COALESCE(EXCLUDED.format, products.format),
              size = COALESCE(EXCLUDED.size, products.size),
              size_ml = COALESCE(EXCLUDED.size_ml, products.size_ml),
              price = COALESCE(EXCLUDED.price, products.price),
              currency = COALESCE(EXCLUDED.currency, products.currency),
              ingredients = COALESCE(EXCLUDED.ingredients, products.ingredients),
              image_url = COALESCE(EXCLUDED.image_url, products.image_url),
              countries = COALESCE(EXCLUDED.countries, products.countries),
              updated_at = now()
            RETURNING id, (xmax = 0) AS inserted`
      )
    );
    if (row.inserted) this.stats.new++;
    else this.stats.updated++;
    return { id: row.id, created: Boolean(row.inserted) };
  }

  /** Records where an entity's data came from; a repeat fetch of the same URL just moves fetched_at forward. */
  async source(entityType, entityId, { url, sourceName, raw = null }) {
    await this.sources([[entityType, entityId, raw]], { url, sourceName });
  }

  /** Several source rows for one fetched URL, in one statement. `rows` are [entityType, entityId, raw]. */
  async sources(rows, { url, sourceName }) {
    if (!url) return;
    const seen = new Map();
    for (const [type, id, raw] of rows) {
      if (!id) continue;
      const k = `${type}:${id}`;
      if (!seen.has(k) || (raw != null && seen.get(k)[2] == null)) seen.set(k, [type, id, raw]);
    }
    if (!seen.size) return;
    const values = sql.join(
      [...seen.values()].map(
        ([type, id, raw]) => sql`(${type}, ${id}, ${url}, ${sourceName}, ${raw == null ? null : JSON.stringify(raw)}::jsonb)`
      ),
      sql`, `
    );
    await this.db.execute(
      sql`INSERT INTO sources (entity_type, entity_id, url, source_name, raw_json) VALUES ${values}
          ON CONFLICT (entity_type, entity_id, source_name, url)
          DO UPDATE SET fetched_at = now(), raw_json = COALESCE(EXCLUDED.raw_json, sources.raw_json)`
    );
  }

  /** The subset of `urls` this source fetched within the last `days` days (those are skipped). */
  async freshUrls(sourceName, urls, days) {
    if (!urls.length || !(days > 0)) return new Set();
    const list = sql.join(urls.map((u) => sql`${u}`), sql`, `);
    const rows = await this.exec(
      sql`SELECT DISTINCT url FROM sources WHERE source_name = ${sourceName} AND url IN (${list})
          AND fetched_at > now() - make_interval(days => ${Math.ceil(days)})`
    );
    return new Set(rows.map((r) => r.url));
  }

  /** Companies that were only inferred from a brand name and lost that brand to its real owner. */
  async pruneOrphanInferredCompanies() {
    const rows = await this.exec(
      sql`DELETE FROM companies c WHERE c.is_inferred
          AND NOT EXISTS (SELECT 1 FROM brands b WHERE b.company_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM companies k WHERE k.parent_company_id = c.id)
          RETURNING id`
    );
    return rows.length;
  }
}

// -------------------------------------------------------------------------------------------------------
// Crawl bookkeeping
// -------------------------------------------------------------------------------------------------------

export async function startRun(db, source, args) {
  // A run still "running" when the next one starts was killed (Ctrl+C, a job timeout): say so in the log.
  await db.execute(sql`UPDATE crawl_runs SET status = 'aborted' WHERE source = ${source} AND status = 'running'`);
  return first(
    await db.execute(sql`INSERT INTO crawl_runs (source, args) VALUES (${source}, ${JSON.stringify(args)}::jsonb) RETURNING id`)
  ).id;
}

export async function finishRun(db, id, { status, found, created, updated, skipped, errors }) {
  await db.execute(
    sql`UPDATE crawl_runs SET finished_at = now(), status = ${status}, items_found = ${found}, items_new = ${created},
        items_updated = ${updated}, items_skipped = ${skipped}, errors = ${errors.length},
        error_log = ${JSON.stringify(errors.slice(0, 200))}::jsonb WHERE id = ${id}`
  );
}

export async function getCheckpoint(db, source) {
  return first(await db.execute(sql`SELECT cursor FROM crawl_checkpoints WHERE source = ${source}`))?.cursor ?? null;
}

export async function saveCheckpoint(db, source, cursor) {
  await db.execute(
    sql`INSERT INTO crawl_checkpoints (source, cursor, updated_at) VALUES (${source}, ${JSON.stringify(cursor)}::jsonb, now())
        ON CONFLICT (source) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`
  );
}

// -------------------------------------------------------------------------------------------------------
// Cache for live lookups (Zomato, news, brand links, scans)
// -------------------------------------------------------------------------------------------------------

export async function cacheGet(db, source, key, maxAgeMs) {
  const row = first(
    await db.execute(sql`SELECT payload, fetched_at FROM fetch_cache WHERE source = ${source} AND key = ${key}`)
  );
  if (!row) return null;
  const age = Date.now() - new Date(row.fetched_at).getTime();
  return age <= maxAgeMs ? { payload: row.payload, fetchedAt: new Date(row.fetched_at).toISOString() } : null;
}

export async function cachePut(db, source, key, payload) {
  await db.execute(
    sql`INSERT INTO fetch_cache (source, key, payload, fetched_at) VALUES (${source}, ${key}, ${JSON.stringify(payload)}::jsonb, now())
        ON CONFLICT (source, key) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now()`
  );
}
