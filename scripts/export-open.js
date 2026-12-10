// npm run export:open [-- --out=dist/open-dataset] [--formats=csv,json,parquet] [--no-high | --high-only]
// Writes the openly licensed part of the database (see src/export/openExport.js and DATASHEET.md) with the licence,
// attribution and datasheet next to it, ready to zip and attach to a release; and, next to it (<out>-high), the
// high-confidence-only set for training models.
import fs from "node:fs";
import path from "node:path";
import { openDb, dbMode } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { exportOpen } from "../src/export/openExport.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const outDir = path.resolve(String(args.out || "dist/open-dataset"));
const formats = String(args.formats || "csv,json,parquet").split(",").map((s) => s.trim()).filter(Boolean);

const mode = dbMode();
const handle = await openDb({ mode });
try {
  await migrateDb(handle);
  console.log(`Exporting open records from ${mode === "neon" ? "Neon" : "local PGlite"} to ${outDir} (${formats.join(", ")})`);
  let last = 0;
  const log = (line) => {
    if (Date.now() - last > 5000) {
      last = Date.now();
      console.log(`  ${line}`);
    }
  };
  const runs = args["high-only"] ? [[`${outDir}-high`, true]] : [[outDir, false], ...(args["no-high"] ? [] : [[`${outDir}-high`, true]])];
  for (const [dir, highOnly] of runs) {
    if (highOnly) console.log(`High-confidence-only set to ${dir}`);
    const manifest = await exportOpen(handle.db, dir, { formats, highOnly, log });
    for (const file of ["DATA_LICENSE", "ATTRIBUTION.md", "DATASHEET.md"]) {
      if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dir, file));
    }
    for (const [name, t] of Object.entries(manifest.tables)) {
      const conf = t.confidence ? `  (${Object.entries(t.confidence).map(([k, v]) => `${k} ${v}`).join(", ")})` : "";
      console.log(`  ${name.padEnd(20)} ${String(t.rows).padStart(8)} rows${conf}`);
    }
    console.log(`Done. manifest: ${path.join(dir, "manifest.json")}`);
  }
} finally {
  await handle.close();
}
