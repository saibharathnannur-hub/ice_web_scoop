// The lowest-confidence merges made so far (merge_log "merged", lowest similarity first), for a human review:
// review/merge_audit.csv. Each line has the command that undoes it (scripts/undo-merge.js, dry run first).
//
//   node scripts/merge-audit.js [--limit=100]
import "../src/env.js";
import fs from "node:fs";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";

const limit = Number((process.argv.find((a) => a.startsWith("--limit=")) || "=100").split("=")[1]);
const handle = await openDb();
const rows = rowsOf(await handle.db.execute(sql`SELECT m.id, m.entity_type, m.kept_id, m.kept_name, m.incoming_name, m.similarity, m.created_at,
    m.crawl_run_id IS NOT NULL AS during_crawl, m.moved IS NOT NULL AS exact,
    CASE m.entity_type
      WHEN 'flavour' THEN (SELECT count(*) FROM products p WHERE p.flavour_id = m.kept_id)
      WHEN 'brand' THEN (SELECT count(*) FROM products p WHERE p.brand_id = m.kept_id)
      ELSE (SELECT count(*) FROM brands b WHERE b.company_id = m.kept_id) END::int AS keeper_rows,
    CASE m.entity_type WHEN 'flavour' THEN (SELECT base_type FROM flavours f WHERE f.id = m.kept_id)
      WHEN 'brand' THEN (SELECT country FROM brands b WHERE b.id = m.kept_id) ELSE (SELECT country FROM companies c WHERE c.id = m.kept_id) END AS keeper_detail
  FROM merge_log m WHERE m.action = 'merged' AND m.undone_at IS NULL
  ORDER BY m.similarity ASC NULLS FIRST, m.id LIMIT ${limit}`));
const csv = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const cols = ["merge_id", "entity_type", "similarity", "kept_id", "kept_name", "merged_name", "keeper_detail", "keeper_rows", "merged_when", "how", "undo", "undo_command", "verdict (fill in: ok / wrong)"];
const lines = [cols.join(",")];
for (const r of rows) {
  lines.push([r.id, r.entity_type, Number(r.similarity).toFixed(3), r.kept_id, r.kept_name, r.incoming_name, r.keeper_detail, r.keeper_rows,
    String(r.created_at).slice(0, 19), r.during_crawl ? "fuzzy match while crawling" : "dedupe pass", r.exact ? "exact" : "best-effort",
    `node scripts/undo-merge.js ${r.id}`, ""].map(csv).join(","));
}
fs.mkdirSync("review", { recursive: true });
fs.writeFileSync("review/merge_audit.csv", lines.join("\n") + "\n");
const by = rows.reduce((a, r) => ((a[r.entity_type] = (a[r.entity_type] || 0) + 1), a), {});
console.log(`review/merge_audit.csv: ${rows.length} merges (${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(", ")}), similarity ${Number(rows[0]?.similarity).toFixed(2)}–${Number(rows.at(-1)?.similarity).toFixed(2)}`);
await handle.close?.();
