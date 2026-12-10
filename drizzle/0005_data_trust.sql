ALTER TABLE "products" ADD COLUMN "extraction" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "status" text DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "evidence" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "quality_flags" text[];--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "confidence" text;--> statement-breakpoint
ALTER TABLE "flavours" ADD COLUMN "extraction" text;--> statement-breakpoint
ALTER TABLE "flavours" ADD COLUMN "status" text DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE "brands" ADD COLUMN "status" text DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE "prices" ADD COLUMN "extraction" text;--> statement-breakpoint
ALTER TABLE "prices" ADD COLUMN "quality_flags" text[];--> statement-breakpoint
ALTER TABLE "nutrition" ADD COLUMN "extraction" text;--> statement-breakpoint
ALTER TABLE "nutrition" ADD COLUMN "quality_flags" text[];--> statement-breakpoint
ALTER TABLE "product_ingredients" ADD COLUMN "extraction" text;--> statement-breakpoint
ALTER TABLE "merge_log" ADD COLUMN "moved" jsonb;--> statement-breakpoint
ALTER TABLE "merge_log" ADD COLUMN "undone_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "products_status_idx" ON "products" USING btree ("status");
