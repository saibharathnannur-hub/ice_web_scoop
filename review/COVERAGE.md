# Dataset coverage report

Generated 2026-12-09 00:48 UTC from Neon (production branch). Database size: 134 MB.

## Totals

| Companies | Brands | Flavours | Products | Ingredient rows | Distinct ingredients | Nutrition rows | Prices | Source rows |
|---|---|---|---|---|---|---|---|---|
| 4,633 | 4,645 | 21,830 | 41,020 | 440,793 | 39,057 | 17,598 | 7,000 | 50,319 |

## How complete are the products?

Share of products with each fact. "Ingr. %" = at least one ingredient with a percentage (declared or estimated); "Declared %" = a percentage printed on the pack. "Price" includes brand-site prices; 5.8% have an openly licensed price. 2.1% of ingredient texts are flagged as probably garbled.

| Products | Ingredients | Ingr. % | Declared % | Nutrition | Price | Quantity | Barcode |
|---|---|---|---|---|---|---|---|
| 41,020 | 71.6% | 43.4% | 23.0% | 42.9% | 6.9% | 64.5% | 98.2% |

### By source (a product counts once for each source that saw it)

| Source | Licence | Products | Ingredients | Ingr. % | Declared % | Nutrition | Price | Quantity | Barcode |
|---|---|---|---|---|---|---|---|---|---|
| openfoodfacts | ODbL-1.0 | 29,224 | 62.7% | 59.9% | 31.3% | 22.7% | 7.0% | 55.0% | 100.0% |
| usda | public-domain | 14,141 | 100.0% | 19.1% | 2.3% | 99.6% | 4.3% | 93.5% | 100.0% |
| openprices | ODbL-1.0 | 2,376 | 88.3% | 68.8% | 44.8% | 29.9% | 99.5% | 81.6% | 100.0% |
| brandsites | proprietary | 712 | 0.0% | 0.0% | 0.0% | 0.0% | 67.6% | 0.0% | 3.9% |
| live-scan | proprietary | 62 | 12.9% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |

### Rows per source

| Source | Licence | Company rows | Brand rows | Product rows | All rows |
|---|---|---|---|---|---|
| openfoodfacts | ODbL-1.0 | 618 | 0 | 29,224 | 29,842 |
| usda | public-domain | 759 | 0 | 14,141 | 14,900 |
| openprices | ODbL-1.0 | 0 | 0 | 2,376 | 2,376 |
| brandsites | proprietary | 0 | 221 | 752 | 1,688 |
| wikidata | CC0-1.0 | 917 | 297 | 0 | 1,214 |
| wikipedia | CC-BY-SA-4.0 | 0 | 167 | 0 | 167 |
| live-scan | proprietary | 0 | 1 | 62 | 93 |
| seeds | CC0-1.0 | 15 | 23 | 0 | 38 |
| company-site | proprietary | 1 | 0 | 0 | 1 |

### Prices per source

| Source | Licence | Prices | Products | Countries | With price per kg/L |
|---|---|---|---|---|---|
| openprices | ODbL-1.0 | 7,000 | 2,364 | 35 | 88.4% |

## By country (where products are sold; top 40)

