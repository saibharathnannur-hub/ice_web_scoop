// India / Asia coverage report (for PROGRESS.md and the PR): brands per home country and how many have flavours,
// the top Indian brands by flavours, and the Indian brands still blank. Blank brands get a template line in
// review/india_seed_flavours.csv (brand only; fill flavour, format, size, price and source_url by hand, then
// `npm run db:import-flavours`). Existing lines in that file are kept as they are.
//
//   node scripts/asia-report.js [--top=30] [--write-template]
import "../src/env.js";
import fs from "node:fs";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { ASIA_COUNTRIES } from "../src/crawler/adapters/brandsites.js";
import { MANUAL_COLUMNS } from "../src/crawler/manual-flavours.js";
import { parseCsv } from "../src/db/maintenance.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const TOP = Number(args.top ?? 30);
const SEED_CSV = "review/india_seed_flavours.csv";

const handle = await openDb();
await migrateDb(handle);
const { db } = handle;
try {
  const brands = rowsOf(
    await db.execute(sql`
      SELECT b.id, b.name, b.country, b.segment, b.cities, b.website,
             count(DISTINCT p.flavour_id)::int AS flavours, count(DISTINCT p.id)::int AS products,
             (SELECT string_agg(DISTINCT s.source_name, ',' ORDER BY s.source_name) FROM products p2 JOIN sources s
                ON s.entity_type = 'product' AND s.entity_id = p2.id WHERE p2.brand_id = b.id) AS sources
      FROM brands b LEFT JOIN products p ON p.brand_id = b.id
      WHERE b.country IN ${ASIA_COUNTRIES}
      GROUP BY b.id`)
  );
  const byCountry = new Map();
  for (const b of brands) {
    const c = byCountry.get(b.country) || { country: b.country, brands: 0, withFlavours: 0 };
    c.brands++;
    if (b.flavours > 0) c.withFlavours++;
    byCountry.set(b.country, c);
  }
  const countries = [...byCountry.values()].sort((a, b) => b.brands - a.brands);
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "–");
  const india = brands.filter((b) => b.country === "India");
  const top = [...india].sort((a, b) => b.flavours - a.flavours || b.products - a.products).slice(0, TOP);
  const blank = india.filter((b) => b.flavours === 0).sort((a, b) => a.name.localeCompare(b.name));
  const asiaTotal = countries.reduce((s, c) => s + c.brands, 0);
  const asiaWith = countries.reduce((s, c) => s + c.withFlavours, 0);

  const lines = [];
  lines.push(`Brands by home country (with flavours = at least one product with a flavour), ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC:`);
  lines.push("");
  lines.push("| Country | Brands | With flavours | % |");
  lines.push("|---|---|---|---|");
  for (const c of countries) lines.push(`| ${c.country} | ${c.brands} | ${c.withFlavours} | ${pct(c.withFlavours, c.brands)} |`);
  lines.push(`| **All** | **${asiaTotal}** | **${asiaWith}** | **${pct(asiaWith, asiaTotal)}** |`);
  lines.push("");
  lines.push(`Top ${TOP} Indian brands by flavours:`);
  lines.push("");
  lines.push("| # | Brand | Segment | Flavours | Products | Sources |");
  lines.push("|---|---|---|---|---|---|");
  top.forEach((b, i) => lines.push(`| ${i + 1} | ${b.name} | ${b.segment || "–"} | ${b.flavours} | ${b.products} | ${b.sources || "–"} |`));
  lines.push("");
  lines.push(`Indian brands still without flavours (${blank.length}): ${blank.map((b) => `${b.name}${b.website ? "" : " (no site)"}`).join(", ") || "none"}.`);
  console.log(lines.join("\n"));

  // Template lines for the blank brands (kept: every existing line, filled or not).
  const existing = fs.existsSync(SEED_CSV) ? parseCsv(fs.readFileSync(SEED_CSV, "utf8")) : [];
  const listed = new Set(existing.map((r) => String(r.brand || "").trim().toLowerCase()));
  const add = blank.filter((b) => !listed.has(b.name.toLowerCase()));
  if (add.length && args["write-template"]) {
    const exists = fs.existsSync(SEED_CSV);
    const nl = exists && fs.readFileSync(SEED_CSV, "utf8").includes("\r\n") ? "\r\n" : "\n";
    const header = exists ? "" : MANUAL_COLUMNS.join(",") + nl;
    const cell = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    fs.appendFileSync(SEED_CSV, header + add.map((b) => [cell(b.name), "", "", "", "", ""].join(",")).join(nl) + nl);
    console.log(`\nAdded ${add.length} blank brands to ${SEED_CSV} for filling by hand.`);
  } else if (add.length) {
    console.log(`\n${add.length} blank brands are not in ${SEED_CSV} yet (add them with --write-template).`);
  }
} finally {
  await handle.close();
}
