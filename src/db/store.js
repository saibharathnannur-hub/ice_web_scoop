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
import {
  normalizeEntityName, normalizeFlavourName, tidyName, fuzzyVerdict, MIN_FUZZY_KEY, parseQuantity, pricePerKgL, barcodeVariants,
} from "./normalize.js";
import { ingredientsQuality, INGREDIENT_SOURCE_PRIORITY } from "./ingredients.js";
import { extractionFor, ingredientExtraction } from "./provenance.js";

// The weaker / stronger of two extraction methods, in SQL (llm < regex < manual = structured < api; null loses).
const RANK = (col) => sql`(CASE ${col} WHEN 'llm' THEN 0 WHEN 'regex' THEN 1 WHEN 'manual' THEN 2 WHEN 'structured' THEN 2 WHEN 'api' THEN 3 END)`;
const weakerOf = (a, b) => sql`(CASE WHEN ${a} IS NULL THEN ${b} WHEN ${b} IS NULL THEN ${a} WHEN ${RANK(b)} < ${RANK(a)} THEN ${b} ELSE ${a} END)`;
const strongerOf = (a, b) => sql`(CASE WHEN ${a} IS NULL THEN ${b} WHEN ${b} IS NULL THEN ${a} WHEN ${RANK(b)} > ${RANK(a)} THEN ${b} ELSE ${a} END)`;
import { isProprietaryUrl, licenseFor, licenseOf } from "./licenses.js";