| Country | Products | Ingredients | Ingr. % | Declared % | Nutrition | Price | Quantity | Barcode |
|---|---|---|---|---|---|---|---|---|
| United States | 18,618 | 94.1% | 32.8% | 2.2% | 88.7% | 4.8% | 74.9% | 100.0% |
| France | 8,628 | 63.5% | 63.1% | 53.8% | 0.3% | 12.0% | 64.3% | 100.0% |
| Italy | 2,816 | 22.3% | 21.9% | 19.3% | 0.5% | 2.4% | 41.3% | 100.0% |
| Germany | 2,600 | 78.1% | 77.4% | 64.2% | 0.2% | 10.5% | 79.0% | 100.0% |
| Spain | 1,817 | 43.2% | 42.2% | 33.5% | 0.5% | 5.9% | 48.8% | 100.0% |
| United Kingdom | 1,070 | 56.2% | 55.6% | 40.0% | 0.3% | 4.6% | 39.8% | 100.0% |
| (unknown) | 897 | 8.1% | 7.2% | 2.8% | 5.5% | 53.7% | 6.4% | 16.8% |
| Switzerland | 817 | 61.4% | 60.6% | 50.3% | 0.0% | 5.6% | 65.9% | 100.0% |
| Canada | 752 | 56.3% | 56.0% | 0.8% | 0.4% | 0.7% | 54.1% | 100.0% |
| Belgium | 561 | 59.0% | 57.2% | 40.5% | 0.2% | 8.0% | 61.0% | 100.0% |
| Netherlands | 442 | 73.1% | 70.4% | 52.7% | 27.6% | 15.6% | 63.8% | 100.0% |
| Australia | 435 | 49.7% | 48.3% | 27.1% | 41.4% | 3.4% | 37.0% | 100.0% |
| Norway | 289 | 90.3% | 90.0% | 68.9% | 18.7% | 28.4% | 83.7% | 100.0% |
| Poland | 278 | 65.5% | 64.0% | 54.3% | 0.0% | 9.0% | 66.9% | 100.0% |
| Sweden | 245 | 77.1% | 76.3% | 52.7% | 0.8% | 22.4% | 82.9% | 100.0% |
| Finland | 229 | 63.3% | 62.0% | 37.6% | 26.6% | 13.1% | 66.4% | 100.0% |
| India | 223 | 74.0% | 74.0% | 48.4% | 18.8% | 4.0% | 60.5% | 100.0% |
| Ireland | 211 | 49.3% | 48.3% | 33.6% | 0.0% | 3.8% | 43.1% | 100.0% |
| Portugal | 204 | 69.1% | 68.1% | 52.9% | 0.0% | 1.5% | 64.7% | 100.0% |
| Austria | 197 | 80.7% | 79.2% | 62.4% | 0.5% | 18.8% | 79.7% | 100.0% |
| Czech Republic | 172 | 72.1% | 70.3% | 64.0% | 17.4% | 1.2% | 82.6% | 100.0% |
| New Zealand | 133 | 57.9% | 40.6% | 25.6% | 49.6% | 1.5% | 72.2% | 100.0% |
| Romania | 122 | 67.2% | 63.9% | 45.9% | 17.2% | 10.7% | 68.9% | 100.0% |
| Mexico | 116 | 85.3% | 82.8% | 40.5% | 11.2% | 6.0% | 81.9% | 100.0% |
| Bulgaria | 112 | 70.5% | 67.0% | 50.0% | 16.1% | 5.4% | 64.3% | 100.0% |
| Brazil | 111 | 39.6% | 38.7% | 1.8% | 0.0% | 0.0% | 76.6% | 100.0% |
| Denmark | 96 | 49.0% | 47.9% | 34.4% | 27.1% | 9.4% | 43.8% | 100.0% |
| Croatia | 94 | 72.3% | 71.3% | 67.0% | 35.1% | 4.3% | 76.6% | 100.0% |
| Bolivia | 93 | 93.5% | 93.5% | 2.2% | 6.5% | 1.1% | 96.8% | 100.0% |
| Turkey | 83 | 50.6% | 50.6% | 28.9% | 2.4% | 3.6% | 88.0% | 100.0% |
| Ukraine | 81 | 74.1% | 72.8% | 67.9% | 32.1% | 1.2% | 75.3% | 100.0% |
| Greece | 65 | 50.8% | 44.6% | 33.8% | 13.8% | 3.1% | 53.8% | 100.0% |
| Luxembourg | 65 | 36.9% | 35.4% | 29.2% | 52.3% | 4.6% | 40.0% | 100.0% |
| Lithuania | 64 | 34.4% | 34.4% | 26.6% | 29.7% | 0.0% | 42.2% | 100.0% |
| Japan | 59 | 62.7% | 62.7% | 6.8% | 20.3% | 6.8% | 54.2% | 100.0% |
| Morocco | 55 | 61.8% | 61.8% | 18.2% | 14.5% | 1.8% | 61.8% | 100.0% |
| Slovenia | 55 | 54.5% | 52.7% | 43.6% | 30.9% | 0.0% | 56.4% | 100.0% |
| Hungary | 46 | 78.3% | 78.3% | 58.7% | 15.2% | 2.2% | 71.7% | 100.0% |
| Colombia | 46 | 28.3% | 28.3% | 2.2% | 30.4% | 0.0% | 87.0% | 100.0% |
| Thailand | 44 | 70.5% | 70.5% | 52.3% | 61.4% | 0.0% | 81.8% | 100.0% |

