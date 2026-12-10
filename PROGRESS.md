# Global dataset push — progress log

Branch: `feature/global-dataset` (off `main` after PR #1 merged). Started 2026-12-08 ~17:00 UTC; hard deadline 2026-12-11 ~17:00 UTC.

## NEEDS SAI

- Nothing blocking. (Tavily, Gemini, Apify and Serper keys added to `.env` by Sai on 2026-12-09; Tavily and Gemini in
  use under the spend caps, Apify and Serper not used yet: they would get their own caps in `src/quota.js` first.)
- (Vercel bypass secret: skipped by Sai on 2026-12-09; endpoint checks run against a local server on Neon.)
- After merge (not blocking): work through `review/sai_review.csv` (49 rows, each with a recommendation).
- Answered 2026-12-10 (applied the same day, after backup branch `backup-before-review-fixes-2026-12-10`):
  - A: undo 4 wrong merges. Done.
  - B: a grounded own-site menu counts as the second piece of evidence. 5 brands are shown again. Chennai Kulfi
    stays hidden: it has no menu.
  - C: Peters Creamery is now its own company.
  - D: VACUUM FULL. Done.
  - E: deleted the 3 oldest backups.
  - F: no paid Gemini key.


Answered 2026-12-08: code licence = MIT → `LICENSE`; dataset ODbL moved to `DATA_LICENSE`; Sai will trigger the first
draft release after merge.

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

1. **Pre-flight**: `crawl.yml` run [48111870679](https://github.com/saibharathnannur-hub/ice_web_scoop/actions/runs/48111870679)
   passed against Neon (limit 50, 7m48s, 0 errors). GitHub warned that checkout/setup-node v4 run on deprecated Node 20,
   so the workflow now uses v5.
2. **`offline-report` test** was failing on `main` already: its news fixtures are from Sep 2026 and the report keeps
   the last 14 days. The test now runs its clock from 20 Sep 2026.
3. **Neon backup** `backup-before-global-dataset-2026-12-08` (br-silent-union-billshov) made before migration 0003.
   The older `backup-before-cleanup-2026-12-07` is kept.
4. **Licences** (stored on every source row and price): Open Food Facts + Open Prices = ODbL-1.0, Wikidata = CC0-1.0,
   USDA = public-domain, our seed list = CC0-1.0, Wikipedia = CC-BY-SA-4.0, everything else (brand sites, live scans,
   Zomato, retailer pages, hand-entered rows) = proprietary. **The open export takes only ODbL / CC0 / public domain**,
   so Wikipedia (share-alike) is left out of it even though it is open: mixing CC-BY-SA into an ODbL database is not clean.
5. **Ingredient quality score** (0–1, flagged below 0.75): font names (cap 0.4), letters+digits mixed ("m1lk"), vowel-less
   runs, stray letters, mIxEd case, and — over the whole corpus — rare words one letter away from a common ingredient word
   ("iscuit" ≈ biscuit, "frambolse" ≈ framboise). Your example ("musi zer … Arial (Butterscotch) … iscu") scores 0.40.
   On today's 12,424 ingredient texts ~5% fall under the flag.
6. **Which ingredient text wins**: quality + source trust (brand site / manual +0.2, USDA +0.1, Open Food Facts 0).
   So clean USDA beats clean OFF, clean OFF beats a mildly garbled USDA, garbled OFF never replaces anything. The ranked
   list follows the winning text unless it would lose percentages (OFF's estimates are kept over a percent-less list).
7. **Open Food Facts full pass now reads the JSONL export** (14 GB gz) instead of the CSV (1.5 GB): only JSONL has each
   ingredient's `percent_estimate/min/max`. To fill the 20k products already stored, a manual `openfoodfacts-backfill`
   source re-reads it once with its own checkpoint, so the daily Action's delta position on `main` is never clobbered.
8. **Frozen desserts now count worldwide** (before: India only), minus frozen cakes/fruit/pies unless also filed as ice
   cream; plus gelato, ice pops, water ices, sherbets and every `en:ice-cream-*` subcategory (bars, cones, tubs, sandwiches).
9. **No raw_json for bulk sources** (OFF, USDA, Open Prices) from now on. Existing OFF raw_json (from before) is kept
   for now; it will be nulled if Neon approaches 400 MB.
10. **USDA**: 2026-10-29 Branded Foods release; categories "Ice Cream & Frozen Yogurt" + "Other Frozen Desserts" + 5 small
    GDSN ones = 14,022 foods; waffle cones, toppings, frozen pies/cheesecakes dropped; "NOT A BRANDED ITEM" rows dropped.
    A USDA product whose barcode OFF already has (matched across leading zeros: UPC-A 12 vs EAN-13) keeps OFF's name,
    brand and flavour and only fills blanks + nutrition (+ ingredient text when cleaner). FDC's repetitive names are
    tidied ("BATCH, ICE CREAM, SALTED CARAMEL, SALTED CARAMEL" → "Salted Caramel Ice Cream").
11. **Open Prices**: no bulk dump needed — the API filters by category (≈7k frozen-dessert prices), then the list of all
    153k priced products is paged once to find which of our barcodes have prices; only those are fetched. 1 req/s.
    Prices for products not in our DB are not stored.
12. **Wikidata widened** to frozen-dessert makers (any subclass, 11 → 191), dairy cooperatives, dairies (businesses only),
    dairy-industry and dairy-product makers (organisations only). A dairy not known to make ice cream is stored as a
    **company without a brand**, so it doesn't show as an ice cream brand until a product source links one. Historic dairy
    buildings Wikidata files as dairies are dropped. Run #20: 497 items, 517 new rows.
13. **India seeds**: 7 added, websites checked by hand today — Nandini → kmfnandini.coop (KMF), Hatsun → hap.in,
    Top N Town → topntown.com, Apsara → apsaraicecreams.com, Pabrai's → pabrais.com (behind a bot check, so its brand
    site will likely be refused), Giani's → gianisicecream.com. **Gelato Italiano: no official site found**, stored without
    one. Mother Dairy, Arun, Dinshaw's and Hocco were already seeded.

14. **Live flavour search uses Open Prices, not OFF search**: search.openfoodfacts.org disallows all crawlers in robots.txt
    and world.openfoodfacts.org disallows /api and /cgi. The Open Prices product list (a mirror of all 5.1M OFF products,
    ODbL) allows it and filters by category + name, so "Search online" asks it for up to 4 terms of the flavour family.
15. **One cache entry per flavour family**: "fraise", "strawberry" and "Erdbeere" share the 7-day `fetch_cache` key, so a
    flavour searched online in one language is not searched again in another. Short inflections of a stem (Erdbeere,
    Pistazien) resolve to the family; longer phrases ("strawberry cheesecake") stay phrase searches.
16. **"Refresh live" forces a fresh site scan but reuses cached brand links** (Tavily credits): the brand's website rarely
    changes within a week; its flavours and prices do.
17. **Brand-site scans are now cached** (`scan`, 7 days) like brand links; a repeat search makes zero external calls
    (`test/search.mjs` proves it for flavour search, brand lookup, brand links and scan).
18. **Dairies from Wikidata are stored as companies without a brand**, so they are searchable and can be matched to brands
    later, but don't show up as empty brand pages.
19. **Quality scores on Neon**: `npm run db:cleanup -- --step=quality` (vocabulary from all 14.6k texts). 474 (3.2%) flagged.
    Backup branch `backup-before-quality-2026-12-08` (br-autumn-thunder-bi0kvgpt) made first; dry run reviewed first.
20. **Open export rules** (`src/export/openExport.js`): a product goes in only if one of its sources is open; then only its
    open fields (ingredient text blanked when the winning text came from a brand site; no `products.price`, which is
    scraped; image URLs only). Brands/companies need an open source or an exported product. Wikipedia descriptions
    are left out (CC-BY-SA can't be folded into ODbL). `test/export.mjs` checks no proprietary string reaches any file.
21. **Parquet via `hyparquet-writer`** (MIT, pure JS, no native build), so the export runs anywhere Node runs. List columns
    are JSON strings in Parquet, `|`-joined in CSV, arrays in JSON.
22. **LICENSE = ODbL 1.0 text** (official, from opendatacommons.org) with a header limiting it to the dataset.
23. **Monthly release** `.github/workflows/open-dataset.yml`: 1st of the month 06:40 UTC, shares the `crawl`
    concurrency group so it never exports mid-crawl, tag `data-YYYY-MM-DD`, zip + manifest, optional draft.
24. **Coverage report** `npm run report:coverage` → `review/COVERAGE.md` (read-only, ~3 s on Neon).
25. **Bug found + fixed: USDA products filed as frozen yogurt.** USDA's category "Ice Cream & Frozen Yogurt" matched the
    frozen-yogurt rule, so 1,681 of ~2,100 USDA products had base type frozen_yogurt (only 94 named yogurt). The adapter now
    decides from the name; `db:cleanup --step=usda-base` moved 1,637 stored products (1,433 dairy, 188 gelato, 16 ice pop)
    after backup branch `backup-before-usda-base-2026-12-08` (br-plain-fog-bircgarg) and a dry run.
26. **Prices without a pack size** (common in Open Prices) now take the product's quantity, so price per kg / L works;
    `--step=price-units` filled 16 stored ones (rerun once the Open Prices crawl ends).
27. **Company pages** (database.html) now show the newest shelf price with price per kg / L and an expandable
    "Ingredients & nutrition" row per product.

28. **Licences split** (Sai's call, my layout): `LICENSE` = MIT for the code (what GitHub shows), `DATA_LICENSE` = ODbL 1.0
    for the dataset; README has a Licences section explaining both; the export zip carries `DATA_LICENSE`.
29. **USDA download kept on disk.** FDC's server kept closing the 196 MB download ("other side closed"), and each retry
    re-streamed it from byte 0 (5 of the loop's 12 attempts used in an hour). The release is now saved to `.data/usda/`
    once, resumed with a Range request after a drop, and every run reads the local file. Tested (drop after 100 bytes,
    resume from byte 100). Loop restarted at 18:25 UTC; it resumed from line 119,999 without a download.
30. **Open Prices barcode pass rewritten.** Listing every priced product stops at page 501 (HTTP 400: the API caps
    paging at 50,000 items, of ~153k), so the crawl loop gave up after 12 attempts. The pass now asks for the prices of
    our own barcodes, 80 spellings per request (`product_code__in`, checked against the live API), checkpointed by the
    last spelling done: ~870 requests for 69k spellings instead of ~1,500 list pages + one request per match.
    Restarted 18:5x UTC; the categories pass (5.9k prices) was already done.
31. **Open Prices round 1 finished** (run #48, ~35 min for the barcode pass): 6,125 prices on 1,867 products in 34
    countries, 86% with price per kg / L. The barcode pass added 232 beyond the category pass: Open Prices simply has
    few ice cream barcodes (~6% of ours). Rerun once the OFF backfill and USDA finish, for their new barcodes.
32. **Neon size projection (19:17 UTC, 147 MB).** Where it goes: sources 64 MB (126k rows), products 34 MB, product_ingredients
    22 MB, the rest ~20 MB; old OFF raw_json is only 9 MB. ~4 KB per product, over half of it source rows (an OFF product
    cites company, brand, flavour and product, all with the same URL). The backfill matches ~1.5% of export rows, so
    expect ~44k more products -> **~330-350 MB at the end**: under the 400 MB limit, near the 350 MB warning.
    **Contingency, only if the watch log projects over 380 MB:** (1) stop bulk sources (OFF, USDA) writing brand/flavour
    citation rows per product (the export already takes a product's brand via the product) and (2) delete the redundant
    existing ones (backup branch + dry run first) - roughly 45 MB; (3) null old OFF raw_json - 9 MB.
33. **USDA finished** (2026-10-29 release, final run #36 ok, 0 errors, ~19:27 UTC). Row counts:
    | | |
    |---|---|
    | Products with a USDA source | 14,141 (3,004 matched an Open Food Facts product by barcode, 11,137 new) |
    | Ingredient text from USDA | 14,134 |
    | Nutrition per 100 g from USDA | 14,061 |
    | Ranked ingredient rows from USDA | 163,991 (384 with a declared %) |
    | With pack quantity | 13,214 |
    | Brands | 1,405 |
    | Base types | dairy 10,520 · gelato 741 · vegan 700 · sorbet 648 · frozen yogurt 367 · unknown 281 · ice pop 183 · kulfi 2 |
34. **Post-USDA steps** (backup branch `backup-before-post-usda-2026-12-08` = br-red-pond-bigr21ik, dry run of each first):
    dupes merged 2 brands (De Good & Lish -> De Good Lish, Life Ice -> Lifeice) + 72 flavour spellings
    (`review/auto_merged.csv`), 6,367 near-misses to `review/near_dupes.csv`; junk: 0 newly verified, 291 unverified
    flavours with no products deleted (mostly frozen-yogurt flavours emptied by the USDA base-type repair); quality:
    27,238 texts scored, 576 (2.1%) flagged; price-units: 368 prices got pack size + price per kg / L.
35. **Contingency step 1 applied (Sai, 2026-12-08):** Open Food Facts and USDA product records no longer write brand and
    flavour citation rows (`PRODUCT_ONLY_CITATIONS` in run.js); a new bulk product costs ~3.4 KB instead of ~4.5 KB.
    Backfill restarted on the new code at 19:28 UTC. Steps 2-3 (delete the 71.5k old citations, ~35 MB; clear old OFF
    raw_json, ~9 MB) wait for the backfill to finish. Not in step 1, noted for Sai: USDA also writes a company
    citation per product (13,502 rows, ~7 MB); could be folded into step 2.
36. **Coverage report: Storage section** (MB, rows and bytes per row per table; bytes per product now and for a new bulk
    product; weekly growth measured on days without a bulk load, needing 3 such days, with a per-1,000-products figure
    until then).
37. **Company citations (Sai, 2026-12-08):** bulk sources (OFF, USDA) now cite a company once per source, from the first
    product that names it (`Store.alreadyCited`), instead of once per product. Step 2 of the storage plan is now
    `db:cleanup --step=prune-citations [--vacuum]`: deletes their brand/flavour citations and every company citation but
    the earliest per company and source. Step 3 is `--step=clear-raw [--vacuum]`. Dry runs at 19:5x UTC:
    71,267 brand/flavour citations + 16,410 extra company citations (12,743 USDA: 13,502 rows for 759 companies; 3,667 OFF:
    4,192 rows for 525 companies), and raw payloads on 19,887 rows. **Confirmed by Sai (2026-12-08):** OFF company citations are
    included too, same rule (keep the earliest per company and source). Runs after
    the backfill, with a backup branch first; `--vacuum` (VACUUM FULL sources, locks the table) only with no crawl running.
38. **After the backfill ends** (planned, in this order): backup branch -> dry run -> `db:cleanup --step=prune-citations --vacuum`
    -> `--step=clear-raw --vacuum` -> Open Prices barcode pass again -> dedup / reverify / quality / price-units ->
    coverage report, export, endpoint checks -> PR.
39. **OFF backfill reads a local copy of the export.** At 22:47 UTC the 14 GB stream dropped at row 4,151,723 (ECONNRESET),
    and a reconnect re-streams from row 0 (hours of skipping at a few MB/s). `scripts/fetch-off-export.sh` now downloads the
    export to `.data/off/` with `curl -C -` resume; when a complete copy matching the server's Last-Modified and size is there,
    the full pass reads it from disk (`localExport` in the adapter), otherwise it streams as before. Checkpoint kept (row 4,149,999).
40. **OFF backfill finished** (23:29 UTC, run #51, end of the 2026-12-08 export; 41,020 products in all). Post-backfill cleanup,
    backup branch `backup-before-prune-2026-12-08` (br-odd-wildflower-bi9fpzwm) first, dry run matched the earlier one:
    prune-citations deleted 71,267 brand/flavour citations + 16,410 extra company citations; clear-raw emptied 19,887 raw
    payloads; both with VACUUM FULL sources. **Neon 181 MB -> 132 MB.** Check: the 2,800 companies with no company citation
    are exactly the 2,800 `is_inferred` placeholders (a brand standing in for its owner until a source names one; never cited,
    same count on the backup branch), so every real company (1,834) keeps a traceable source. Next: Open Prices round 2.
41. **Final pass** (2026-12-09 00:48 UTC). Open Prices round 2 (run #52): 17,675 matched, 875 new rows -> 7,000 prices on
    2,364 products in 35 countries, 88.4% with price per kg/L. Backup `backup-before-final-cleanup-2026-12-09`
    (br-nameless-glade-big7m0o2), then each step dry-run first: dupes merged 1 company, 1 brand, 17 flavours (all `&` / `and`
    spellings; review/auto_merged.csv), 7,532 near-dupes left for review; junk deleted 190 unverified flavours with no products;
    quality rescored 29,351 texts (604 flagged, 2.1%); price-units had nothing left to fill. Neon 134 MB.
    review/COVERAGE.md regenerated; `export:open` wrote 40,246 of 41,020 products (the rest are only on proprietary sources),
    every exported source row CC0 / ODbL / public-domain (204 MB as CSV+JSON+Parquet); `npm test` green; endpoint checks
    18/18 against a local server on Neon. The Vercel preview built (status success) but is behind Vercel login.
42. **PR opened:** https://github.com/saibharathnannur-hub/ice_web_scoop/pull/2 (feature/global-dataset -> main; not merged).
43. **OFF nutrition gap found (2026-12-09).** Only 22.7% of OFF products had nutrition (France 0.3%): the 2026 export leaves
    `nutriments{}` empty and keeps label values in `nutrition.input_sets[]`. The adapter now reads the declared, as-sold set
    per 100 g / 100 ml (skipping `estimate` sets computed from ingredients). Stored rows only change after a re-pass over
    the export (from the local copy; not yet run, Sai to decide).
44. **Sai (2026-12-09):** run the nutrition re-pass now; skip the Vercel bypass secret; release zip ships CSV + Parquet,
    JSON gzipped. Done: backup `backup-before-nutrition-repass-2026-12-09` (br-odd-glade-bifkq139); backfill checkpoint reset to
    `{mode:"full"}` and re-run from the local export (~1.6 products/s, ~5 h). Baseline before: 3,537 OFF + 14,061 USDA nutrition
    rows. Export now writes `<table>.json.gz` (gzip -9, streamed) instead of `.json`; `dist/` and `.data/` are gitignored and
    no tracked file or branch-history blob is over 1 MB (largest data file: review/near_dupes.csv, 669 KB).
45. **India / Asia push (Sai, 2026-12-09; deadline 11 Dec ~22:00 IST).** Baseline before (brands by home country, "with
    flavours" = at least one product with a flavour): India 65 brands, 48 with flavours (73.8%), 22 with a website;
    Asia (India, Japan, South Korea, China, Singapore, Thailand, Indonesia, Malaysia, Philippines, Vietnam, UAE, Saudi
    Arabia) 138 brands, 103 with flavours (74.6%). Zomato cache: 1 entry. Non-open sources are stored as `proprietary`
    (shown on the site, never exported).
46. **Nutrition re-pass done (2026-12-09 16:30 UTC).** The crawler re-pass ran at ~1.5 products/s (~19 h), so I stopped it at
    row 225k and wrote `scripts/off-nutrition.js`: streams the local export through the same ice-cream filter and upserts
    only `nutrition`, never overwriting a USDA or brand-site row. Backup: `backup-before-nutrition-repass-2026-12-09`
    (br-odd-glade-bifkq139). Dry run: 25,233 stored products matched → insert 18,458, update 3,890, keep 2,885. Applied:
    **inserted 18,269, updated 4,079** (small drift from the backfill rows written in between). Backfill checkpoint set to
    `{mode:"done", exportDate: 9 Dec}`. Nutrition rows 18,140 → **36,409**; products with nutrition **42.9% → 87.8%**.
    Then regenerated `review/COVERAGE.md` and the open export (gitignored `dist/open-dataset`, 87 MB: CSV + Parquet +
    `.json.gz` for 9 tables + manifest, DATASHEET, ATTRIBUTION, DATA_LICENSE; stale plain `.json` from the old format
    removed). `npm test` all green; `check-endpoints.js` 26/26 against a local server on Neon.

    Nutrition % per country (products sold there; top 25 + Asia):

    | Country | Products | Before | After |
    |---|---|---|---|
    | United States | 18,618 | 88.7% | 94.5% |
    | France | 8,628 | 0.3% | 94.2% |
    | Italy | 2,816 | 0.5% | 96.0% |
    | Germany | 2,600 | 0.2% | 91.7% |
    | Spain | 1,817 | 0.5% | 94.3% |
    | United Kingdom | 1,070 | 0.3% | 75.3% |
    | Switzerland | 817 | 0.0% | 93.8% |
    | Canada | 752 | 0.4% | 26.5% |
    | Belgium | 561 | 0.2% | 93.2% |
    | Netherlands | 442 | 27.6% | 89.4% |
    | Australia | 435 | 41.4% | 66.7% |
    | Norway | 289 | 18.7% | 94.8% |
    | Poland | 278 | 0.0% | 89.6% |
    | Sweden | 245 | 0.8% | 88.6% |
    | Finland | 229 | 26.6% | 89.1% |
    | India | 223 | 18.8% | 60.1% |
    | Ireland | 211 | 0.0% | 82.0% |
    | Portugal | 204 | 0.0% | 84.3% |
    | Austria | 197 | 0.5% | 84.8% |
    | Czech Republic | 172 | 17.4% | 86.6% |
    | New Zealand | 133 | 49.6% | 66.2% |
    | Mexico | 116 | 11.2% | 46.6% |
    | Brazil | 111 | 0.0% | 42.3% |
    | Japan | 59 | 20.3% | 55.9% |
    | Thailand | 44 | 61.4% | 77.3% |
    | (unknown country) | 1,327 | 5.5% | 5.4% |

    Remaining gaps are products whose OFF page has no label values at all (Canada, Brazil, Mexico) and brand-site rows.
47. **India / Asia report (step 5, 2026-12-09 16:34 UTC).** After seeds (#54/#56/#57: 29 new Indian brands, segments,
    cities, Mixue/Marunaga alias merges), site checks (India 39/54, Asia 40/58 verified) and `brandsites-asia` (#55: 447
    found, 703 new rows). Tavily discovery and Gemini menus are ready but waiting on keys (NEEDS SAI).

    | | Before (brands / with flavours) | After |
    |---|---|---|
    | India | 65 / 48 (73.8%) | **78 / 54 (69.2%)** |
    | Asia, 12 countries | 138 / 103 (74.6%) | 181 / 117 (64.6%) |
    | Asia incl. HK, Taiwan, Sri Lanka, Pakistan | – | 196 / 128 (65.3%) |

    The % fell because the 29 new seed brands start without flavours; the count with flavours rose. Per country:
    Japan 22/15, Singapore 14/12, Philippines 13/9, Thailand 10/5, South Korea 9/3, China 8/2, UAE 7/4, Taiwan 6/4,
    Vietnam 6/3, Saudi Arabia 6/6, Indonesia 6/2, Hong Kong 5/5, Sri Lanka 3/2, Malaysia 2/2, Pakistan 1/0.

    Top 30 Indian brands by flavours: Amul 47 · Frozen Bottle 39 · Nandini 31 · 1.5 Degree 30 · Papacream 30 · NOTO 29 ·
    The Brooklyn Creamery 21 · Kwality Wall's 21 · Natural Ice Cream 21 · Parsi Dairy Farm 19 · Gokul 19 · Cream Bell 14 ·
    Apsara 12 · Arun 11 · Havmor 11 · Gelato Vinto 11 · Vadilal 11 · Hangyo 8 · Dairy Day 6 · MilkyMist 6 · Nic 5 ·
    Dinshaw 5 · Get-A-Way 4 · Go Zero 4 · Huber&Holly 4 · Mother Dairy 3 · Mercely's 3 · Masqati 3 · Minus Thirty 3 ·
    Heritage 3 (full table with segment and sources: `node scripts/asia-report.js`).

    Indian brands still without flavours (24), added as blank rows to `review/india_seed_flavours.csv` for hand-filling
    (then `npm run db:import-flavours`): Aavin, Amul kulfi, Bachelorr's, Cammery, Corner House, Cream Centre, Cream Stone,
    Dodla, Frenchdairy, Gelato Italiano, Giani's, Hatsun, Ibaco, K Rustom, Karnataka Milk Federation, Kuremal Mohan Lal
    Kulfi, Magic Pops, Milma, Natturz Bio Kontrol, Nirula's, Pabrai's, Rollick, Sudha, Verka. Most have no crawlable menu
    (no site, robots block, or app-only); Gemini menus will cover those with a site once the key is in.
48. **Keys in; discovery, news brands and menus started (2026-12-09 ~17:20 UTC).** Spend caps unchanged (Tavily 60/day,
    900/month: free tier is 1,000/month; Gemini 200/day, 4,000/month).
    - **Tavily discovery, India:** 50 searches (12 cities × 4 + 2 national) → Gemini read the results →
      `review/discovered_brands_india.csv`: 123 brands named, 85 not stored. Before storing I added two guards:
      name variants fold into one (`collapseVariants`: "Snowberry Artisanal Desserts" → Snowberry; generic first words
      like "Famous" never fold), and a stored brand that the new name extends counts as known ("Dodla Dairy" → Dodla).
      Store rule: a checked website, or named in 2+ results. **14 new Indian brands stored** (source `discovery`,
      proprietary): Snowberry, Bombay Kulfi, Jal Mahal, 51 Rainbow, Amadora, Frozen Fun, Narulas, Naturelo, Pandit
      Kulfi, Scuzo, Sprinkle Sundaes, Chennai Kulfi, Gelateria Ciacco, Panna Lal Kulfi Wala. The other 71 (single
      mention, no site) stay in the CSV for review.
    - **Tavily discovery, Asia:** 10 of 22 searches done (day cap reached); the rest after 00:00 UTC. Review only.
    - **News-feed brands (`scripts/news-brands.js`, new):** 19 Google News RSS feeds (8 India: launches, new parlours,
      funding, expansion, kulfi, gelato, D2C, homegrown; 11 Asian countries) → Gemini lists the brands they name →
      `review/news_brands.csv` (review only, nothing stored). First pass: 14 brands, 1 new; most batches hit Gemini 503.
    - **Menus (`scripts/menus-gemini.js`):** 51 Indian/Asian brands with a site and under 3 flavours queued. Gemini busy
      errors no longer mark a brand as read (it would have been skipped for 30 days); 3 busy in a row stops the pass.
    - Overnight loop `.data/tmp/night-gemini.sh`: every 20 min for 6 h runs menus → news brands → Asia discovery; all
      cached and capped. Usage so far today: Tavily 60, Gemini 39.
    - Pass 1 (17:31 UTC): 12 sites read, 58 products stored: Giani's 16, Corner House 6, Kuremal Mohan Lal Kulfi 36.
      0 products from a single page (JavaScript-only or no menu on the site): Cream Stone, Milma, Ibaco, Hatsun, Verka,
      Sudha, Dodla, Bombay Kulfi, Chennai Kulfi; these are left for `review/india_seed_flavours.csv` (a rendered fetch
      through Apify could read them, but that needs its own cap first). Network errors (DNS, timeouts) are now
      retried instead of being marked as read (Nirula's). News brands: 21 named, 5 not stored. Gemini 128/200 today:
      each fallback model try counts, so busy periods burn the cap faster.
49. **Status report (2026-12-09 17:52 UTC, `node scripts/asia-report.js`).** India **92 brands / 57 with flavours
    (62.0%)**, was 65 / 48 (73.8%) at the start of the push; 12 focus Asian countries 195 / 120 (61.5%), was 138 / 103
    (74.6%); with Hong Kong, Taiwan, Sri Lanka and Pakistan 210 / 131. The share is lower because 43 new brands (29 seeds,
    14 discovered) start blank; the number with flavours rose by 17 in Asia, 9 in India. New in the Indian top 30:
    Kuremal Mohan Lal Kulfi 36 (#3), Giani's 16, Corner House 6 (Gemini menus). 35 Indian brands still blank, all now
    in `review/india_seed_flavours.csv` (14 more added). API use 9 Dec: Tavily 60 / 60 per day (900/month cap),
    Gemini 128 / 200 per day (4,000/month cap). Nutrition unchanged since decision 46 (87.8% of products).
50. **Menus: non-LLM extraction first, Gemini only for the rest (Sai, 2026-12-09 ~18:30 UTC).** New `src/menuExtract.js`
    reads, without any model: the Shopify catalogue, schema.org Product/ProductGroup in JSON-LD, menu tables and price
    lines ("Rajbhog 500 ml ₹ 180", "Mango S$6.50"; 20 currency marks, local currency by brand country), and product-page
    headings. Guards: a price line or heading counts only if its name is a known flavour (a family matches) and the page
    or line says ice cream (multilingual: kem, アイス, 아이스, 冰淇淋, ไอศกรีม, آيس كريم …); JSON-LD products need an
    ice-cream word/category or a known flavour; drinks, lassi, curd, cheese, yogurt, toppings, gift cards are out.
    `menus-gemini.js` stores a site's non-LLM result when it gives 3+ flavours and sends only the rest to Gemini, now
    with `EXTRACT_MODELS` = flash-lite first, then flash-latest, then 3.5-flash (was 3.5-flash first: most calls went
    to the busiest model and every fallback try counted against the cap). When Gemini is busy 3 times in a row or the
    daily cap is reached, the run carries on with non-LLM reads instead of stopping. Network blips are retried;
    a domain that doesn't resolve is recorded. First run (Gemini cap already used for 9 Dec): Seventeen Ice 4,
    Arce Dairy 3 stored without a model. Aavin and Vinamilk were stored too but wrongly (a dairy price list: drinks and
    sweets; Vinamilk's JSON-LD: milk and yogurt); I removed those 13 products, their 13 citations and 12 flavours that
    only they used, then added the guards above and a test for them; both now wait for Gemini. The night loop was
    restarted for 12 h (36 passes) so it continues after the Gemini day resets at 00:00 UTC. Until then each pass
    skipped crawling (cap used up: re-reading the queued sites would only load their servers).
51. **After the Gemini reset (2026-12-10 00:04 UTC, night loop pass 16).** Menus: all 26 queued sites read with
    **26 Gemini calls** (flash-lite answered every one, no fallbacks), **431 product rows** stored: Aavin 36 (now real
    ice cream: tubs, bowls, cones with INR prices), Gelateria Ciacco 34, Polar Bear 56, Campina 51, Glico 48, Baskin
    Robbins Middle East 23, Marunaga 22, Kem Tràng Tiền 14, Lotte Wellfood 13 … 0 from Ediya Coffee, Palazzo, Al Nukha
    Roastery, Banhngot, Megmilk Snow Brand, Farm Chokchai, Glico Wings, il Tempo del Gelato, Sebastian's, Carmen's Best
    (menus not on the site, or not ice cream sellers). News brands: 19 feeds, 435 headlines, 43 brands named, 8 not
    stored (`review/news_brands.csv`). Asia discovery: the last 12 searches ran → 117 brands named, 79 not stored;
    5 passed the store rule and were stored (source `discovery`): Goofoo (Hanoi), Bellany (Vietnam), Cremeria Opera and
    Gelatocraft (Dubai), Gelamor (Saudi Arabia); they join the menu queue. API use 10 Dec so far: Tavily 12 / 60,
    Gemini 50 / 200.

    | Brands by home country | Start of push | 9 Dec 17:52 | Now |
    |---|---|---|---|
    | India | 65 / 48 | 92 / 57 | **92 / 62 (67.4%)** |
    | Asia, 12 focus countries | 138 / 103 | 195 / 120 | **200 / 132 (66.0%)** |
    | All Asian countries | – | 210 / 131 | 215 / 143 (66.5%) |

    30 Indian brands still blank (all in `review/india_seed_flavours.csv`); 18 of them have no website.
52. **Data trust audit (Sai, 2026-12-10).** Took backup branch `backup-before-trust-audit-2026-12-10` first, then
    dry-ran each step before applying it. Migration `0005_data_trust`.

    - **Provenance.** Products now record their extraction method: api 40,256, structured 1,212 (10 of them were
      live-scan rows read without a model), llm 582. Flavours, ingredient rows, nutrition and prices record theirs too.
    - **Grounding.** I re-fetched every model-read row's pages (`scripts/audit-grounding.js`).
      - 443 of 582 rows grounded (76.1%). The other 139 are now `unverified` and hidden, along with 77 flavours whose
        only products those were. Per brand: `review/grounding_report.csv`; per row, with evidence:
        `review/grounding_rows.csv`.
      - Biggest failures: Nandini 0/62 (the source was a Zomato page that no longer loads) and Bellany 13/63 (the
        menu shows name and price, but the 3 L size came from the About page). Gemini-read rows saved from now on are
        grounded at save time (`saveScan`).
    - **Plausibility.**
      - Nutrition: 1,480 of 36,409 rows flagged (kcal_mismatch 1,417).
      - Products: 1,172 flagged. Estimated % over 100: 713; declared % over 100: 427; size_invalid: 27;
        price_out_of_range: 6.
      - Prices: 44 flagged.
      - Discovery: 18 discovered brands fail "checked site AND 2+ mentions" and are hidden (see NEEDS SAI).
        `discover-brands.js` now stores new brands only when they pass both.
    - **Confidence.** Products: high 39,739, medium 2,145, low 166.
    - **Open export.** It now drops llm, unverified and proprietary-written products, adds
      `extraction` / `quality_flags` / `confidence` columns, and writes a high-confidence-only set
      (`dist/open-dataset-high`). Estimated % rows are never high. Tests: `test/export.mjs`, `test/trust.mjs`.
    - **Merges.** `review/merge_audit.csv` lists the 100 lowest-similarity merges. `scripts/undo-merge.js` undoes a
      merge: exactly for merges from now on (merge_log.moved), best-effort for older ones.
    - **Random audit** (50 rows per source, re-fetched and compared field by field; field accuracy):
      - Open Food Facts 99.7%, USDA 100%, Open Prices 100%.
      - Wikidata 93.9%. Mostly owner-company citations counted as name misses, plus 1 possible wrong match (Peters).
      - Brand sites 99.0%.
      - LLM menus 92.3%. The rows still visible were 42/44 right; the hidden ones failed again.
      - Files: `review/audit_accuracy.csv`, and `review/audit_sample.csv` (20 rows marked for a hand spot-check).
53. **Sai's review decisions applied (2026-12-10 ~12:45 UTC).**
    - E: deleted the 3 oldest backup branches (`backup-before-cleanup-2026-12-07`,
      `backup-before-global-dataset-2026-12-08`, `backup-before-quality-2026-12-08`). Then took
      `backup-before-review-fixes-2026-12-10` (br-late-band-bi15i5xr).
    - A: undid merges 3700 (brand Gelato Bolo, now its own brand 4744), 2816 (Blackberry out of Black Cherry; 1
      product moved) and 3812 (Pumpkin Spice out of Pumpkin Pie; 3 products moved). All were dry-run first. Merge
      3699 (company Gelato Boy / Bolo) was marked undone without changes: that company row was later folded into
      the real owner, Fior di Latte, Inc., which owns both brands.
    - B: shown again: Gelateria Ciacco, Bellany, Panna Lal Kulfi Wala, Gelamor, Cremeria Opera. Chennai Kulfi stays
      hidden (no products, so no grounded menu).
    - C: Wikidata Q71417557 and its source moved from Peters Ice Cream (552) to a new company, Peters Creamery
      (5397). The pair is logged as kept apart.
    - D: VACUUM FULL on products and product_ingredients. **Neon 247 → 148 MB.**
    - Pre-deploy checks:
      - `npm test`: all 8 stages pass.
      - Neon's 6 applied migrations hash-match `drizzle/0000–0005`, so no migration is needed at deploy.
      - `check-endpoints.js` passes 26/26 against a local server on Neon.
    - Live search with no stored match:
      - Brand "Hokey Pokey": Tavily found hokeypokey.in. The Gemini scan read 5 flavours with INR prices, all 5
        grounded at save time. A DB lookup then finds the brand.
      - Flavour: on a miss, the Open Prices fallback fires ("feve tonka", "sesame noir": searched, nothing exists).
        It returns products when they exist ("pistache", forced online: 299 found). Open Prices products already
        come from Open Food Facts, so a stored miss that Open Prices can fill is rare.

54. **Compare integrity audit (PR #3, 2026-12-11).** Took backup branch `backup-before-compare-audit-2026-12-11`
    (br-mute-hat-bi2m4lpa) before any data change. Every bulk fix was dry-run first.
    - Migration 0006: `prices.price` changed to numeric(12,4), because 2-decimal storage had rounded 2.205 to 2.21.
      Re-stored Open Prices 199800 and 200490.
    - USDA: 1,240 nutrition values on 450 products set to the FDC API values, replacing the release's 1-decimal rounding.
    - Open Food Facts: 91 corrections against re-fetched product pages, covering nutrition, countries and 2
      refreshed labels. Product 73158 is hidden (status unverified): its only source was the OFF home page.
    - Golden set (`scripts/verify-compare.js`, 10 items): before the audit, 223/736 cells and 4,705 source values
      mismatched. After it, 0/702 cells and 0 source values mismatch; 341 values can't be checked (bot-check
      pages, pages without a table). Results are in `review/compare_verification.csv`.

## Checkpoints

### Hour ~2 (2026-12-08 ~19:00 UTC)
- Small fixes: dates done; ingredient quality score done (UI flag next); few-products notice next.
- Schema migration 0003 applied to Neon; adapters for USDA, Open Prices, OFF JSONL written and tested (PGlite, mocked HTTP).
- Crawling on Neon: seeds ✓, Wikidata ✓, OFF backfill ⏳, USDA ⏳. Neon: 86 MB before the crawl.

### Hour ~4 (2026-12-08 17:40 UTC)
- Small fixes all done: dates, garbled-ingredient flag (scored on Neon), "Only N products found in open sources" + "Search online".
- Features done: `/api/flavour` + "Search by flavour" tab, DB-first brand/flavour search with cached online fallback,
  brand pages with ranked ingredients (declared vs ≈estimated %), nutrition per 100 g, prices with price per kg/L.
- Tests: full `npm test` passes, including the new zero-external-calls test.
- Crawling: OFF backfill ⏳ (~930 new), USDA ⏳ (~2.6k new). Neon 107 MB, 22.9k products, 35k ingredient rows, 2.4k nutrition.
- Next: Open Prices after the backfill; open export + LICENSE/DATASHEET; monthly release Action.

## Watch log

Automatic 30-minute crawl checks while Sai is away (state, checkpoint position and age, last log line).
- 2026-12-08 18:04 UTC · Neon 121 MB · products 26,739, nutrition 6,171, prices 5,893, ingredient rows 92,963 · openfoodfacts-backfill ok (row 174999, cp 6m ago; 4242 found, 4933 new, 0 skipped, 0 errors (working)) · usda ok (line 79999, cp 2m ago; 309 found, 76 new, 0 skipped, 0 errors (working)) · openprices ok (categories p49, cp 0m ago; 5094 found, 1116 new, 0 skipped, 0 errors (working))
- 2026-12-08 18:17 UTC · Neon 124 MB · products 27,463, nutrition 6,965, prices 5,893, ingredient rows 106,743 · openfoodfacts-backfill ok (row 249999, cp 1m ago; 4508 found, 4979 new, 0 skipped, 0 errors (row 2,50,000)) · usda between attempts (line 119999, cp 1m ago; === ended: [usda] run #34 partial: 495 found, 245 new rows, ) · openprices ok (list p21, cp 0m ago; 10307 found, 1116 new, 0 skipped, 0 errors (product list pag)
- 2026-12-08 18:47 UTC · Neon 136 MB · products 30,858, nutrition 10,368, prices 6,007, ingredient rows 175,601 · openfoodfacts-backfill ok (row 349999, cp 2m ago; 6017 found, 5171 new, 0 skipped, 0 errors (working)) · usda ok (line 279999, cp 1m ago; 4040 found, 5592 new, 0 skipped, 0 errors (working)) · openprices ok (barcodes p?, cp 0m ago; 287 found, 114 new, 0 skipped, 0 errors (barcodes 22,320/69,)
- 2026-12-08 19:17 UTC · Neon 147 MB · products 34,349, nutrition 14,078, prices 6,125, ingredient rows 241,187 · openfoodfacts-backfill ok (row 474999, cp 5m ago; 7153 found, 5318 new, 0 skipped, 0 errors (working)) · usda ok (line 359999, cp 2m ago; 8090 found, 11170 new, 0 skipped, 0 errors (working)) · openprices finished (done p?, cp 14m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 19:47 UTC · Neon 152 MB · products 35,469, nutrition 15,346, prices 6,125, ingredient rows 265,741 · openfoodfacts-backfill STALLED 24m (row 524999, cp 24m ago; Resuming the export at row 5,24,999.) · usda finished (done, cp 20m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 44m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
  - 19:50 UTC: the STALLED flag above was the restart's skip phase, not a hang: resuming re-downloads the export up to
    row 525k (~1.7 GB gz) at ~0.6 MB/s (~45 min), with the crawler idle on the network (46 s CPU in 20 min). Left running;
    the stall threshold for the backfill is now 75 min. Lesson: avoid restarting the backfill (each restart re-streams).
- 2026-12-08 20:17 UTC · Neon 153 MB · products 35,502, nutrition 15,358, prices 6,125, ingredient rows 270,083 · openfoodfacts-backfill ok (row 574999, cp 1m ago; 588 found, 95 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 50m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 74m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
  - 20:17 UTC: backfill past the skip and writing again; new OFF citations in the last 15 min: 590 product, 1 company,
    0 brand / flavour (step 1 confirmed working).
- 2026-12-08 20:47 UTC · Neon 159 MB · products 36,271, nutrition 15,707, prices 6,125, ingredient rows 308,456 · openfoodfacts-backfill ok (row 1224999, cp 1m ago; 4524 found, 1366 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 80m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 104m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 21:17 UTC · Neon 164 MB · products 37,141, nutrition 16,096, prices 6,125, ingredient rows 339,432 · openfoodfacts-backfill ok (row 1799999, cp 0m ago; 8865 found, 2934 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 110m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 134m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 21:47 UTC · Neon 169 MB · products 38,478, nutrition 16,602, prices 6,125, ingredient rows 363,754 · openfoodfacts-backfill ok (row 2599999, cp 0m ago; 13286 found, 5279 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 140m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 164m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 22:17 UTC · Neon 174 MB · products 39,506, nutrition 17,115, prices 6,125, ingredient rows 399,446 · openfoodfacts-backfill ok (row 3349999, cp 1m ago; 17443 found, 7256 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 170m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 194m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 22:47 UTC · Neon 178 MB · products 40,627, nutrition 17,573, prices 6,125, ingredient rows 426,060 · openfoodfacts-backfill ok (row 4149999, cp 8m ago; Download dropped at row 41,51,723 (ECONNRESET); reconnecting) · usda finished (done, cp 200m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 224m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 23:11 UTC · Neon 178 MB · products 40,627, nutrition 17,573, prices 6,125, ingredient rows 426,060 · openfoodfacts-backfill ok (row 4149999, cp 32m ago; Resuming the export at row 41,49,999.) · usda finished (done, cp 224m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 249m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 23:17 UTC · Neon 178 MB · products 40,679, nutrition 17,593, prices 6,125, ingredient rows 427,271 · openfoodfacts-backfill ok (row 4199999, cp 0m ago; 157 found, 103 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 230m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 254m ago; === ended: [openprices] run #48 ok: 1867 found, 232 new rows)
- 2026-12-08 23:30 UTC · Neon 132 MB · products 41,020, nutrition 17,598, prices 6,125, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 2m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 243m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices STALLED 268m (done p?, cp 268m ago; 0 found, 0 new, 0 skipped, 0 errors (en:frozen-desserts page)
- 2026-12-08 23:47 UTC · Neon 132 MB · products 41,020, nutrition 17,598, prices 6,701, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 18m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 260m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices ok (categories p63, cp 0m ago; 5372 found, 571 new, 0 skipped, 0 errors (working))
- 2026-12-09 00:17 UTC · Neon 132 MB · products 41,020, nutrition 17,598, prices 6,862, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 48m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 290m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices ok (categories p45, cp 0m ago; 14730 found, 737 new, 0 skipped, 0 errors (working))
- 2026-12-09 00:47 UTC · Neon 132 MB · products 41,020, nutrition 17,598, prices 7,000, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 78m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 320m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices ok (barcodes after 896767001219, cp 0m ago; 17662 found, 875 new, 0 skipped, 0 errors (barcodes 94,240/9)
- 2026-12-09 00:49 UTC · Neon 134 MB · products 41,020, nutrition 17,598, prices 7,000, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 81m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 322m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 3m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 01:17 UTC · Neon 134 MB · products 41,020, nutrition 17,598, prices 7,000, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 108m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 350m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 30m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 01:47 UTC · Neon 134 MB · products 41,020, nutrition 17,598, prices 7,000, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 138m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 380m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 60m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 15:15 UTC · Neon 134 MB · products 41,020, nutrition 17,598, prices 7,000, ingredient rows 440,793 · openfoodfacts-backfill finished (done, cp 947m ago; === ended: [openfoodfacts-backfill] run #51 ok: 1674 found, ) · usda finished (done, cp 1188m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 868m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 15:31 UTC · Neon 135 MB · products 41,020, nutrition 17,646, prices 7,000, ingredient rows 440,791 · openfoodfacts-backfill ok (row 49999, cp 3m ago; 783 found, 11 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1203m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 884m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 16:08 UTC · Neon 137 MB · products 41,161, nutrition 17,915, prices 7,000, ingredient rows 440,791 · openfoodfacts-backfill ok (row 174999, cp 6m ago; 4252 found, 42 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1241m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 922m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 16:22 UTC · Neon 138 MB · products 41,450, nutrition 18,140, prices 7,000, ingredient rows 440,791 · openfoodfacts-backfill finished (done, cp 6m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1255m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 936m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 16:47 UTC · Neon 140 MB · products 41,450, nutrition 36,409, prices 7,000, ingredient rows 440,791 · openfoodfacts-backfill finished (done, cp 30m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1280m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 960m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 17:32 UTC · Neon 141 MB · products 41,521, nutrition 36,409, prices 7,000, ingredient rows 440,791 · openfoodfacts-backfill finished (done, cp 75m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1325m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1005m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 17:47 UTC · Neon 141 MB · products 41,579, nutrition 36,409, prices 7,000, ingredient rows 440,867 · openfoodfacts-backfill finished (done, cp 90m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1340m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1020m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 18:17 UTC · Neon 141 MB · products 41,599, nutrition 36,409, prices 7,000, ingredient rows 440,868 · openfoodfacts-backfill finished (done, cp 120m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1370m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1050m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 18:54 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 158m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1407m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1087m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 19:17 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 180m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1430m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1110m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 19:47 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 210m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1460m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1140m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 20:17 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 240m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1490m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1170m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 20:47 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 270m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1520m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1200m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 21:17 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 300m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1550m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1230m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 21:47 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 330m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1580m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1260m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 22:17 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 360m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1610m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1290m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 22:47 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 390m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1640m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1320m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 23:17 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 420m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1670m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1350m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-09 23:47 UTC · Neon 141 MB · products 41,631, nutrition 36,409, prices 7,000, ingredient rows 440,924 · openfoodfacts-backfill finished (done, cp 450m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1700m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1380m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 00:17 UTC · Neon 142 MB · products 41,974, nutrition 36,409, prices 7,000, ingredient rows 441,567 · openfoodfacts-backfill finished (done, cp 480m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1730m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1410m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 00:47 UTC · Neon 142 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 510m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1760m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1440m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 01:17 UTC · Neon 142 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 540m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 1790m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1470m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 08:03 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 947m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2196m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1876m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 08:17 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 960m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2210m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1890m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 08:47 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 990m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2240m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1920m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 09:17 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1020m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2270m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1950m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 09:47 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1050m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2300m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 1980m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 10:17 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1080m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2330m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 2010m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 10:47 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1110m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2360m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 2040m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 11:17 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1140m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2390m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 2070m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 11:47 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1170m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2420m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 2100m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
- 2026-12-10 12:17 UTC · Neon 247 MB · products 42,050, nutrition 36,409, prices 7,000, ingredient rows 441,572 · openfoodfacts-backfill finished (done, cp 1200m ago; 4502 found, 45 new, 0 skipped, 0 errors (working)) · usda finished (done, cp 2450m ago; === ended: [usda] run #36 ok: 9649 found, 13022 new rows, 0 ) · openprices finished (done p?, cp 2130m ago; === ended: [openprices] run #52 ok: 17675 found, 875 new row)