/** Nutrition fields, per 100 g / ml, in the order of the nutrition table's columns. */
export const NUTRIENTS = ["energyKcal", "fat", "saturatedFat", "carbohydrates", "sugars", "fiber", "proteins", "salt"];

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
    // Segment: the first source to classify the brand wins. Cities: every source's list, merged.
    const segment = b.segment ?? null;
    const cities = Array.isArray(b.cities) && b.cities.length ? b.cities.map((c) => String(c).trim()).filter(Boolean) : null;
    const citiesArray = cities ? sql`ARRAY[${sql.join(cities.map((c) => sql`${c}::text`), sql`, `)}]` : sql`NULL::text[]`;

    if (found) {
      const id = found.row.id;
      await this.db.execute(
        sql`UPDATE brands SET
              website = COALESCE(website, ${b.website ?? null}),
              country = COALESCE(country, ${b.country ?? null}),
              wikidata_id = COALESCE(wikidata_id, ${b.wikidataId ?? null}),
              segment = COALESCE(segment, ${segment}),
              cities = CASE WHEN ${citiesArray} IS NULL THEN cities
                            ELSE ARRAY(SELECT DISTINCT c FROM unnest(COALESCE(cities, '{}'::text[]) || ${citiesArray}) AS c ORDER BY c) END,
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
        sql`INSERT INTO brands (company_id, name, normalized_name, website, country, wikidata_id, segment, cities)
            VALUES (${companyId}, ${name}, ${key}, ${b.website ?? null}, ${b.country ?? null}, ${b.wikidataId ?? null}, ${segment}, ${citiesArray})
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
            extraction = ${strongerOf(sql`flavours.extraction`, sql`${f.extraction ?? null}::text`)},
            updated_at = now() WHERE id = ${id}`
      );
      if (found.how === "fuzzy") await this.addAlias("flavour", id, key, f.name);
      return { id, created: false };
    }
    const row = first(
      await this.db.execute(
        sql`INSERT INTO flavours (name, normalized_name, base_type, family, verified, extraction)
            VALUES (${f.name}, ${key}, ${baseType}, ${f.family ?? null}, ${Boolean(f.verified)}, ${f.extraction ?? null})
            ON CONFLICT (normalized_name, base_type) DO UPDATE SET updated_at = now(),
              extraction = ${strongerOf(sql`flavours.extraction`, sql`EXCLUDED.extraction`)}
            RETURNING id, (xmax = 0) AS inserted`
      )
    );
    if (row.inserted) this.stats.new++;
    return { id: row.id, created: Boolean(row.inserted) };
  }

  /**
   * Inserts or refreshes one product. Newer non-empty values win over stored ones, except the ingredient text:
   * that goes to whichever source scores higher on quality + trust (ingredients.js), so a clean USDA or brand
   * label replaces garbled OCR, and garbled OCR never replaces a clean label.
   * `matchBarcodeVariants`: also find a product stored under the same barcode with other leading zeros.
   * `secondary`: when the product exists, keep its brand, name and flavour and only fill blank fields.
   * Returns { id, created, ingredientsWon } (ingredientsWon: this record's ingredient text is now the stored one).
   */
  async product(p) {
    const normalizedName = normalizeFlavourName(p.productName);
    let dedupKey = p.barcode ? `b:${p.barcode}` : `n:${p.brandId}:${normalizedName}:${(p.size || "").toLowerCase().replace(/\s+/g, "")}`;
    if (p.barcode && p.matchBarcodeVariants) {
      const keys = barcodeVariants(p.barcode).map((v) => sql`${"b:" + v}`);
      const existing = keys.length
        ? first(await this.db.execute(sql`SELECT dedup_key FROM products WHERE dedup_key IN (${sql.join(keys, sql`, `)}) LIMIT 1`))
        : null;
      if (existing) dedupKey = existing.dedup_key;
    }
    const countries = p.countries?.length ? p.countries : null;
    const text = clip(p.ingredients, 4000);
    const quality = text ? (p.ingredientsQuality ?? ingredientsQuality(text)) : null;
    const source = text ? p.ingredientsSource ?? p.sourceName ?? null : null;
    const qty = p.quantity ? { quantity: p.quantity, unit: p.quantityUnit } : parseQuantity(p.size);
    // Effective score = quality + how much the source is trusted. Unknown stored quality counts as 0.8.
    const trust = (col) =>
      sql`(CASE ${col} ${sql.join(Object.entries(INGREDIENT_SOURCE_PRIORITY).map(([k, v]) => sql`WHEN ${k} THEN ${v}::real`), sql` `)} ELSE 0 END)`;
    // A secondary source (USDA matched by barcode) only fills blanks: the primary source's brand, name and flavour stay.
    const secondary = Boolean(p.secondary);
    const fill = (col) => {
      const c = sql.raw(col);
      return secondary ? sql`COALESCE(products.${c}, EXCLUDED.${c})` : sql`COALESCE(EXCLUDED.${c}, products.${c})`;
    };
    const incomingWins = sql`(products.ingredients IS NULL OR (EXCLUDED.ingredients IS NOT NULL AND
        COALESCE(EXCLUDED.ingredients_quality, 0.8) + ${trust(sql`EXCLUDED.ingredients_source`)}
          >= COALESCE(products.ingredients_quality, 0.8) + ${trust(sql`products.ingredients_source`)}))`;
    const row = first(
      await this.db.execute(
        sql`INSERT INTO products (brand_id, flavour_id, product_name, dedup_key, format, size, size_ml, price, currency,
                                  ingredients, image_url, barcode, countries, ingredients_quality, ingredients_source, quantity, quantity_unit,
                                  extraction, status, evidence)
            VALUES (${p.brandId}, ${p.flavourId ?? null}, ${clip(p.productName, 300)}, ${dedupKey}, ${p.format ?? null},
                    ${clip(p.size, 80)}, ${p.sizeMl ?? null}, ${p.price ?? null}, ${p.currency ?? null},
                    ${text}, ${p.imageUrl ?? null}, ${p.barcode ?? null},
                    ${countries ? sql`ARRAY[${sql.join(countries.map((c) => sql`${c}`), sql`, `)}]::text[]` : sql`NULL`},
                    ${quality}::real, ${source}, ${qty?.quantity ?? null}::real, ${qty?.unit ?? null},
                    ${p.extraction ?? extractionFor(p.sourceName)}, ${p.status ?? "ok"}, ${clip(p.evidence, 600)})
            ON CONFLICT (dedup_key) DO UPDATE SET
              brand_id = ${secondary ? sql`products.brand_id` : sql`EXCLUDED.brand_id`},
              flavour_id = ${secondary ? sql`COALESCE(products.flavour_id, EXCLUDED.flavour_id)` : sql`COALESCE(EXCLUDED.flavour_id, products.flavour_id)`},
              product_name = ${secondary ? sql`products.product_name` : sql`EXCLUDED.product_name`},
              format = ${fill("format")},
              size = ${fill("size")},
              size_ml = ${fill("size_ml")},
              price = COALESCE(EXCLUDED.price, products.price),
              currency = COALESCE(EXCLUDED.currency, products.currency),
              ingredients = CASE WHEN ${incomingWins} THEN COALESCE(EXCLUDED.ingredients, products.ingredients) ELSE products.ingredients END,
              ingredients_quality = CASE WHEN ${incomingWins} AND EXCLUDED.ingredients IS NOT NULL THEN EXCLUDED.ingredients_quality ELSE products.ingredients_quality END,
              ingredients_source = CASE WHEN ${incomingWins} AND EXCLUDED.ingredients IS NOT NULL THEN EXCLUDED.ingredients_source ELSE products.ingredients_source END,
              image_url = ${fill("image_url")},
              countries = ${fill("countries")},
              quantity = ${fill("quantity")},
              extraction = ${weakerOf(sql`products.extraction`, sql`EXCLUDED.extraction`)},
              status = EXCLUDED.status,
              evidence = COALESCE(EXCLUDED.evidence, products.evidence),
              quantity_unit = CASE WHEN ${secondary ? sql`products.quantity IS NULL AND ` : sql``}EXCLUDED.quantity IS NOT NULL THEN EXCLUDED.quantity_unit ELSE products.quantity_unit END,
              updated_at = now()
            RETURNING id, (xmax = 0) AS inserted, (ingredients IS NOT NULL AND ingredients = ${text}) AS ingredients_won`
      )
    );
    if (row.inserted) this.stats.new++;
    else this.stats.updated++;
    return { id: row.id, created: Boolean(row.inserted), ingredientsWon: Boolean(row.ingredients_won) };
  }

  /**
   * A product's ranked ingredient list. Replaces the stored list when there is none, when it came from the same
   * source, or when this source's text just won (product() above) and it carries at least as many percentages.
   * One statement: upsert the ingredient names, upsert the ranks, drop ranks past the new list's end.
   */
  async productIngredients(productId, list, { sourceName, ingredientsWon = true, extraction = null } = {}) {
    if (!productId || !list?.length) return false;
    const [current] = await this.exec(
      sql`SELECT min(source_name) AS source_name, count(percent)::int AS with_percent FROM product_ingredients WHERE product_id = ${productId}`
    );
    const incomingPercents = list.filter((i) => i.percent != null).length;
    const replace =
      current.source_name == null ||
      current.source_name === sourceName ||
      (ingredientsWon && incomingPercents >= current.with_percent);
    if (!replace) return false;

    const unique = new Map();
    for (const i of list) if (!unique.has(i.key)) unique.set(i.key, i);
    const names = sql.join(
      [...unique.values()].map((i) => sql`(${clip(i.name, 200)}, ${i.key}, ${i.taxonomyId ?? null})`),
      sql`, `
    );
    const ranks = sql.join(
      list.map(
        (i) =>
          sql`(${i.rank}::int, ${i.key}::text, ${i.percent ?? null}::real, ${i.percentMin ?? null}::real, ${i.percentMax ?? null}::real, ${i.percentKind ?? null}::text)`
      ),
      sql`, `
    );
    await this.db.execute(
      sql`WITH ing AS (
            INSERT INTO ingredients (name, normalized_name, taxonomy_id) VALUES ${names}
            ON CONFLICT (normalized_name) DO UPDATE SET taxonomy_id = COALESCE(ingredients.taxonomy_id, EXCLUDED.taxonomy_id)
            RETURNING id, normalized_name
          ), up AS (
            INSERT INTO product_ingredients (product_id, rank, ingredient_id, percent, percent_min, percent_max, percent_kind, source_name, extraction)
            SELECT ${productId}::int, v.rank, ing.id, v.percent, v.pmin, v.pmax, v.kind, ${sourceName}, ${extraction ?? ingredientExtraction(sourceName)}::text
            FROM (VALUES ${ranks}) AS v(rank, key, percent, pmin, pmax, kind) JOIN ing ON ing.normalized_name = v.key
            ON CONFLICT (product_id, rank) DO UPDATE SET ingredient_id = EXCLUDED.ingredient_id, percent = EXCLUDED.percent,
              percent_min = EXCLUDED.percent_min, percent_max = EXCLUDED.percent_max, percent_kind = EXCLUDED.percent_kind,
              source_name = EXCLUDED.source_name, extraction = EXCLUDED.extraction
            RETURNING 1
          )
          DELETE FROM product_ingredients WHERE product_id = ${productId} AND rank > ${list.length}`
    );
    return true;
  }

  /** Nutrition per 100 g / ml. A source never overwrites a more trusted one (USDA over Open Food Facts). */
  async nutrition(productId, n, { sourceName }) {
    if (!productId || !n) return;
    const values = NUTRIENTS.map((k) => (Number.isFinite(Number(n[k])) && n[k] !== null && n[k] !== "" ? Number(n[k]) : null));
    if (values.every((v) => v == null)) return;
    const rank = (col) => sql`(CASE ${col} WHEN 'usda' THEN 2 WHEN 'brandsites' THEN 2 WHEN 'openfoodfacts' THEN 1 ELSE 0 END)`;
    await this.db.execute(
      sql`INSERT INTO nutrition (product_id, per, energy_kcal, fat, saturated_fat, carbohydrates, sugars, fiber, proteins, salt, source_name, extraction)
          VALUES (${productId}, ${n.per === "100ml" ? "100ml" : "100g"}, ${sql.join(values.map((v) => sql`${v}::real`), sql`, `)}, ${sourceName}, ${extractionFor(sourceName)})
          ON CONFLICT (product_id) DO UPDATE SET per = EXCLUDED.per, energy_kcal = EXCLUDED.energy_kcal, fat = EXCLUDED.fat,
            saturated_fat = EXCLUDED.saturated_fat, carbohydrates = EXCLUDED.carbohydrates, sugars = EXCLUDED.sugars,
            fiber = EXCLUDED.fiber, proteins = EXCLUDED.proteins, salt = EXCLUDED.salt, source_name = EXCLUDED.source_name,
            extraction = EXCLUDED.extraction, quality_flags = NULL, updated_at = now()
          WHERE ${rank(sql`EXCLUDED.source_name`)} >= ${rank(sql`nutrition.source_name`)}`
    );
  }

  /** One observed price; the same (source, external id) updates instead of duplicating. */
  async price(productId, pr) {
    if (!productId || !(Number(pr.price) > 0) || !pr.currency) return null;
    const perKgL = pr.pricePerKgL ?? pricePerKgL(pr.price, pr.quantity);
    const row = first(
      await this.db.execute(
        // A price without its own pack size (common in Open Prices) takes the product's, so price per kg / L still works.
        sql`INSERT INTO prices (product_id, price, currency, quantity, unit, price_per_kg_l, date, country, source_name, source_url, external_id, license, extraction)
            SELECT ${productId}, ${pr.price}, ${String(pr.currency).toUpperCase()},
                   coalesce(${pr.quantity ?? null}::real, p.quantity), coalesce(${pr.unit ?? null}, p.quantity_unit),
                   coalesce(${perKgL}::numeric, round(${pr.price}::numeric * 1000 / nullif(p.quantity, 0)::numeric, 2)),
                   ${pr.date ?? null}, ${pr.country ?? null}, ${pr.sourceName}, ${pr.sourceUrl ?? null},
                   ${pr.externalId ?? null}, ${isProprietaryUrl(pr.sourceUrl) ? "proprietary" : pr.license ?? licenseFor(pr.sourceName)}, ${extractionFor(pr.sourceName)}
            FROM products p WHERE p.id = ${productId}
            ON CONFLICT (source_name, external_id) DO UPDATE SET product_id = EXCLUDED.product_id, price = EXCLUDED.price,
              currency = EXCLUDED.currency, quantity = EXCLUDED.quantity, unit = EXCLUDED.unit, price_per_kg_l = EXCLUDED.price_per_kg_l,
              date = EXCLUDED.date, country = EXCLUDED.country, source_url = EXCLUDED.source_url
            RETURNING id, (xmax = 0) AS inserted`
      )
    );
    if (row?.inserted) this.stats.new++;
    return row;
  }

  /** Records where an entity's data came from; a repeat fetch of the same URL just moves fetched_at forward. */
  async source(entityType, entityId, { url, sourceName, raw = null }) {
    await this.sources([[entityType, entityId, raw]], { url, sourceName });
  }

  /** Whether this source already cites this entity (under any URL). Remembered for the run once true. */
  async alreadyCited(entityType, entityId, sourceName) {
    this.cited ??= new Set();
    const k = `${sourceName}:${entityType}:${entityId}`;
    if (this.cited.has(k)) return true;
    const found = (await this.exec(
      sql`SELECT 1 FROM sources WHERE entity_type = ${entityType} AND entity_id = ${entityId} AND source_name = ${sourceName} LIMIT 1`
    )).length > 0;
    if (found) this.cited.add(k);
    return found;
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
    const license = licenseOf(sourceName, url);
    const values = sql.join(
      [...seen.values()].map(
        ([type, id, raw]) => sql`(${type}, ${id}, ${url}, ${sourceName}, ${raw == null ? null : JSON.stringify(raw)}::jsonb, ${license})`
      ),
      sql`, `
    );
    await this.db.execute(
      sql`INSERT INTO sources (entity_type, entity_id, url, source_name, raw_json, license) VALUES ${values}
          ON CONFLICT (entity_type, entity_id, source_name, url)
          DO UPDATE SET fetched_at = now(), raw_json = COALESCE(EXCLUDED.raw_json, sources.raw_json), license = EXCLUDED.license`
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
