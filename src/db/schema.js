// The permanent ice cream database. Change a table here, then run `npm run db:generate` to write a new
// migration into drizzle/ and `npm run db:migrate` to apply it (to Neon when DATABASE_URL is set, else local PGlite).
import { sql } from "drizzle-orm";
import {
  pgTable, serial, integer, text, timestamp, boolean, jsonb, numeric, index, uniqueIndex, primaryKey, real,
} from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

// Trigram indexes make fuzzy search ("hagen dazs" -> Häagen-Dazs) fast; they need the pg_trgm extension,
// which the first migration creates.
const trgm = (name, col) => index(name).using("gin", sql`${col} gin_trgm_ops`);

export const companies = pgTable(
  "companies",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    country: text("country"),
    website: text("website"),
    parentCompany: text("parent_company"),
    parentCompanyId: integer("parent_company_id"),
    foundedYear: integer("founded_year"),
    description: text("description"),
    wikidataId: text("wikidata_id"),
    // True when no source named an owner, so the company is just the brand standing in for itself.
    // A later source that names the real owner moves the brand across.
    isInferred: boolean("is_inferred").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("companies_normalized_name_uq").on(t.normalizedName),
    uniqueIndex("companies_wikidata_id_uq").on(t.wikidataId),
    trgm("companies_name_trgm", t.normalizedName),
  ]
);

