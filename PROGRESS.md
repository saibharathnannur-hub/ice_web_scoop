# Global dataset push — progress log

Branch: `feature/global-dataset` (off `main` after PR #1 merged). Started 2026-12-08 ~17:00 UTC; hard deadline 2026-12-11 ~17:00 UTC.

## NEEDS SAI

_(nothing yet)_

## Plan

0. **Pre-flight**: pull main, run `crawl.yml` once with a small limit against Neon, fix it if it fails.
1. **Small fixes from the live site**
   - Ingredient quality score (OCR garbage detector: broken words, font names, non-words, odd characters). Shown as a ⚠️ flag in
     the UI; when a product has ingredients from more than one source, the cleanest one wins (USDA / brand site > OFF when OFF scores low).
   - Dates shown as "7 Dec 2026" everywhere (one `formatDate` helper).
   - Under 5 stored products: "Only N products found in open sources" + a "Search online" button.
2. **Schema (hours 0–12)** — one forward migration (`0003`):
   - `ingredients` (normalized name, unique), `product_ingredients` (product, rank, ingredient, percent, percent_min, percent_max,
     percent_kind declared|estimated, source).
   - `prices` (product, price, currency, quantity, unit, price_per_kg_l, date, country, source, source_url, license, external id).
   - `nutrition` (one row per product, per 100 g/ml: energy kcal, fat, saturated fat, carbs, sugars, fibre, protein, salt, source).
   - `sources.license`, `products.ingredients_quality`, `products.ingredients_source`.
3. **Adapters (hours 0–12)**, all through the polite HTTP layer, all resumable by checkpoint:
   - `usda`: FoodData Central Branded Foods bulk CSV (public domain), frozen dessert categories, with nutrients per 100 g.
   - `openfoodfacts` v2: the JSONL export (it carries per-ingredient `percent_estimate/min/max` + nutriments, which the CSV lacks),
     widened categories (frozen desserts worldwide, gelato, ice cream bars/cones/tubs), then the daily deltas.
   - `openprices`: the Open Prices bulk dump (ODbL), joined to every barcode we store (no per-barcode API hammering).
   - `wikidata`: widened to ice cream makers, dairies and frozen-dessert brands.
   - India seeds: Nandini (KMF), Mother Dairy, Arun, Hatsun, Dinshaw's, Top N Town, Gelato Italiano, Hocco, Apsara, Pabrai's, Giani's.
4. **Full-scale crawl (hours 12–40)** in the background, resuming after failures. No `raw_json` for bulk sources. Neon size
   checked every few hours, hard stop at 400 MB.
5. **Features (hours 12–40, in parallel)**: `/api/flavour?q=` (fuzzy + multilingual through flavour families, grouped by country,
   with prices and ingredients) + a "Search by flavour" tab; DB-first brand and flavour search with "Search online", result saved
   with source + licence and cached in `fetch_cache` with a TTL and "last updated"; a test proving a repeated search makes zero
   external calls; brand pages with ingredient % (declared vs estimated), nutrition, prices + price per kg/L.
6. **Open dataset (hours 40–60)**: `npm run export:open` → CSV + Parquet + JSON of openly licensed rows only (ODbL / CC0 / public
   domain), LICENSE (ODbL), ATTRIBUTION, DATASHEET.md; a monthly Action that attaches it to a Release; dedup + reverify again.
7. **Verify + ship (hours 60–72)**: full tests, every endpoint against Neon, coverage report, push, PR with the report and the
   Vercel preview link.

## Decisions log

_(decisions I'd normally ask about, newest last)_

## Checkpoints

_(one per block)_