Brands per home country (top 25): United States 1,828 · France 583 · Germany 251 · Italy 221 · Spain 172 · United Kingdom 147 · (unknown) 137 · Canada 126 · Australia 83 · Netherlands 73 · Switzerland 70 · India 65 · Brazil 59 · Belgium 43 · Poland 41 · Norway 36 · Ireland 34 · Sweden 34 · Finland 32 · Czech Republic 29 · Romania 28 · New Zealand 28 · Mexico 28 · Denmark 23 · Austria 20

## The 50 biggest brands and their gaps

Biggest = most stored products. A gap means: prices on under 10% of products, nutrition or ingredient percentages on under 30%, ingredient text on under 50%, over 10% garbled text, quantity on under 50%, or no website.

| # | Brand | Country | Products | Ingredients | Ingr. % | Declared % | Nutrition | Price | Quantity | Barcode | Gaps |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Häagen-Dazs | United States | 911 | 65.3% | 46.3% | 18.0% | 32.4% | 13.7% | 56.0% | 99.0% | – |
| 2 | Nestlé | Canada | 766 | 61.6% | 58.2% | 43.5% | 6.8% | 14.0% | 58.1% | 100.0% | nutrition, website |
| 3 | Blue Bunny | United States | 534 | 93.8% | 49.6% | 0.6% | 88.2% | 3.2% | 76.6% | 94.9% | prices |
| 4 | Picard | France | 502 | 74.1% | 74.1% | 72.9% | 0.2% | 5.2% | 83.7% | 100.0% | prices, nutrition, website |
| 5 | Magnum | United States | 459 | 81.3% | 73.9% | 35.3% | 15.3% | 19.6% | 74.5% | 100.0% | nutrition, website |
| 6 | Thiriet | France | 433 | 55.0% | 55.0% | 45.7% | 0.0% | 0.0% | 42.0% | 100.0% | prices, nutrition, quantity, website |
| 7 | Ben & Jerry's | United States | 408 | 87.7% | 67.9% | 33.3% | 40.7% | 20.1% | 81.1% | 100.0% | – |
| 8 | Gelatelli | France | 398 | 58.5% | 55.8% | 47.0% | 5.3% | 2.8% | 51.0% | 100.0% | prices, nutrition, website |
| 9 | Kemps | United States | 382 | 95.5% | 27.5% | 0.8% | 94.2% | 0.0% | 85.9% | 100.0% | prices, ingredient %, website |
| 10 | Erhard | France | 367 | 33.0% | 33.0% | 30.2% | 0.3% | 1.4% | 27.0% | 100.0% | prices, nutrition, ingredients, quantity, website |
| 11 | Carte d’Or | France | 303 | 79.5% | 79.5% | 68.6% | 1.3% | 9.9% | 82.8% | 100.0% | prices, nutrition |
| 12 | U | France | 287 | 95.8% | 95.8% | 93.4% | 0.0% | 9.8% | 95.8% | 100.0% | prices, nutrition, website |
| 13 | Aldi | France | 280 | 63.9% | 63.9% | 53.9% | 2.1% | 2.9% | 59.6% | 100.0% | prices, nutrition, website |
| 14 | Carrefour | France | 275 | 89.1% | 89.1% | 82.2% | 0.4% | 29.1% | 73.8% | 100.0% | nutrition, website |
| 15 | Turkey Hill | United States | 237 | 97.9% | 34.2% | 1.3% | 96.6% | 0.4% | 90.7% | 100.0% | prices, website |
| 16 | Great Value | United States | 223 | 90.1% | 23.3% | 3.6% | 79.8% | 0.4% | 74.9% | 100.0% | prices, ingredient %, website |
| 17 | Signature Select | United States | 222 | 96.8% | 18.9% | 3.6% | 94.6% | 22.5% | 91.0% | 100.0% | ingredient %, website |
| 18 | Sammontana | France | 222 | 26.1% | 24.8% | 23.0% | 1.4% | 0.0% | 32.4% | 100.0% | prices, nutrition, ingredient %, ingredients, quantity, website |
| 19 | Breyers | United States | 214 | 90.7% | 65.4% | 3.3% | 71.0% | 13.6% | 68.7% | 100.0% | – |
| 20 | Kroger | United States | 208 | 88.0% | 47.1% | 4.8% | 82.2% | 0.0% | 77.9% | 100.0% | prices, website |
| 21 | Mucci | France | 206 | 62.6% | 62.1% | 49.5% | 2.9% | 14.6% | 72.3% | 100.0% | nutrition, website |
| 22 | Wegmans | United States | 203 | 81.3% | 18.2% | 0.0% | 82.3% | 0.0% | 74.9% | 100.0% | prices, ingredient %, website |
| 23 | Giant Eagle | United States | 196 | 94.9% | 20.9% | 4.6% | 98.0% | 0.0% | 81.6% | 100.0% | prices, ingredient %, website |
| 24 | Auchan | France | 185 | 85.9% | 85.9% | 81.1% | 0.0% | 26.5% | 88.1% | 100.0% | nutrition, website |
| 25 | Lidl | France | 179 | 40.2% | 33.0% | 24.0% | 8.4% | 0.6% | 33.0% | 100.0% | prices, nutrition, ingredients, quantity, website |
| 26 | Coop | Sweden | 178 | 52.2% | 52.2% | 47.8% | 2.2% | 3.9% | 64.6% | 100.0% | prices, nutrition, website |
| 27 | Dean's | United States | 172 | 95.9% | 36.0% | 2.9% | 95.3% | 0.0% | 73.8% | 100.0% | prices, website |
| 28 | Adelie | France | 169 | 71.0% | 71.0% | 65.7% | 0.0% | 42.0% | 75.1% | 100.0% | nutrition, website |
| 29 | Harris Teeter | United States | 167 | 93.4% | 25.1% | 1.2% | 91.0% | 0.0% | 65.3% | 100.0% | prices, ingredient %, website |
| 30 | Friendly's | United States | 166 | 98.2% | 18.1% | 1.2% | 97.0% | 1.2% | 93.4% | 100.0% | prices, ingredient %, website |
| 31 | Publix | United States | 156 | 85.9% | 16.7% | 0.6% | 81.4% | 1.3% | 72.4% | 100.0% | prices, ingredient %, website |
| 32 | Halo Top Creamery | United States | 155 | 92.3% | 30.3% | 5.8% | 74.2% | 8.4% | 73.5% | 100.0% | prices |
| 33 | L'Angélys | France | 155 | 66.5% | 66.5% | 65.2% | 0.0% | 16.8% | 58.7% | 100.0% | nutrition, website |
| 34 | Talenti | United States | 151 | 93.4% | 51.0% | 0.0% | 84.8% | 18.5% | 62.3% | 100.0% | website |
| 35 | Marque Repère | France | 147 | 85.0% | 85.0% | 81.6% | 0.0% | 49.7% | 85.0% | 100.0% | nutrition, website |
| 36 | Graeter's | United States | 145 | 56.6% | 20.7% | 0.0% | 53.1% | 40.7% | 40.0% | 58.6% | ingredient %, quantity |
| 37 | Purple Cow | United States | 143 | 97.2% | 51.7% | 2.8% | 97.2% | 0.0% | 95.8% | 100.0% | prices, website |
| 38 | Toupargel | France | 143 | 26.6% | 26.6% | 24.5% | 0.0% | 0.0% | 72.0% | 100.0% | prices, nutrition, ingredient %, ingredients, website |
| 39 | Unilever | United States | 141 | 81.6% | 76.6% | 19.9% | 51.8% | 9.9% | 67.4% | 100.0% | prices, website |
| 40 | Homemade | United States | 139 | 100.0% | 33.1% | 0.0% | 97.8% | 0.0% | 77.0% | 100.0% | prices, website |
| 41 | Hudsonville | United States | 137 | 97.8% | 46.0% | 0.0% | 85.4% | 0.0% | 70.1% | 100.0% | prices, website |
| 42 | Tillamook | United States | 137 | 90.5% | 50.4% | 0.0% | 80.3% | 27.7% | 78.1% | 100.0% | website |
| 43 | Hacendado | Spain | 136 | 63.2% | 61.0% | 47.8% | 0.0% | 0.0% | 58.1% | 100.0% | prices, nutrition, website |
| 44 | Van Leeuwen Ice Cream | United States | 125 | 71.2% | 18.4% | 0.0% | 61.6% | 29.6% | 50.4% | 86.4% | ingredient % |
| 45 | Pierre's Ice Cream Company | United States | 124 | 97.6% | 5.6% | 0.0% | 98.4% | 0.0% | 97.6% | 100.0% | prices, ingredient %, website |
| 46 | Market Pantry | United States | 121 | 100.0% | 38.8% | 0.8% | 100.0% | 0.0% | 100.0% | 100.0% | prices, website |
| 47 | Casino | France | 120 | 81.7% | 81.7% | 79.2% | 0.0% | 4.2% | 81.7% | 100.0% | prices, nutrition, website |
| 48 | Sigel | France | 120 | 8.3% | 8.3% | 8.3% | 0.0% | 0.0% | 57.5% | 100.0% | prices, nutrition, ingredient %, ingredients, website |
| 49 | Leader Price | France | 119 | 65.5% | 65.5% | 63.0% | 0.0% | 2.5% | 78.2% | 100.0% | prices, nutrition, website |
| 50 | Enlightened | United States | 118 | 99.2% | 19.5% | 0.0% | 94.9% | 2.5% | 86.4% | 100.0% | prices, ingredient %, website |

