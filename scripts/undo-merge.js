// Undo a merge from merge_log (src/db/undoMerge.js). Dry run unless --apply.
//
//   node scripts/undo-merge.js <merge_log id> [<id> ...] [--apply]
//
// review/merge_audit.csv (scripts/merge-audit.js) lists the merges worth a look, with their ids.
import "../src/env.js";
import { openDb } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { undoMerge } from "../src/db/undoMerge.js";

const apply = process.argv.includes("--apply");
const ids = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number);
if (!ids.length) {
  console.error("usage: node scripts/undo-merge.js <merge_log id> [...] [--apply]");
  process.exit(2);
}
const handle = await openDb();
await migrateDb(handle);
let failed = 0;
for (const id of ids) {
  try {
    const r = await undoMerge(handle.db, id, { apply });
    console.log(`merge ${id} (${r.type}, ${r.mode}): "${r.incoming}" out of "${r.kept.name}" (${r.kept.id})${r.restoredId ? ` -> ${r.type} ${r.restoredId}` : ""}`);
    for (const s of r.steps) console.log(`  - ${s}`);
    for (const w of r.warnings) console.log(`  ! ${w}`);
  } catch (e) {
    failed++;
    console.log(`merge ${id}: ${e.message}`);
  }
}
console.log(apply ? "applied." : "(dry run: nothing written; add --apply)");
await handle.close?.();
process.exit(failed ? 1 : 0);
