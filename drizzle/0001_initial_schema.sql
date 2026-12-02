CREATE TABLE "aliases" (
	"id" serial PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" integer NOT NULL,
	"alias" text NOT NULL,
	"name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brands" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"website" text,
	"country" text,
	"wikidata_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "companies" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"country" text,
	"website" text,
	"parent_company" text,
	"parent_company_id" integer,
	"founded_year" integer,
	"description" text,
	"wikidata_id" text,
	"is_inferred" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crawl_checkpoints" (
	"source" text PRIMARY KEY NOT NULL,
	"cursor" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crawl_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text DEFAULT 'running' NOT NULL,
	"args" jsonb,
	"items_found" integer DEFAULT 0 NOT NULL,
	"items_new" integer DEFAULT 0 NOT NULL,
	"items_updated" integer DEFAULT 0 NOT NULL,
	"items_skipped" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"error_log" jsonb
);
--> statement-breakpoint
CREATE TABLE "fetch_cache" (
	"source" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fetch_cache_source_key_pk" PRIMARY KEY("source","key")
);
--> statement-breakpoint
CREATE TABLE "flavours" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"base_type" text DEFAULT 'unknown' NOT NULL,
	"family" text,
	"verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "merge_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"kept_id" integer NOT NULL,
	"kept_name" text NOT NULL,
	"incoming_name" text NOT NULL,
	"similarity" real,
	"action" text NOT NULL,
	"crawl_run_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" serial PRIMARY KEY NOT NULL,
	"brand_id" integer NOT NULL,
	"flavour_id" integer,
	"product_name" text NOT NULL,
	"dedup_key" text NOT NULL,
	"format" text,
	"size" text,
	"size_ml" real,
	"price" numeric(12, 2),
	"currency" text,
	"ingredients" text,
	"image_url" text,
	"barcode" text,
	"countries" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" integer NOT NULL,
	"url" text NOT NULL,
	"source_name" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"raw_json" jsonb
);
--> statement-breakpoint
ALTER TABLE "brands" ADD CONSTRAINT "brands_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_flavour_id_flavours_id_fk" FOREIGN KEY ("flavour_id") REFERENCES "public"."flavours"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "aliases_entity_alias_uq" ON "aliases" USING btree ("entity_type","alias");--> statement-breakpoint
CREATE INDEX "aliases_entity_idx" ON "aliases" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "brands_normalized_name_uq" ON "brands" USING btree ("normalized_name");--> statement-breakpoint
CREATE UNIQUE INDEX "brands_wikidata_id_uq" ON "brands" USING btree ("wikidata_id");--> statement-breakpoint
CREATE INDEX "brands_company_idx" ON "brands" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "brands_name_trgm" ON "brands" USING gin ("normalized_name" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "companies_normalized_name_uq" ON "companies" USING btree ("normalized_name");--> statement-breakpoint
CREATE UNIQUE INDEX "companies_wikidata_id_uq" ON "companies" USING btree ("wikidata_id");--> statement-breakpoint
CREATE INDEX "companies_name_trgm" ON "companies" USING gin ("normalized_name" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "flavours_name_base_uq" ON "flavours" USING btree ("normalized_name","base_type");--> statement-breakpoint
CREATE INDEX "flavours_family_idx" ON "flavours" USING btree ("family");--> statement-breakpoint
CREATE INDEX "flavours_name_trgm" ON "flavours" USING gin ("normalized_name" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "products_dedup_key_uq" ON "products" USING btree ("dedup_key");--> statement-breakpoint
CREATE INDEX "products_brand_idx" ON "products" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "products_flavour_idx" ON "products" USING btree ("flavour_id");--> statement-breakpoint
CREATE INDEX "products_name_trgm" ON "products" USING gin ("product_name" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "sources_entity_source_url_uq" ON "sources" USING btree ("entity_type","entity_id","source_name","url");--> statement-breakpoint
CREATE INDEX "sources_url_idx" ON "sources" USING btree ("source_name","url");