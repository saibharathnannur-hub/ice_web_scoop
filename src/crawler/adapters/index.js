// Every crawl source. `npm run crawl -- --source=all` runs them in this order: the reference sources first
// (they name companies, owners and websites), then the product sources, then brand sites found by the others.
import openfoodfacts from "./openfoodfacts.js";

export const ADAPTERS = [openfoodfacts];
