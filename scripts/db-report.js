// npm run db:report  -  what's in the database: rows per table, sample companies with their flavours,
// the deduplicator's fuzzy merges / flags, and the latest crawl runs.
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";

const handle = await openDb();
if (!handle) {
  console.error("No database configured.");
  process.exit(1);
}
const q = async (query) => rowsOf(await handle.db.execute(query));
const samples = Number(process.argv.find((a) => a.startsWith("--samples="))?.split("=")[1] ?? 10);

try {
  console.log("\nROWS PER TABLE");
  for (const t of ["companies", "brands", "flavours", "products", "aliases", "sources", "merge_log", "crawl_runs", "crawl_checkpoints", "fetch_cache"]) {
    const [r] = await q(sql.raw(`SELECT count(*)::int AS n FROM ${t}`));
    console.log(`  ${t.padEnd(18)} ${String(r.n).padStart(7)}`);
  }
  const [f] = await q(sql`SELECT count(*) FILTER (WHERE verified)::int AS v, count(*) FILTER (WHERE NOT verified)::int AS u FROM flavours`);
  const [c] = await q(sql`SELECT count(*) FILTER (WHERE is_inferred)::int AS i FROM companies`);
  console.log(`  (flavours: ${f.v} matched the lexicon, ${f.u} unverified; companies: ${c.i} inferred from a brand name)`);

  console.log(`\n${samples} SAMPLE COMPANIES (most products first) WITH THEIR FLAVOURS`);
  const companies = await q(sql`
    SELECT c.id, c.name, c.country, c.is_inferred, count(DISTINCT p.id)::int AS products,
           string_agg(DISTINCT b.name, ', ') AS brands,
           array_remove(array_agg(DISTINCT fl.name || CASE WHEN fl.verified THEN '' ELSE '*' END), NULL) AS flavours
    FROM companies c JOIN brands b ON b.company_id = c.id
    LEFT JOIN products p ON p.brand_id = b.id LEFT JOIN flavours fl ON fl.id = p.flavour_id
    GROUP BY c.id ORDER BY products DESC, c.name LIMIT ${samples}`);
  for (const co of companies) {
    console.log(`  ${co.name}${co.country ? ` (${co.country})` : ""}${co.is_inferred ? " [owner not yet known]" : ""}`);
    console.log(`     brands: ${co.brands} | products: ${co.products}`);
    console.log(`     flavours: ${(co.flavours || []).slice(0, 15).join("; ") || "-"}${co.flavours?.length > 15 ? ` ... +${co.flavours.length - 15}` : ""}`);
  }
  console.log("  (* = not in the flavour lexicon: kept, flagged unverified)");

  console.log("\nNEAR-DUPLICATES THE DEDUPLICATOR LOGGED");
  const merges = await q(sql`SELECT entity_type, action, kept_name, incoming_name, round(similarity::numeric, 2) AS sim FROM merge_log ORDER BY action DESC, similarity DESC LIMIT 40`);
  if (!merges.length) console.log("  none");
  for (const m of merges) console.log(`  ${m.action.padEnd(8)} ${m.entity_type.padEnd(8)} "${m.incoming_name}" -> "${m.kept_name}" (similarity ${m.sim})`);

  console.log("\nLATEST CRAWL RUNS");
  for (const r of await q(sql`SELECT * FROM crawl_runs ORDER BY id DESC LIMIT 5`)) {
    console.log(`  #${r.id} ${r.source} ${r.status} ${new Date(r.started_at).toISOString().slice(0, 16)} found=${r.items_found} new=${r.items_new} updated=${r.items_updated} skipped=${r.items_skipped} errors=${r.errors}`);
  }
} finally {
  await handle.close();
}
