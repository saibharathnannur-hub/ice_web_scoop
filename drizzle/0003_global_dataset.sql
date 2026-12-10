CREATE TABLE "ingredients" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"taxonomy_id" text
);
--> statement-breakpoint
CREATE TABLE "nutrition" (
	"product_id" integer PRIMARY KEY NOT NULL,
	"per" text DEFAULT '100g' NOT NULL,
	"energy_kcal" real,
	"fat" real,
	"saturated_fat" real,
	"carbohydrates" real,
	"sugars" real,
	"fiber" real,
	"proteins" real,
	"salt" real,
	"source_name" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices" (
	"id" serial PRIMARY KEY NOT NULL,
	"product_id" integer NOT NULL,
	"price" numeric(12, 2) NOT NULL,
	"currency" text NOT NULL,
	"quantity" real,
	"unit" text,
	"price_per_kg_l" numeric(12, 2),
	"date" text,
	"country" text,
	"source_name" text NOT NULL,
	"source_url" text,
	"external_id" text,
	"license" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_ingredients" (
	"product_id" integer NOT NULL,
	"rank" integer NOT NULL,
	"ingredient_id" integer NOT NULL,
	"percent" real,
	"percent_min" real,
	"percent_max" real,
	"percent_kind" text,
	"source_name" text,
	CONSTRAINT "product_ingredients_product_id_rank_pk" PRIMARY KEY("product_id","rank")
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "ingredients_quality" real;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "ingredients_source" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "quantity" real;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "quantity_unit" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "license" text;--> statement-breakpoint
ALTER TABLE "nutrition" ADD CONSTRAINT "nutrition_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices" ADD CONSTRAINT "prices_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_ingredients" ADD CONSTRAINT "product_ingredients_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_ingredients" ADD CONSTRAINT "product_ingredients_ingredient_id_ingredients_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ingredients_normalized_name_uq" ON "ingredients" USING btree ("normalized_name");--> statement-breakpoint
CREATE INDEX "ingredients_taxonomy_idx" ON "ingredients" USING btree ("taxonomy_id");--> statement-breakpoint
CREATE UNIQUE INDEX "prices_source_external_uq" ON "prices" USING btree ("source_name","external_id");--> statement-breakpoint
CREATE INDEX "prices_product_idx" ON "prices" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "product_ingredients_ingredient_idx" ON "product_ingredients" USING btree ("ingredient_id");--> statement-breakpoint
CREATE INDEX "products_barcode_idx" ON "products" USING btree ("barcode");--> statement-breakpoint
UPDATE "sources" SET "license" = CASE "source_name"
  WHEN 'openfoodfacts' THEN 'ODbL-1.0'
  WHEN 'wikidata' THEN 'CC0-1.0'
  WHEN 'wikipedia' THEN 'CC-BY-SA-4.0'
  WHEN 'seeds' THEN 'CC0-1.0'
  ELSE 'proprietary' END
WHERE "license" IS NULL;
