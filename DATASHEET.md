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
| `products` | product (one pack of one flavour; a barcode when known) | `id`, `barcode`, `product_name`, `brand`, `flavour`, `flavour_family`, `base_type`, `quantity` + `quantity_unit`, `countries`, `ingredients_text`, `ingredients_quality`, `image_url`, `sources`, `licenses` |
| `brands` | brand | `id`, `name`, `company_id`, `country`, `website`, `wikidata_id` |
| `companies` | company, manufacturer or dairy | `id`, `name`, `country`, `parent_company_id`, `founded_year`, `wikidata_id` |
| `flavours` | flavour name as sold, per base type | `id`, `name`, `family` (e.g. "Strawberry" for "Fraise des bois"), `base_type`, `verified` |
| `product_ingredients` | ingredient of a product, in label order | `product_id`, `rank` (1 = first on the label), `ingredient`, `percent`, `percent_min`, `percent_max`, `percent_kind` |
| `ingredients` | distinct ingredient name | `id`, `name`, `taxonomy_id` (Open Food Facts taxonomy, e.g. `en:whole-milk`) |
| `nutrition` | product | `per` (`100g` or `100ml`), `energy_kcal`, `fat`, `saturated_fat`, `carbohydrates`, `sugars`, `fiber`, `proteins`, `salt` |
| `prices` | observed shelf price | `price`, `currency`, `quantity` + `unit`, `price_per_kg_l`, `date`, `country`, `source_url` |
| `sources` | (record, source) pair | `entity_type`, `entity_id`, `source`, `url`, `license`, `fetched_at` |

Each table comes as CSV (UTF-8, RFC 4180; list columns joined with `|`), gzipped JSON (`.json.gz`, an array of objects; lists as
arrays) and Parquet (lists as JSON strings).

**Percentages.** `percent_kind = declared` means the percentage is printed on the pack. `estimated` means it is
Open Food Facts' estimate from the label order and the declared values, with its bounds in `percent_min` and
`percent_max`. Most products have estimates only.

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
