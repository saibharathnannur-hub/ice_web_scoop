# Datasheet: Ice Cream Scout open dataset

This datasheet follows the questions in *Datasheets for Datasets* (Gebru et al., 2021). Row counts change with
every release; each release's `manifest.json` gives the exact counts, column types and generation time.

## Motivation

**Why was it made?** There is no open, worldwide dataset of ice creams that can be searched by brand and by flavour
and that holds ingredients (with percentages), nutrition, pack size and price together. Ice Cream Scout collects
these from open sources, stores each fact once with its source and licence, and publishes the openly licensed part.

**Who made it?** The Ice Cream Scout project (this repository). It is not funded by any brand or retailer.

## Composition

**What is in it?** Packaged ice creams and other frozen desserts (gelato, sorbet, frozen yogurt, kulfi, ice pops,
plant-based frozen desserts) and the brands, companies and dairies that make them, from every country the sources
cover. Frozen cakes, frozen fruit and pies are left out unless a source also files them as ice cream.

| File | One row per | Key columns |
|---|---|---|
| `products` | product (one pack of one flavour; a barcode when known) | `id`, `barcode`, `product_name`, `brand`, `flavour`, `flavour_family`, `base_type`, `quantity` + `quantity_unit`, `countries`, `ingredients_text`, `ingredients_quality`, `image_url`, `sources`, `licenses`, `extraction`, `quality_flags`, `confidence` |
| `brands` | brand | `id`, `name`, `company_id`, `country`, `website`, `wikidata_id` |
| `companies` | company, manufacturer or dairy | `id`, `name`, `country`, `parent_company_id`, `founded_year`, `wikidata_id` |
| `flavours` | flavour name as sold, per base type | `id`, `name`, `family` (e.g. "Strawberry" for "Fraise des bois"), `base_type`, `verified` |
| `product_ingredients` | ingredient of a product, in label order | `product_id`, `rank` (1 = first on the label), `ingredient`, `percent`, `percent_min`, `percent_max`, `percent_kind` |
| `ingredients` | distinct ingredient name | `id`, `name`, `taxonomy_id` (Open Food Facts taxonomy, e.g. `en:whole-milk`) |
| `nutrition` | product | `per` (`100g` or `100ml`), `energy_kcal`, `fat`, `saturated_fat`, `carbohydrates`, `sugars`, `fiber`, `proteins`, `salt` |
| `prices` | observed shelf price | `price`, `currency`, `quantity` + `unit`, `price_per_kg_l`, `date`, `country`, `source_url` |
| `sources` | (record, source) pair | `entity_type`, `entity_id`, `source`, `url`, `license`, `fetched_at` |

Each table comes as CSV (UTF-8, RFC 4180; list columns joined with `|`), gzipped JSON (`.json.gz`, an array of objects; lists as
arrays) and Parquet (lists as JSON strings). `product_ingredients`, `nutrition` and `prices` also carry `extraction`
and `confidence` (and `quality_flags` for nutrition and prices). See **Data trust** below.

There are two releases. `open-dataset` holds every openly licensed row. `open-dataset-high` holds the
high-confidence rows only, and is the one to use for training models.

**Percentages.** `percent_kind = declared` means the percentage is printed on the pack. `estimated` means it is
Open Food Facts' estimate from the label order and the declared values, with its bounds in `percent_min` and
`percent_max`. Most products have estimates only. **Estimated percentages are not label values**: they are a
calculation, so they are never marked `high` confidence and are left out of the high-confidence export. Don't train
or evaluate a model on them as if they were printed on the pack.

**Ingredient text quality.** Much Open Food Facts ingredient text was read from photos by OCR. `ingredients_quality`
(0–1) scores how much the text reads like a real ingredient list. Below 0.75 it is probably garbled: about 3% of
texts. When several sources give a product's ingredients, the cleanest one wins, with a small preference for USDA
over Open Food Facts.

**Price per kg / L.** `price_per_kg_l` = price ÷ pack quantity, per kilogram for packs sold by weight and per litre for
packs sold by volume. Never mix the two when comparing.

**Duplicates.** Barcodes are matched across UPC-12, EAN-13 and GTIN-14 forms, so one product seen by Open Food Facts
and by USDA is one row. Brand and company names that are equal after normalising accents, spacing, punctuation and
plurals are merged automatically. Near-misses are reviewed by hand, so some duplicates remain.

