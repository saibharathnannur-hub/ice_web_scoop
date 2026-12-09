// Hand-checked seed lists (src/crawler/seeds/*.json): brands the open sources cover thinly, with their maker
// and official website, so brandsites and Open Food Facts can fill them in. Each entry is cited to its website
// (or to the seed file when it has none). Names in sameAs are stored spellings of the same brand: merged in.
// An entry may name its own country (asia.json mixes countries). It fills a brand with no country; it replaces a
// stored one only with "fixCountry": true, set by hand after checking the stored brand is this one and its country
// was a guess (an Indian brand Open Food Facts first saw on a Saudi shelf). Same-named brands from elsewhere
// ("Joy", "Polar") are left alone.
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { rowsOf } from "../../db/client.js";
import { normalizeEntityName } from "../../db/normalize.js";
import { mergeEntities } from "../../db/maintenance.js";

const SEED_FILES = ["india.json", "asia.json"];
const REPO_FILE = (file) => `https://github.com/saibharathnannur-hub/ice_web_scoop/blob/main/src/crawler/seeds/${file}`;

export function loadSeeds(files = SEED_FILES) {
  return files.map((file) => ({ file, ...JSON.parse(readFileSync(new URL(`../seeds/${file}`, import.meta.url), "utf8")) }));
}

/** One seed entry as a crawl record. */
export function seedRecord(entry, { country: fileCountry, file }) {
  const country = entry.country ?? fileCountry ?? null;
  return {
    sourceName: "seeds",
    url: entry.website || REPO_FILE(file),
    raw: { ...entry, seedFile: file },
    owner: entry.parent ? { name: entry.parent } : null,
    company: entry.company ? { name: entry.company, country, website: entry.website ?? null } : null,
    brand: { name: entry.brand, country, website: entry.website ?? null, segment: entry.segment ?? null, cities: entry.cities ?? null },
  };
}

export function makeSeedsAdapter(seedSets = null) {
  return {
    name: "seeds",
    description: "Hand-checked seed lists (src/crawler/seeds): major brands with their maker and website",
    async run(ctx) {
      for (const set of seedSets ?? loadSeeds()) {
        ctx.log(`${set.file}: ${set.brands.length} brands`);
        for (const entry of set.brands) {
          if (!(await ctx.emit(seedRecord(entry, set)))) return true;
          const country = entry.country ?? set.country ?? null;
          const [brand] = rowsOf(await ctx.db.execute(sql`SELECT id, country FROM brands WHERE normalized_name = ${normalizeEntityName(entry.brand)}`));
          if (brand && country && brand.country !== country && (brand.country == null || entry.fixCountry)) {
            await ctx.db.execute(sql`UPDATE brands SET country = ${country}, updated_at = now() WHERE id = ${brand.id}`);
            ctx.log(`${entry.brand}: country ${brand.country ?? "(none)"} -> ${country}`);
          }
          // A seed's segment is a hand classification: it replaces one a source guessed.
          if (brand && entry.segment) await ctx.db.execute(sql`UPDATE brands SET segment = ${entry.segment} WHERE id = ${brand.id} AND segment IS DISTINCT FROM ${entry.segment}`);
          if (!entry.sameAs?.length) continue;
          for (const other of entry.sameAs) {
            const [dupe] = rowsOf(await ctx.db.execute(sql`SELECT id FROM brands WHERE normalized_name = ${normalizeEntityName(other)}`));
            if (brand && dupe && dupe.id !== brand.id && (await mergeEntities(ctx.db, "brand", dupe.id, brand.id))) {
              ctx.log(`merged "${other}" into ${entry.brand}`);
            }
          }
        }
      }
      return false;
    },
  };
}

export default makeSeedsAdapter();
