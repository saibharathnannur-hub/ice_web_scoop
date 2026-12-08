# Attribution

The Ice Cream Scout open dataset is licensed under the [ODbL 1.0](DATA_LICENSE). It combines the openly licensed
sources below. Every record in the export names its sources in `sources.csv` (source, URL, licence), and every
product lists them in its `sources` and `licenses` columns.

If you use the dataset, please credit it like this:

> Contains data from the Ice Cream Scout open dataset (ODbL 1.0), which includes data from Open Food Facts and
> Open Prices (© Open Food Facts contributors, ODbL), USDA FoodData Central (public domain) and Wikidata (CC0).

| Source | What it contributes | Licence | Link |
|---|---|---|---|
| Open Food Facts | Products, barcodes, brands, countries, ingredient text and ranked ingredients with declared and estimated percentages, nutrition, quantity, image URLs | ODbL 1.0 (database), DbCL 1.0 (contents). Product images are CC BY-SA and are **not** included, only their URLs | https://world.openfoodfacts.org · [terms](https://world.openfoodfacts.org/terms-of-use) |
| Open Prices | Shelf prices with date, country and pack size | ODbL 1.0 | https://prices.openfoodfacts.org |
| USDA FoodData Central, Branded Foods | US frozen-dessert products, ingredient text, nutrition, pack size | Public domain (US government work; published as CC0 1.0) | https://fdc.nal.usda.gov · U.S. Department of Agriculture, Agricultural Research Service. FoodData Central. |
| Wikidata | Brands, manufacturers, dairies, parent companies, countries, founding years, official websites | CC0 1.0 | https://www.wikidata.org |
| Ice Cream Scout seed list | Hand-checked brand names and official websites (mostly Indian brands) | CC0 1.0 | `src/crawler/seeds/` in this repository |

## Not in the open dataset

These sources power the live site but are not openly licensed, so the export leaves them out:

- **Wikipedia** text (CC BY-SA 4.0: share-alike does not combine with ODbL).
- **Brand websites** read by the crawler or by a live search: flavour lists, pack prices, ingredient text.
- **Zomato** outlet menus and prices.
- **Retailer pages** and any other scraped prices.
- **Images** of any kind (the export carries image URLs only).

A product that is known *only* from one of these sources is not in the export. A product known from an open source
is exported with only its open fields. For example, its ingredient text is left blank if the text that won came from a
brand website.