**Gaps and biases.**
- Coverage follows the sources. Europe and North America are well covered. India and much of Asia, Africa and
  Latin America are thin. Supermarket brands are far better covered than parlours and small makers.
- Prices exist only where an Open Prices contributor recorded one, so most products have none.
- Nutrition and ingredient percentages are missing for many products.
- `countries` lists where a product was seen on sale, which is not necessarily where it was made.

## Data trust

This dataset may be used to train models, so every row records how it was obtained and how far it can be trusted.

**Extraction method** (`extraction`, from the sources that wrote the row; a product records the weakest of them):

| Method | Meaning | Sources |
|---|---|---|
| `api` | a field of a source's own structured data (API or bulk export) | Open Food Facts, USDA FoodData Central, Open Prices, Wikidata |
| `structured` | a brand's own page data: schema.org / JSON-LD products, shop product feeds, menu tables | brand websites (not in the open export: proprietary) |
| `regex` | text split or parsed by this project's rules | ingredient lists from label text (USDA), flavour names from product names |
| `llm` | read from a web page by a language model | live menu scans (not in the open export) |

**Grounding of model-read rows.** A model can invent a flavour, a price or a size. Every `llm` row is checked
against the text of the page it was read from (re-fetched), after normalising case, accents, spacing and
₹ / Rs / INR. The flavour name, the price and the size must all appear, within 400 characters of each other, on one
page. Rows that pass keep the matching snippet as `evidence`. Rows that fail get `status = unverified` and are hidden
from the site. In the first audit (2026-12-10), 443 of 582 model-read rows were grounded (76%) and 139 were hidden
(per brand: `review/grounding_report.csv`). The main failure types:
- **inferred sizes.** One brand's menu showed name and price, but the model took the size from the "About" page.
- **source pages gone.** Zomato pages that no longer load.
- **names the page doesn't show.**

`llm` rows never enter the open export, grounded or not.

**Plausibility rules** (`quality_flags`):
- **Nutrition:**
  - `kcal_mismatch`: energy more than 15% (and more than 10 kcal) away from 4×protein + 4×carbohydrates + 9×fat
  - `nutrient_out_of_range`: a value below 0, above 100 g per 100 g, or above 900 kcal
  - `macros_over_100`: the macros add up to more than 105 g per 100 g
  - `sugars_gt_carbs` and `satfat_gt_fat`
- **Products:**
  - `size_invalid`: not g or ml, or outside 5 g–20 kg
  - `price_out_of_range`: the price per 100 g/ml, converted to US dollars with a fixed late-2026 rate table, is outside 0.05–15
  - `ingredient_pct_over_100` (declared percentages) and `ingredient_pct_over_100_estimated`: the percentages sum to more than 100
- Prices get the same price and size rules.
- Brands found only by web-search discovery are hidden unless they have a checked website **and** either two or more independent mentions or a menu on that website that passed the grounding check.

At the first audit:
- 1,480 of 36,409 nutrition rows were flagged, 1,417 of them for `kcal_mismatch`;
- 1,172 of 42,050 products;
- 44 of 7,000 prices.

**Confidence** (`confidence`):
- `high`: from an `api` or `structured` source, not unverified, no plausibility flag, and ingredient text not flagged as OCR debris.
- `medium`: text parsed by rules, grounded model rows, OCR-flagged ingredient text, an estimated ingredient percentage, or a soft flag such as `kcal_mismatch`.
- `low`: unverified, a model row with no evidence, or a hard flag (`size_invalid`, `nutrient_out_of_range`, `macros_over_100`).

A row is never more confident than its product. At the first audit: 39,739 products high, 2,145 medium, 166 low.

**Random audit.** For each source, 50 random rows were re-fetched from the source and compared field by field. Numbers
agree when they are within 2%; names agree when one contains the other after normalising.
`review/audit_sample.csv` lists every compared row with its source URL. `review/audit_accuracy.csv` holds the
per-field counts.

First audit, 2026-12-10:

