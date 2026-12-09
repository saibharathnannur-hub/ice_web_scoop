// Every crawl source. `npm run crawl -- --source=all` runs them in this order: the reference sources first
// (they name companies, owners and websites), then the product sources, then brand sites found by the others.
// Sources marked `manual` are one-off passes, run only when named with --source.
import wikidata from "./wikidata.js";
import wikipedia from "./wikipedia.js";
import seeds from "./seeds.js";
import openfoodfacts, { openfoodfactsIndia, openfoodfactsBackfill } from "./openfoodfacts.js";
import brandsites, { brandsitesAsia } from "./brandsites.js";
import usda from "./usda.js";
import openprices from "./openprices.js";

// Open Prices runs after the product sources so it can match their barcodes.
export const ADAPTERS = [wikidata, wikipedia, seeds, openfoodfacts, usda, brandsites, openprices, openfoodfactsIndia, openfoodfactsBackfill, brandsitesAsia];
