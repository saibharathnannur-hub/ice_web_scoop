# 🍦 Ice Cream Scout

Type an ice cream brand's name (or paste its website) and get its flavors, ingredients, pack sizes and prices,
plus Zomato ratings for its outlets.

Live: https://icecream-scout.vercel.app

## How it works

A brand name is turned into links, then several sources are read and merged into one table:

| Source | What it provides | Notes |
| --- | --- | --- |
| The brand's own website | flavors, ingredients, sizes, prices | up to 3 of the brand's own sites; the main one first |
| Zomato (via Apify) | outlet ratings and review counts; menu items as a fallback | Zomato hides menu prices from logged-out visitors, so prices never come from here |
| DMart storefront API | selling price, MRP and pack size for packaged brands | blocks cloud servers, so this only fills in when running locally |
| Open Food Facts | ingredients printed on the pack | free and open (ODbL) |

The brand's own site is always preferred. The other sources are only used when the table would otherwise be
half empty, and both extraction passes are merged so a column can only ever gain data.

## News & Trends (`/news.html`)

A second page that scrapes the news about ice cream every time you search and turns it into a report on the spot.
Type a flavour, ingredient, brand or trend (or nothing, for the whole-industry pulse) and it returns:

- **Biggest stories**: articles about the same event are grouped, so 80 write-ups of one recall show as one story
- **Coverage over time**, split India / Global
- **Flavours, ingredients & formulation, brands, formats** mentioned, each with India/Global counts and a ▲▼ when
  mentions rose or fell in the newer half of the period. Flavours already in `src/myBrand.json` get a "yours" badge
- **What the coverage is about**: regulation & safety, launches, ingredients, channels (quick commerce etc.),
  trends, market & business, recipes & culture
- **Every article** in a filterable table (click any bar to filter), with **CSV downloads**
- **AI takeaways** (optional): a short briefing written by Gemini from the stories, when `GEMINI_API_KEY` is set

| Source | What it adds | Notes |
| --- | --- | --- |
| Google News RSS (India + US editions) | the bulk of results, incl. trade press via `site:` searches (ET, Mint, BS, afaqs, FoodNavigator, Dairy Foods…) | free, no key |
| Bing News RSS | extra results with real snippets and direct publisher links | free, no key |
| FoodNavigator / DairyReporter, Food Dive RSS | industry news, filtered down to ice cream | Food Dive refuses some servers |

Options: region (India / Global / both), period (3–30 days) and **Read top articles in full**, which opens the
~24 biggest stories to find flavours and ingredients mentioned in the body (slower: up to ~30 s). It respects each
site's robots.txt. Reports are cached for 15 minutes; the link in the address bar reopens the same search.

Everything the report looks for lives in `src/news/lexicon.js` (flavours, ingredients, brands, categories, what
counts as India). Add a flavour or brand there and it shows up in reports. The searches themselves are in
`src/news/sources.js`.

Tests run without internet, against real feeds captured in `test/fixtures`:

```bash
npm test                 # unit, database / dedup, crawler (mocked HTTP) and offline report checks
npm run news:offline     # the site on http://localhost:3000 using the captured feeds
```

## Ice cream database (`/database.html`)

A crawler builds up a permanent database of ice cream companies, brands, flavours and products from open data,
and the site reads it before doing any live scraping:

- **Brand scanner**: a typed brand name is looked up in the database first. If it has products stored, the table
  shows instantly (no Tavily credits, no Gemini, no scan), with a **Refresh live** button. Only when the database
  has nothing does the usual live search + scan run, and its result is then saved, so the next search is instant.
- **Zomato ratings, brand links, revenue and news** are read from the database until stale (7 days, 30 days,
  30 days and 1 hour) and fetched live only after that.
- **Database page** (`/database.html`): totals and last crawl, fuzzy search over everything, a flavour browser
  (country, base, brand, verified) and a page per company with its brands, flavours, products and sources.
