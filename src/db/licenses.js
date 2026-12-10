// The licence each source publishes its data under. Stored on every `sources` row (and every price), so the open
// export can keep exactly the openly licensed records and the site can say where a fact may be reused.
export const SOURCE_LICENSES = {
  openfoodfacts: "ODbL-1.0", // https://world.openfoodfacts.org/terms-of-use
  "openfoodfacts-india": "ODbL-1.0",
  openprices: "ODbL-1.0", // https://prices.openfoodfacts.org (same terms as Open Food Facts)
  usda: "public-domain", // FoodData Central: US government work, CC0 in practice (https://fdc.nal.usda.gov/)
  wikidata: "CC0-1.0",
  wikipedia: "CC-BY-SA-4.0", // share-alike: not mixed into the ODbL export
  seeds: "CC0-1.0", // the project's own hand-made list of brands and websites
};

/** Licences the open export accepts (ODbL is the export's own licence; CC0 and public domain fold into it). */
export const OPEN_LICENSES = new Set(["ODbL-1.0", "CC0-1.0", "public-domain"]);

/** Everything else (brand sites, Zomato, retailer pages, hand-entered rows copied from websites) is "proprietary". */
export function licenseFor(sourceName) {
  return SOURCE_LICENSES[sourceName] ?? "proprietary";
}

// Pages whose content is never open, whatever source name a row was stored under: Zomato (menus, outlets, ratings)
// and Google Shopping listings. One pattern serves JS and Postgres (~*), so the export and the site agree.
export const PROPRIETARY_URL_PATTERN = String.raw`zomato\.com|google\.[a-z.]+/(shopping|search\?[^#]*tbm=shop)`;
export const PROPRIETARY_URL_RE = new RegExp(PROPRIETARY_URL_PATTERN, "i");
export const isProprietaryUrl = (url) => PROPRIETARY_URL_RE.test(String(url ?? ""));

/** The licence of a row from this source at this URL: a Zomato or Google Shopping page is proprietary. */
export function licenseOf(sourceName, url = null) {
  return isProprietaryUrl(url) ? "proprietary" : licenseFor(sourceName);
}