| Source | Sampled | Re-fetched | Field accuracy | Rows with every field right | Notes |
|---|---|---|---|---|---|
| Open Food Facts | 50 | 49 | 99.7% | 98.0% | 1 product renamed upstream since the crawl |
| USDA FoodData Central | 50 | 50 | 100% | 100% | |
| Open Prices | 50 | 50 | 100% | 100% | |
| Wikidata | 50 | 50 | 93.9% | 90.0% | see below |
| Brand websites (structured; not exported) | 50 | 50 | 99.0% | 98.0% | 1 range title ("… Novelties") not on its page |
| Model-read menus (`llm`; not exported) | 50 | 49 | 92.3% | 85.7% | see below |

Two rows need explaining:
- **Wikidata.** Name mismatches are counted as errors. Three of the five are companies cited as the owner of the
  Wikidata item they are checked against, not misread names. One more is a possible wrong match: "Peters Creamery"
  (Brunswick Junction) and "Peters Ice Cream" both reduce to the name key "peters", so they were filed as one company
  without a merge-log entry. It is listed for review.
- **Model-read menus.** Of the rows still shown on the site, 42 of 44 matched (95.5%). Both misses were a size label
  found on another page of the same site, not on the row's own page. All 5 hidden (`unverified`) rows in the sample
  failed again, as expected.

**Known error types.**
- **Energy vs macros.** Most `kcal_mismatch` rows are real labels: polyols, fibre and alcohol carry other energy
  factors, and some labels round each value. A few are kJ values entered as kcal upstream. They are kept and flagged,
  not corrected.
- **Estimated percentages are not label values** (see above).
- **OCR text.** Some Open Food Facts ingredient text was read from photos and is garbled. See `ingredients_quality`.
- **Upstream edits.** Open Food Facts and Wikidata are edited constantly, so a value can differ from today's page
  because the source changed since the crawl, not because it was copied wrongly.
- **Fixed exchange rates.** The price range check uses a fixed exchange-rate table, so it only catches gross errors
  such as a misplaced decimal point or a price per pack read as a price per kilogram.
- **Merges.** Near-duplicate names (similarity 0.8 or more) were merged automatically.
  - `review/merge_audit.csv` lists the 100 lowest-confidence merges.
  - `scripts/undo-merge.js` reverses any merge. Merges made since this audit are reversed exactly. Older brand and company merges can only be split by name.

**Personal data.** None. Records describe products and companies. Open Prices contributor identities are not
exported.

## Collection

- **Open Food Facts**: the full JSONL export, filtered to ice cream and frozen-dessert categories.
- **USDA FoodData Central**: the Branded Foods bulk download, filtered to "Ice Cream & Frozen Yogurt", "Other Frozen
  Desserts" and a few related categories.
- **Open Prices**: its public API, for frozen-dessert prices and for prices of every barcode in the database.
- **Wikidata**: its public SPARQL endpoint, for ice cream and frozen-dessert brands and their makers, dairies and
  dairy cooperatives.
- **Seed list**: brand names and official websites checked by hand.

All crawling goes through one polite HTTP client: robots.txt is respected, requests are rate-limited per host, and
nothing behind a login is read. Crawls resume from checkpoints, and a record seen again updates the stored row
instead of adding a new one.

## Preprocessing

Names are normalised for matching only; the stored names are kept as published. Flavours are derived from product
names and mapped to about 90 multilingual flavour families. Ingredient lists are split at the top level, so
sub-ingredients in brackets stay with their parent. Quantities are parsed to grams or millilitres. Countries are
normalised to English names. Raw source payloads are not stored for bulk sources.

## Uses

Good for: comparing flavours, ingredients and prices across brands and countries; studying how ingredient
percentages and formulations vary; building search or recommendation tools; teaching data cleaning.

Not suited for: dietary or allergy decisions (labels change and OCR text can be wrong, so always read the pack);
precise market-share or price-index work (coverage is uneven); anything that needs the product images
themselves.

## Distribution

Released monthly as a GitHub Release asset (a zip of all tables as CSV, Parquet and `.json.gz`, plus `manifest.json`, this
datasheet, `DATA_LICENSE` and `ATTRIBUTION.md`). Licensed under ODbL 1.0. If you redistribute the data, or a database
derived from it, it must stay under ODbL and keep the attribution in `ATTRIBUTION.md`.

## Maintenance

The crawlers run on a schedule in this repository's GitHub Actions, and the export is rebuilt on the 1st of every
month. Corrections go to the upstream source (Open Food Facts, Open Prices, Wikidata) when the error is there, or
to an issue in this repository when it is ours. Older releases stay available on the Releases page.
