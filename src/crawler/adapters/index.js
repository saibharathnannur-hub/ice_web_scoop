// Every crawl source. `npm run crawl -- --source=all` runs them in this order: the reference sources first
// (they name companies, owners and websites), then the product sources, then brand sites found by the others.
import wikidata from "./wikidata.js";
import wikipedia from "./wikipedia.js";
import openfoodfacts from "./openfoodfacts.js";
import brandsites from "./brandsites.js";

export const ADAPTERS = [wikidata, wikipedia, openfoodfacts, brandsites];
