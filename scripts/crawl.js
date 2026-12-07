// npm run crawl -- --source=openfoodfacts --limit=5000
//
//   --source=<name|all>   which adapter(s): wikidata, wikipedia, seeds, openfoodfacts, brandsites, or all (default: all);
//                         one-off passes (openfoodfacts-india) run only when named
//   --limit=<n>           stop each source after n records (default 1000). The next run resumes where it stopped.
//   --stale-days=<n>      skip records fetched within n days (default 7; 0 refetches everything)
//   --restart             ignore the saved checkpoint and start the source from the beginning
//   --list                list the sources
//
// Writes to Neon when DATABASE_URL is set, otherwise to the local PGlite database in .data/pglite.
// Applies pending migrations first, so a fresh database needs no separate step.
import { openDb, dbMode } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { runAdapter } from "../src/crawler/run.js";
import { ADAPTERS } from "../src/crawler/adapters/index.js";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  })
);

if (args.list || args.help) {
  for (const a of ADAPTERS) console.log(`${a.name.padEnd(20)} ${a.description}${a.manual ? " (only when named)" : ""}`);
  process.exit(0);
}

const wanted = String(args.source || "all");
const adapters = wanted === "all" ? ADAPTERS.filter((a) => !a.manual) : ADAPTERS.filter((a) => a.name === wanted);
if (!adapters.length) {
  console.error(`Unknown source "${wanted}". Use --list to see the sources.`);
  process.exit(1);
}
const limit = Number(args.limit ?? 1000);
const staleDays = Number(args["stale-days"] ?? 7);
if (!(limit > 0) || !(staleDays >= 0)) {
  console.error("--limit must be a positive number and --stale-days zero or more.");
  process.exit(1);
}

const mode = dbMode();
if (!mode) {
  console.error("No database: set DATABASE_URL (Neon) or unset VERCEL/DB_DISABLED to use local PGlite.");
  process.exit(1);
}
const handle = await openDb({ mode });
let failed = false;
try {
  await migrateDb(handle);
  console.log(`Crawling into ${mode === "neon" ? "Neon (DATABASE_URL)" : "local PGlite (.data/pglite)"}: ${adapters.map((a) => a.name).join(", ")}`);
  for (const adapter of adapters) {
    const result = await runAdapter(handle.db, adapter, { limit, staleDays, restart: Boolean(args.restart) });
    if (result.status === "failed") failed = true;
  }
} finally {
  await handle.close();
}
process.exit(failed ? 1 : 0);
