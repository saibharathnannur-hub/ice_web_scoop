// `npm run db:migrate`: applies every migration in drizzle/ that hasn't run yet.
// Targets Neon when DATABASE_URL is set, otherwise the local PGlite folder.
import { pathToFileURL } from "node:url";
import { openDb, dbMode, MIGRATIONS_DIR } from "./client.js";

/** Applies pending migrations to an already-open database handle. */
export async function migrateDb({ db, mode }) {
  const { migrate } = await import(mode === "neon" ? "drizzle-orm/neon-http/migrator" : "drizzle-orm/pglite/migrator");
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const mode = dbMode();
  if (!mode) {
    console.error("No database configured: set DATABASE_URL (Neon), or run locally without VERCEL/DB_DISABLED for PGlite.");
    process.exit(1);
  }
  const handle = await openDb({ mode });
  try {
    await migrateDb(handle);
    console.log(`Migrations applied (${mode === "neon" ? "Neon via DATABASE_URL" : "local PGlite in .data/pglite"}).`);
  } finally {
    await handle.close();
  }
}
