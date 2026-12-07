// Hand-checked seed lists (src/crawler/seeds/*.json): brands the open sources cover thinly, with their maker
// and official website, so brandsites and Open Food Facts can fill them in. Each entry is cited to its website
// (or to the seed file when it has none). Names in sameAs are stored spellings of the same brand: merged in.
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { rowsOf } from "../../db/client.js";
import { normalizeEntityName } from "../../db/normalize.js";
import { mergeEntities } from "../../db/maintenance.js";

const SEED_FILES = ["india.json"];
const REPO_FILE = (file) => `https://github.com/saibharathnannur-hub/ice_web_scoop/blob/main/src/crawler/seeds/${file}`;

export function loadSeeds(files = SEED_FILES) {
  return files.map((file) => ({ file, ...JSON.parse(readFileSync(new URL(`../seeds/${file}`, import.meta.url), "utf8")) }));
}

/** One seed entry as a crawl record. */
export function seedRecord(entry, { country, file }) {
  return {
    sourceName: "seeds",
    url: entry.website || REPO_FILE(file),
    raw: { ...entry, seedFile: file },
    owner: entry.parent ? { name: entry.parent } : null,
    company: entry.company ? { name: entry.company, country, website: entry.website ?? null } : null,
    brand: { name: entry.brand, country, website: entry.website ?? null },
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
          if (!entry.sameAs?.length) continue;
          const [brand] = rowsOf(await ctx.db.execute(sql`SELECT id FROM brands WHERE normalized_name = ${normalizeEntityName(entry.brand)}`));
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