- **No database configured** (no `DATABASE_URL` on Vercel): everything above falls back to today's live behaviour.

### Setting it up

The database is Postgres: **Neon** in production (free tier: 0.5 GB, serverless HTTP driver that suits Vercel
functions, a Vercel integration, and free branches for testing), and **PGlite** (the same Postgres, embedded,
in `.data/pglite`) locally, so there is one schema and one set of queries for both.

1. Create a Neon project at [neon.tech](https://neon.tech) and copy its connection string.
2. Put it in `.env` as `DATABASE_URL=...` (or leave it unset to use local PGlite).
3. `npm run db:migrate` creates the tables (the crawl command also applies pending migrations by itself).
4. `npm run crawl` fills them (see below).
5. For the site: add `DATABASE_URL` to the Vercel project's Environment Variables.
6. For the schedule: add `DATABASE_URL` as a repository secret; `.github/workflows/crawl.yml` runs daily at
   03:17 UTC, and can be started by hand from the Actions tab with a source, limit and stale-days.

Migrations live in `drizzle/` and are generated from `src/db/schema.js` with [Drizzle](https://orm.drizzle.team):
change the schema, run `npm run db:generate`, commit the new SQL file, run `npm run db:migrate`.

### Crawling

```bash
npm run crawl -- --source=openfoodfacts --limit=5000   # one source, at most 5000 records this run
npm run crawl -- --source=all                          # every source in turn (default limit 1000 each)
npm run crawl -- --source=brandsites --stale-days=0    # refetch even what was fetched recently
npm run crawl -- --source=wikidata --restart           # ignore the checkpoint, start from the top
npm run crawl -- --list                                # the sources
npm run db:report                                      # rows per table, sample companies, merges, last runs
npm run db:reverify                                    # after growing the flavour lexicon: re-check stored flavours
npm run crawl -- --source=openfoodfacts-india          # one-off: Indian ice creams and frozen desserts from the export
```

### Cleanup

Each step has a `--dry-run` that changes nothing and writes its preview to `review/`.

```bash
npm run db:cleanup -- --step=dupes       # merge names that match once accents, spaces, punctuation and hyphens are
                                         # removed (plus a word-final "s" in names of 2+ words): "Haagens dazs" ->
                                         # Häagen-Dazs. The merged name stays as an alias. Writes review/auto_merged.csv
                                         # and review/near_dupes.csv (the near-misses held back for a human)
npm run db:cleanup -- --step=countries   # clear company countries no source backs (guesses from before 5bd3fac) and
                                         # refill them only from Wikidata or the company's own site
                                         # (review/country_changes.csv)
npm run db:cleanup -- --step=junk        # re-verify flavours, then delete unverified flavours no product uses
npm run db:cleanup -- --step=flavours    # re-derive every product's flavour from its name under the current rules
                                         # (no re-download), then delete flavours no product uses
npm run db:cleanup -- --step=review      # split held-back near-duplicates into review/near_dupes_tier1.csv
                                         # (companies/brands, score >= 0.9, same or blank country), tier2 (other
                                         # companies/brands) and tier3 (flavours)
npm run db:cleanup -- --step=apply-review --file=review/near_dupes_tier1.csv --dry-run
                                         # apply the "decision" column: merge (the "keep" column picks A or B; blank:
                                         # the usual survivor) or keep (kept apart for good, never offered again)
npm run db:import-flavours -- --file=review/india_seed_flavours.csv --dry-run
                                         # hand-entered flavours (brand, flavour, format, size, price in ₹,
                                         # source_url); re-importing after an edit updates the same product
```

Runs are **resumable** (each source saves a checkpoint in `crawl_checkpoints`; the next run carries on),
**incremental** (records fetched within `--stale-days`, default 7, are skipped) and **logged** (`crawl_runs`:
found / new / updated / skipped / errors; a run that was killed shows as `aborted`). Long crawls belong in the
CLI or the GitHub Action, never in a Vercel function.

Locally, PGlite allows one process at a time: stop `npm start` while a crawl writes to `.data/pglite` (the second
process is refused with a clear message rather than corrupting the folder). Neon has no such limit.

Against Neon the first full Open Food Facts pass reads ~4 million export rows and stores ~20,000 ice creams, at
about 3 products a second (each one is a few round trips to the database): run it in batches of
`--limit=5000`, each carrying on from the last. Resuming re-reads the export up to the checkpoint (a few
minutes); if the download drops, the run reconnects by itself (up to 3 times). Neon network blips are retried.
On a slow or flaky line, download the 14 GB export first with `scripts/fetch-off-export.sh <size> <name>`
(resumable; usage in the script): when `.data/off/` (or `OFF_DIR`) holds a complete copy matching the server's current
export, full passes read it from disk instead of streaming it.

| Source | What it adds | How it is read |
| --- | --- | --- |
| `wikidata` | ice cream brands, parlour chains and makers (~280), owners / parent companies, countries, websites, founding years | one SPARQL query on [QLever](https://qlever.dev) (`query.wikidata.org`'s robots.txt disallows `/sparql`) |
| `wikipedia` | the ~170 brands on *List of ice cream brands*, with country and Wikidata id | the list page and each brand's article page |
| `seeds` | major brands the open sources cover thinly (India first), with their maker and checked website | hand-checked lists in `src/crawler/seeds/`, cited to each brand's website |
| `openfoodfacts` | packaged ice creams worldwide (~22,000): brand, owner, barcode, size, ingredients, image, countries | the published CSV export, streamed (its robots.txt disallows `/api` and `/facets`); after one full pass, only the daily delta files. In India it also takes "frozen desserts": Indian rules require vegetable-fat ice cream to be sold under that name |
| `brandsites` | flavours, sizes and prices from brand websites the other sources named | Shopify's `/products.json` when allowed, else schema.org Product data on sitemap product pages |

Every request goes through `src/crawler/http.js`: an honest User-Agent (`IceCreamScoutBot/1.0 (+repo URL)`),
robots.txt checked for every URL (our agent's group or `*`, with Crawl-delay), a per-host minimum interval,
retries with exponential backoff (honouring `Retry-After`) on 429 / 5xx / network errors, and no login pages:
account / cart / sign-in URLs, redirects to them and 401 / 403 responses are never fetched or retried. It
follows redirects itself, so every hop gets the same checks.

The site's **live scan** ("Refresh live" and scanning a brand's site) uses the same layer, with one retry, a
private-address guard on every hop (the server fetches URLs visitors type) and a 10-second cap on a site's
Crawl-delay. A site that refuses us (robots.txt, 401 / 403, a login wall, a longer Crawl-delay) isn't read; the
table is filled from the database instead (crawled products, Open Food Facts included, plus the last cached Zomato
menu) and the page says which site refused and what filled in. Pack labels come from stored Open Food Facts
products: its robots.txt closes the search API to bots.

**Adding a source** is one file in `src/crawler/adapters/` exporting `{ name, description, run(ctx) }`, added to
`adapters/index.js`. `run` calls `ctx.emit(record)` for each record (`{ sourceName, url, raw, owner?, company?,
brand?, product?, flavour? }`), keeps its place with `ctx.saveCheckpoint(cursor)` / `ctx.checkpoint`, and returns
`true` when it stopped at the limit. The runner does the deduplication, staleness and logging.

### Deduplication

Names are normalized before anything is compared (`src/db/normalize.js`): accents, case, punctuation and
apostrophes go, legal forms (Pvt Ltd, Inc, B.V., GmbH…) and generic endings (Ice Cream, Foods, India…) are cut, so
**"Amul", "AMUL Ice Cream" and "Amul Pvt. Ltd." are one key**. An incoming company / brand / flavour is then matched,
strongest evidence first: same Wikidata id → same normalized name → a known alias → a fuzzy match (trigram
shortlist, edit-distance decision). Short names only merge on a trailing "s" ("Friendly's" / "Friendly"), longer
ones on up to 2 edits with the same first letter, and never across different countries or Wikidata ids:
"Dreyer's" and "Breyers" stay apart. Every fuzzy merge, and every near-miss kept apart, is written to `merge_log`
for review (`npm run db:report` lists them). A brand whose owner no source has named gets a placeholder company
(`is_inferred`) that is replaced as soon as one does.

Flavours come from product names with the brand, sizes, pack words and claims stripped ("Amul Belgian Chocolate Ice
Cream 500ml Tub" → "Belgian Chocolate"). A name in the News & Trends flavour list (`src/news/lexicon.js`) is
`verified` and gets its family ("Chocolate"); any other name is **kept, flagged unverified**, so nothing is lost.

### Schema

| Table | Holds |
| --- | --- |
| `companies` | name, normalized_name, country, website, parent_company (+ `parent_company_id`), founded_year, description, wikidata_id, is_inferred |
| `brands` | company_id, name, normalized_name, website, country, wikidata_id |
| `flavours` | name, normalized_name, base_type (dairy / vegan / gelato / sorbet / kulfi / frozen_yogurt / ice_pop / unknown), family, verified; unique per name + base |
| `products` | brand_id, flavour_id, product_name, format (tub / cone / bar / cup / stick / sandwich / pint…), size, size_ml, price, currency, ingredients, image_url, barcode, countries; one row per barcode (or brand + name + size) |
| `sources` | entity_type, entity_id, url, source_name, fetched_at, raw_json: where every row came from, and when |
| `aliases` | other spellings that were merged into an entity |
| `merge_log` | every fuzzy merge and flagged near-duplicate |
| `crawl_runs` | started / finished, source, status, found / new / updated / skipped / errors |
| `crawl_checkpoints` | where each source's crawl got to |
| `fetch_cache` | stored live lookups (Zomato, brand links, revenue, news) with their fetch time |

Changes from the brief: `aliases`, `merge_log`, `crawl_checkpoints` and `fetch_cache` were added (merge review,
resumable runs, database-first live lookups); companies got `wikidata_id`, `parent_company_id` and `is_inferred`;
products got `size_ml`, `countries` and a `dedup_key`; flavours got `family` and `verified`.

### API

All `GET`, all JSON, served by one Vercel function (`api/db.js`, routed by `vercel.json`):

| Endpoint | Returns |
| --- | --- |
| `/api/db/search?q=hagen dazs&type=all\|company\|brand\|flavour\|product&page=1&pageSize=20` | fuzzy matches, paginated per type (`all`: the first few of each) |
| `/api/db/company?id=42` | one company, its parent and subsidiaries, brands, flavours, products and sources |
| `/api/db/flavours?country=India&base_type=kulfi&brand=Amul&verified=true&q=mango&page=1` | flavours with product counts and brands |
| `/api/db/stats` | totals, flavours by base, last crawl overall and per source |
| `/api/db/lookup?name=Amul` | the brand scanner's database-first check, in `/api/scan`'s table shape |

Without `DATABASE_URL` on Vercel these answer `503 {"enabled": false}` (`lookup`: `200 {"enabled": false}`).

**Search by flavour** is its own function (`api/flavour.js`, `GET` only):

| Endpoint | Returns |
| --- | --- |
| `/api/flavour?q=pistache` | stored products of that flavour, grouped country → brand → products, each with its newest price (and price per kg / L), ranked ingredients (declared or ≈estimated %) and a garbled-text flag |
| `/api/flavour?q=fraise&country=France` | the same for one country |
| `/api/flavour?q=kesar&online=1` | first asks Open Prices' product list (open data) for the flavour, saves what it finds with source and licence, then answers from the database; the query is cached for 7 days, so a repeat makes no outside call |
| `/api/flavour?q=kesar&fresh=1` | forces that online search again |

A query in any language that names one of about 90 flavour families (`fraise`, `Erdbeere`, `schoko`, `pista`) searches the whole
family in all its languages; anything else is searched as a phrase. Rate limits: 60 requests a minute per visitor, 10 online
searches per 10 minutes.

## Open dataset

`npm run export:open` writes every openly licensed record (Open Food Facts, Open Prices, USDA FoodData Central,
Wikidata and the hand-made seed list) to `dist/open-dataset/`: companies, brands, flavours, products, ranked
ingredients with declared or estimated percentages, nutrition per 100 g, shelf prices with price per kg / L, and the
source of every record, each as CSV, Parquet and gzipped JSON (`.json.gz`), plus a `manifest.json`. Brand-site, Zomato and retailer data,
Wikipedia text and images are never exported (product image URLs are). A GitHub Action
(`.github/workflows/open-dataset.yml`) builds it on the 1st of each month and attaches it to a release tagged
`data-YYYY-MM-DD`. [DATASHEET.md](DATASHEET.md) describes what is in it and its gaps; [ATTRIBUTION.md](ATTRIBUTION.md)
says how to credit it. `npm run report:coverage` writes `review/COVERAGE.md`: how complete the data is, per source,
country and brand.

## Setup

```bash
npm install
cp .env.example .env   # then fill in your keys
npm start              # http://localhost:3000
```

On Windows, `npm.cmd start` works if PowerShell blocks `npm`, or double-click `start.bat`.

### Keys

All three have free tiers that need no credit card. The app degrades gracefully when one is missing.

| Variable | Used for | Free tier |
| --- | --- | --- |
| `GEMINI_API_KEY` | reading pages and building the table | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `TAVILY_API_KEY` | turning a brand name into links | 1,000 searches a month |
| `APIFY_TOKEN` | fetching Zomato from a server Zomato doesn't block | $5 credit a month |

Without `APIFY_TOKEN` the app reads Zomato directly, which works locally but not from a cloud host.

## Known limits

- **Prices are the weak column.** They appear when the brand's own site publishes them. Delivery apps hide
  prices from logged-out visitors, and DMart blocks cloud servers.
- **Scans take 25-105 seconds**, longer when the fallback sources are needed.
- **Swiggy and Blinkit are not supported.** Both block automated reading, and this app does not try to
  get around that.
- Free Gemini models hit daily limits; the app falls back through several models automatically.

## Licences

This repository holds two things under two licences:

- **The code** (everything in this repository) is under the [MIT License](LICENSE), © 2026 Sai Bharath Chandra Nannur.
- **The open dataset** (the files `npm run export:open` builds and the monthly releases attach) is under the
  [Open Database License 1.0](DATA_LICENSE). It is built from Open Food Facts and Open Prices (ODbL), USDA FoodData
  Central (public domain) and Wikidata (CC0); see [ATTRIBUTION.md](ATTRIBUTION.md). If you share the data or a
  database made from it, keep it under ODbL and keep the attribution.

Data the live site reads from brand websites, Zomato and other pages belongs to those sites. It is shown in the app
with a link to its source and is not part of the open dataset.

## Layout

```
api/           Vercel serverless endpoints (scan, brand, zomato, sales, news, news-insights, db)
src/           the actual logic, shared by Vercel and the local Express server
src/news/      News & Trends: sources, feed parsing, tagging, story grouping, report building
src/db/        the database: schema, connection, normalization / dedup, queries, database-first live lookups
src/crawler/   the crawler: polite HTTP, the runner, and one adapter per source in adapters/
scripts/       CLI: crawl, cleanup, db-report, export-open, coverage-report, check-endpoints
src/export/    the open dataset export
drizzle/       SQL migrations generated from src/db/schema.js
test/          offline tests and captured feeds (not deployed)
public/        the pages: index.html (brand scanner), news.html (News & Trends), database.html (Database)
```
