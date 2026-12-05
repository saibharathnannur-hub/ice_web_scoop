// npm run db:reverify - re-checks stored flavours against the flavour lexicon (after it grows).
// Only updates family / verified; never deletes. Works on Neon (DATABASE_URL) or local PGlite.
import { openDb } from "../src/db/client.js";
import { reverifyFlavours } from "../src/db/maintenance.js";

const handle = await openDb();
try {
  const changed = await reverifyFlavours(handle.db);
  console.log(`${changed} flavours newly matched to a flavour family (now verified).`);
} finally {
  await handle.close();
}