## Storage

Database: 134 MB of the 400 MB budget. Indexes are included in each table's size.

| Table | MB | Rows | Bytes / row |
|---|---|---|---|
| product_ingredients | 42.3 | 440,805 | 101 |
| products | 38.9 | 41,020 | 993 |
| sources | 17.8 | 50,319 | 370 |
| ingredients | 9.9 | 39,057 | 267 |
| flavours | 7.4 | 21,830 | 353 |
| prices | 2.1 | 7,000 | 314 |
| nutrition | 2.1 | 17,598 | 124 |
| brands | 1.5 | 4,646 | 346 |
| companies | 1.5 | 4,633 | 341 |
| merge_log | 1.5 | 10,589 | 145 |
| aliases | 0.4 | 1,310 | 281 |

- About **3,423 bytes per product** today, everything included. A new Open Food Facts or USDA product
  now costs about **3,423 bytes**: since 2026-12-08 these sources no longer write a brand and a flavour
  citation per product (0 such rows are still stored, about 0 MB, to be removed after the backfill).
- **Weekly growth:** not measurable yet: only 1 day without a bulk load so far (it needs 3). It is measured automatically once the scheduled daily crawl has run on its own for a few days. For scale: every 1,000 new products adds about 3.3 MB, so 81,520 more products fit in the budget.