export const brands = pgTable(
  "brands",
  {
    id: serial("id").primaryKey(),
    companyId: integer("company_id").references(() => companies.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    website: text("website"),
    country: text("country"),
    wikidataId: text("wikidata_id"),
    // Market segment for the Competitors view: mass | premium | artisanal | kulfi | d2c (hand-classified in the
    // seed lists, or by discovery); null when unknown.
    segment: text("segment"),
    // Cities the brand is known to sell in or run parlours in (seed lists, discovery, Zomato outlets).
    cities: text("cities").array(),
    // ok | unverified (hidden from the site by default: e.g. a discovered brand without a checked site and 2+ mentions)
    status: text("status").notNull().default("ok"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("brands_normalized_name_uq").on(t.normalizedName),
    uniqueIndex("brands_wikidata_id_uq").on(t.wikidataId),
    index("brands_company_idx").on(t.companyId),
    trgm("brands_name_trgm", t.normalizedName),
  ]
);

export const flavours = pgTable(
  "flavours",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    // dairy | vegan | gelato | sorbet | kulfi | frozen_yogurt | ice_pop | unknown
    baseType: text("base_type").notNull().default("unknown"),
    // The flavour family from src/news/lexicon.js ("Chocolate" for "Belgian Dark Chocolate"), when it matched.
    family: text("family"),
    // False when the name didn't match the lexicon: kept anyway, so nothing a source lists is thrown away.
    verified: boolean("verified").notNull().default(false),
    // How the name was obtained (src/db/provenance.js): regex (from a product name) | llm | manual ...
    extraction: text("extraction"),
    // ok | unverified (only ungrounded LLM products use it: hidden from the site by default)
    status: text("status").notNull().default("ok"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("flavours_name_base_uq").on(t.normalizedName, t.baseType),
    index("flavours_family_idx").on(t.family),
    trgm("flavours_name_trgm", t.normalizedName),
  ]
);

export const products = pgTable(
  "products",
  {
    id: serial("id").primaryKey(),
    brandId: integer("brand_id").notNull().references(() => brands.id, { onDelete: "cascade" }),
    flavourId: integer("flavour_id").references(() => flavours.id, { onDelete: "set null" }),
    productName: text("product_name").notNull(),
    // "b:<barcode>" when there is one, else "n:<brand id>:<normalized name>:<size>". One row per real product.
    dedupKey: text("dedup_key").notNull(),
    format: text("format"), // tub | cone | bar | cup | stick | sandwich | pint | ...
    size: text("size"),
    sizeMl: real("size_ml"),
    price: numeric("price", { precision: 12, scale: 2 }),
    currency: text("currency"),
    ingredients: text("ingredients"),
    imageUrl: text("image_url"),
    barcode: text("barcode"),
    countries: text("countries").array(),
    // 0..1: how much `ingredients` reads like a real ingredient list (1) rather than OCR debris (0). See ingredients.js.
    ingredientsQuality: real("ingredients_quality"),
    // The source the ingredient text came from (openfoodfacts | usda | brandsites | manual ...): a cleaner or more
    // authoritative source replaces it, a garbled one doesn't.
    ingredientsSource: text("ingredients_source"),
    quantity: real("quantity"), // the pack's net quantity in `quantity_unit` (g or ml), for price per kg / L
    quantityUnit: text("quantity_unit"),
    // Data trust (src/db/provenance.js, scripts/audit-*.js):
    //   extraction: api | structured | regex | llm | manual (the weakest method that wrote the row's fields)
    //   status: ok | unverified (an LLM row whose name / price / size wasn't found in the page: hidden by default)
    //   evidence: the page snippet that grounds an LLM row
    //   quality_flags: plausibility rules the row breaks (price_out_of_range, size_invalid, ...)
    //   confidence: high | medium | low (what the open export and the ML export filter on)
    extraction: text("extraction"),
    status: text("status").notNull().default("ok"),
    evidence: text("evidence"),
    qualityFlags: text("quality_flags").array(),
    confidence: text("confidence"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("products_dedup_key_uq").on(t.dedupKey),
    index("products_status_idx").on(t.status),
    index("products_brand_idx").on(t.brandId),
    index("products_flavour_idx").on(t.flavourId),
    index("products_barcode_idx").on(t.barcode),
    trgm("products_name_trgm", t.productName),
  ]
);

// Other spellings that resolved to an entity, so "AMUL Ice Cream" still finds Amul after the merge.
export const aliases = pgTable(
  "aliases",
  {
    id: serial("id").primaryKey(),
    entityType: text("entity_type").notNull(), // company | brand | flavour
    entityId: integer("entity_id").notNull(),
    alias: text("alias").notNull(), // the alias's normalized form
    name: text("name").notNull(), // as the source wrote it
  },
  (t) => [uniqueIndex("aliases_entity_alias_uq").on(t.entityType, t.alias), index("aliases_entity_idx").on(t.entityType, t.entityId)]
);

// Where every record came from. One row per (entity, source, url); a re-fetch moves fetched_at forward.
export const sources = pgTable(
  "sources",
  {
    id: serial("id").primaryKey(),
    entityType: text("entity_type").notNull(), // company | brand | flavour | product
    entityId: integer("entity_id").notNull(),
    url: text("url").notNull(),
    sourceName: text("source_name").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
    rawJson: jsonb("raw_json"),
    // The licence the source publishes this data under (ODbL-1.0, CC0-1.0, public-domain, CC-BY-SA-4.0 ...), or
    // "proprietary" for data only read for the live site (Zomato, retailer pages). The open export keeps only open ones.
    license: text("license"),
  },
  (t) => [
    uniqueIndex("sources_entity_source_url_uq").on(t.entityType, t.entityId, t.sourceName, t.url),
    index("sources_url_idx").on(t.sourceName, t.url),
  ]
);

// One row per distinct ingredient name ("whole milk", "lait entier" stay apart: names are not translated).
export const ingredients = pgTable(
  "ingredients",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    // The Open Food Facts taxonomy id when known ("en:whole-milk"): ties translations of one ingredient together.
    taxonomyId: text("taxonomy_id"),
  },
  (t) => [uniqueIndex("ingredients_normalized_name_uq").on(t.normalizedName), index("ingredients_taxonomy_idx").on(t.taxonomyId)]
);

// A product's ingredient list in label order. One list per product: a better source replaces the whole list.
export const productIngredients = pgTable(
  "product_ingredients",
  {
    productId: integer("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
    rank: integer("rank").notNull(), // 1 = first on the label (largest share)
    ingredientId: integer("ingredient_id").notNull().references(() => ingredients.id, { onDelete: "cascade" }),
    percent: real("percent"),
    percentMin: real("percent_min"),
    percentMax: real("percent_max"),
    percentKind: text("percent_kind"), // declared (printed on the pack) | estimated (Open Food Facts' estimate)
    sourceName: text("source_name"),
    extraction: text("extraction"), // api (the source's own parse) | regex (label text split here) | llm
  },
  (t) => [primaryKey({ columns: [t.productId, t.rank] }), index("product_ingredients_ingredient_idx").on(t.ingredientId)]
);

// Nutrition per 100 g (or 100 ml for products sold by volume), one row per product, from the best source seen.
export const nutrition = pgTable("nutrition", {
  productId: integer("product_id").primaryKey().references(() => products.id, { onDelete: "cascade" }),
  per: text("per").notNull().default("100g"), // 100g | 100ml
  energyKcal: real("energy_kcal"),
  fat: real("fat"),
  saturatedFat: real("saturated_fat"),
  carbohydrates: real("carbohydrates"),
  sugars: real("sugars"),
  fiber: real("fiber"),
  proteins: real("proteins"),
  salt: real("salt"),
  sourceName: text("source_name").notNull(),
  extraction: text("extraction"),
  qualityFlags: text("quality_flags").array(), // kcal_mismatch, nutrient_out_of_range, ...
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Observed shelf prices. Many per product (dates, shops, countries); the newest per country is the one shown.
export const prices = pgTable(
  "prices",
  {
    id: serial("id").primaryKey(),
    productId: integer("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
    price: numeric("price", { precision: 12, scale: 4 }).notNull(), // shelf prices can be sub-cent ("2.205 EUR")
    currency: text("currency").notNull(),
    quantity: real("quantity"), // the pack's net quantity in `unit`
    unit: text("unit"), // g | ml
    pricePerKgL: numeric("price_per_kg_l", { precision: 12, scale: 2 }),
    date: text("date"), // YYYY-MM-DD the price was seen
    country: text("country"),
    sourceName: text("source_name").notNull(),
    sourceUrl: text("source_url"),
    externalId: text("external_id"), // the source's own id for this price, so a re-crawl updates instead of duplicating
    license: text("license"),
    extraction: text("extraction"),
    qualityFlags: text("quality_flags").array(), // price_out_of_range, size_invalid
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("prices_source_external_uq").on(t.sourceName, t.externalId), index("prices_product_idx").on(t.productId)]
);

export const crawlRuns = pgTable("crawl_runs", {
  id: serial("id").primaryKey(),
  source: text("source").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  status: text("status").notNull().default("running"), // running | ok | partial | failed
  args: jsonb("args"),
  itemsFound: integer("items_found").notNull().default(0),
  itemsNew: integer("items_new").notNull().default(0),
  itemsUpdated: integer("items_updated").notNull().default(0),
  itemsSkipped: integer("items_skipped").notNull().default(0),
  errors: integer("errors").notNull().default(0),
  errorLog: jsonb("error_log"),
});

// Where each source's crawl got to, so the next run carries on instead of starting over.
export const crawlCheckpoints = pgTable("crawl_checkpoints", {
  source: text("source").primaryKey(),
  cursor: jsonb("cursor"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Every fuzzy decision the deduplicator made, so near-duplicate merges can be reviewed (and undone by hand).
export const mergeLog = pgTable("merge_log", {
  id: serial("id").primaryKey(),
  entityType: text("entity_type").notNull(),
  keptId: integer("kept_id").notNull(),
  keptName: text("kept_name").notNull(),
  incomingName: text("incoming_name").notNull(),
  similarity: real("similarity"),
  action: text("action").notNull(), // merged | flagged (similar, held back) | kept-apart (a reviewer said different)
  otherId: integer("other_id"), // kept-apart: the second entity of the pair
  crawlRunId: integer("crawl_run_id"),
  // What the merge moved (ids per table), so scripts/undo-merge.js can put it back exactly; null for older merges.
  moved: jsonb("moved"),
  undoneAt: timestamp("undone_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Results of live lookups (Zomato ratings, news reports, brand links, scans) kept so the site reads them
// from the database until they go stale, instead of paying for the same lookup again.
export const fetchCache = pgTable(
  "fetch_cache",
  {
    source: text("source").notNull(),
    key: text("key").notNull(),
    payload: jsonb("payload").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.source, t.key] })]
);
