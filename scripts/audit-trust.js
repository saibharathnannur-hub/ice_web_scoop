// Data trust backfill (dry run unless --apply). Steps, in order:
//   provenance    extraction method for every product, flavour, ingredient row, nutrition row and price, from the
//                 sources that wrote them (src/db/provenance.js); menu rows read without a model are "structured"
//   plausibility  quality_flags on nutrition (kcal vs macros, physical limits), products (price per 100 g/ml range,
//                 size units, ingredient % sums) and prices; discovered brands without a checked website AND 2+
//                 mentions become status "unverified" (hidden)
//   confidence    products.confidence (high | medium | low) from extraction, status, flags and OCR quality
//
//   node scripts/audit-trust.js [--step=provenance|plausibility|confidence|all] [--apply]
//
// Run scripts/audit-grounding.js between provenance and confidence: it sets status / evidence on LLM rows.
import "../src/env.js";
import { sql } from "drizzle-orm";
import { openDb, rowsOf } from "../src/db/client.js";
import { migrateDb } from "../src/db/migrate.js";
import { nutritionFlags, ingredientPercentFlags, sizeFlags, priceFlags, productConfidence } from "../src/db/provenance.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const apply = Boolean(args.apply);
const step = args.step || "all";
const want = (s) => step === "all" || step === s;
const BATCH = 2000;

// SQL rank of a source's extraction method (llm 0 < regex 1 < manual/structured 2 < api 3).
const SOURCE_RANK = sql`(CASE s.source_name
  WHEN 'openfoodfacts' THEN 3 WHEN 'openfoodfacts-india' THEN 3 WHEN 'usda' THEN 3 WHEN 'openprices' THEN 3 WHEN 'wikidata' THEN 3
  WHEN 'brandsites' THEN 2 WHEN 'wikipedia' THEN 2 WHEN 'seeds' THEN 2 WHEN 'manual' THEN 2 ELSE 0 END)`;
const RANK_NAME = (r) => sql`(CASE ${r} WHEN 3 THEN 'api' WHEN 2 THEN 'structured' WHEN 1 THEN 'regex' ELSE 'llm' END)`;

const handle = await openDb();
await migrateDb(handle);
const { db } = handle;
const q = async (s) => rowsOf(await db.execute(s));
const log = (...a) => console.log(...a);

/** UPDATE <table> SET <col> = v.val FROM (VALUES ...) in batches. rows: [{ id, val }], val a JS array or scalar. */
async function setColumn(table, idCol, col, rows, cast) {
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const values = sql.join(chunk.map((r) => sql`(${r.id}::int, ${r.val}::${sql.raw(cast)})`), sql`, `);
    await db.execute(sql`UPDATE ${sql.raw(table)} t SET ${sql.raw(col)} = v.val FROM (VALUES ${values}) AS v(id, val) WHERE t.${sql.raw(idCol)} = v.id`);
  }
}
const pgArray = (list) => (list?.length ? `{${list.join(",")}}` : null);

try {
  // ---------------------------------------------------------------------------------------------- provenance
  if (want("provenance")) {
    log("== provenance");
    // Products: the weakest method among the sources that wrote them.
    const byMethod = await q(sql`SELECT e, count(*)::int AS n FROM (
        SELECT ${RANK_NAME(sql`min(${SOURCE_RANK})`)} AS e FROM sources s WHERE s.entity_type = 'product' GROUP BY s.entity_id) x GROUP BY e ORDER BY n DESC`);
    log("  products by method:", byMethod.map((r) => `${r.e} ${r.n}`).join(", "));
    // Menu rows read without a model (scripts/menus-gemini.js, cache model "no-llm"): the page's own data.
    const noLlm = await q(sql`SELECT p.id FROM products p JOIN fetch_cache c ON c.source = 'menus-gemini' AND c.key = p.brand_id::text
        AND c.payload->>'model' = 'no-llm'
      WHERE p.created_at >= c.fetched_at - interval '10 minutes' AND p.created_at <= c.fetched_at + interval '10 minutes'
        AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.entity_type = 'product' AND s.entity_id = p.id AND s.source_name <> 'live-scan')`);
    log(`  live-scan rows read without a model (structured): ${noLlm.length}`);
    // Ingredient rows: Open Food Facts' own parse is api; label text split here (USDA, brand sites) is regex.
    const ing = await q(sql`SELECT source_name, count(*)::int AS n FROM product_ingredients GROUP BY 1 ORDER BY 2 DESC`);
    log("  ingredient rows by source:", ing.map((r) => `${r.source_name} ${r.n}`).join(", "));
    if (apply) {
      await db.execute(sql`UPDATE products p SET extraction = x.e FROM (
          SELECT s.entity_id AS id, ${RANK_NAME(sql`min(${SOURCE_RANK})`)} AS e FROM sources s WHERE s.entity_type = 'product' GROUP BY s.entity_id) x
        WHERE p.id = x.id`);
      if (noLlm.length) await db.execute(sql`UPDATE products SET extraction = 'structured' WHERE id IN ${noLlm.map((r) => r.id)}`);
      await db.execute(sql`UPDATE product_ingredients SET extraction = CASE
          WHEN source_name IN ('openfoodfacts', 'openfoodfacts-india') THEN 'api'
          WHEN source_name IN ('live-scan', 'discovery') THEN 'llm' ELSE 'regex' END`);
      await db.execute(sql`UPDATE nutrition SET extraction = CASE WHEN source_name IN ('openfoodfacts', 'usda') THEN 'api'
          WHEN source_name = 'brandsites' THEN 'structured' ELSE 'llm' END`);
      await db.execute(sql`UPDATE prices SET extraction = CASE WHEN source_name = 'openprices' THEN 'api' ELSE 'llm' END`);
      // Flavours: the strongest evidence among the products naming them (a name cut out of an Open Food Facts product
      // name is regex; one only a model gave is llm); without products, their own citations.
      await db.execute(sql`UPDATE flavours f SET extraction = x.e FROM (
          SELECT p.flavour_id AS id, CASE WHEN bool_or(p.extraction <> 'llm') THEN (CASE WHEN bool_and(p.extraction IN ('manual')) THEN 'manual' ELSE 'regex' END) ELSE 'llm' END AS e
          FROM products p WHERE p.flavour_id IS NOT NULL GROUP BY p.flavour_id) x WHERE f.id = x.id`);
      await db.execute(sql`UPDATE flavours f SET extraction = CASE WHEN s.source_name IN ('live-scan', 'discovery') THEN 'llm' ELSE 'regex' END
        FROM sources s WHERE s.entity_type = 'flavour' AND s.entity_id = f.id AND f.extraction IS NULL`);
    }
    const flav = apply ? await q(sql`SELECT coalesce(extraction, '(none)') AS e, count(*)::int AS n FROM flavours GROUP BY 1 ORDER BY 2 DESC`) : [];
    if (apply) log("  flavours by method:", flav.map((r) => `${r.e} ${r.n}`).join(", "));
  }

  // -------------------------------------------------------------------------------------------- plausibility
  if (want("plausibility")) {
    log("== plausibility");
    // Nutrition.
    const nut = await q(sql`SELECT product_id AS id, energy_kcal, fat, saturated_fat, carbohydrates, sugars, fiber, proteins, salt, quality_flags FROM nutrition`);
    const nutFlags = nut.map((n) => ({ id: n.id, flags: nutritionFlags(n), before: n.quality_flags || [] }));
    const tally = (rows) => {
      const t = {};
      for (const r of rows) for (const f of r.flags) t[f] = (t[f] || 0) + 1;
      return t;
    };
    log(`  nutrition rows ${nut.length}, flagged ${nutFlags.filter((r) => r.flags.length).length}:`, JSON.stringify(tally(nutFlags)));

    // Products: price per 100 g/ml, size, ingredient % sums.
    const prods = await q(sql`SELECT p.id, p.price, p.currency, p.size_ml, p.quantity, p.quantity_unit,
        (SELECT json_agg(json_build_object('percent', pi.percent, 'percentKind', pi.percent_kind)) FROM product_ingredients pi
          WHERE pi.product_id = p.id AND pi.percent IS NOT NULL) AS pcts
      FROM products p`);
    const prodFlags = prods.map((p) => {
      const qty = p.size_ml ?? (p.quantity_unit ? p.quantity : null);
      const flags = [
        ...sizeFlags({ sizeMl: p.size_ml, quantity: p.quantity, unit: p.quantity_unit }),
        ...priceFlags({ price: p.price, currency: p.currency, quantity: qty }),
        ...ingredientPercentFlags(p.pcts || []),
      ];
      return { id: p.id, flags: [...new Set(flags)].sort() };
    });
    log(`  products ${prods.length}, flagged ${prodFlags.filter((r) => r.flags.length).length}:`, JSON.stringify(tally(prodFlags)));

    // Prices (Open Prices): per 100 g/ml in range, unit valid.
    const prs = await q(sql`SELECT id, price, currency, quantity, unit FROM prices`);
    const priceRowFlags = prs.map((r) => ({
      id: r.id,
      flags: [...new Set([...sizeFlags({ quantity: r.quantity, unit: r.unit }), ...priceFlags({ price: r.price, currency: r.currency, quantity: r.quantity })])].sort(),
    }));
    log(`  prices ${prs.length}, flagged ${priceRowFlags.filter((r) => r.flags.length).length}:`, JSON.stringify(tally(priceRowFlags)));

    // Discovered brands: stored only with a checked website AND 2+ mentions; the rest are hidden.
    // Sai, 2026-12-10: a menu grounded on the brand's own site counts as the second piece of evidence.
    const disc = await q(sql`SELECT b.id, b.name, b.status, s.raw_json AS raw,
        EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id AND p.status = 'ok' AND p.evidence IS NOT NULL) AS grounded_menu FROM brands b
      JOIN sources s ON s.entity_type = 'brand' AND s.entity_id = b.id AND s.source_name = 'discovery'
      WHERE NOT EXISTS (SELECT 1 FROM sources o WHERE o.entity_type = 'brand' AND o.entity_id = b.id AND o.source_name NOT IN ('discovery', 'live-scan'))`);
    const discBad = disc.filter((d) => !(d.raw?.website && (Number(d.raw?.mentions) >= 2 || d.grounded_menu)));
    log(`  discovered brands ${disc.length} (found only by discovery; live-scan menus read later don't count); without a checked site AND 2+ mentions: ${discBad.length}`);
    for (const d of discBad) log(`    - ${d.name} (site ${d.raw?.website ? "yes" : "no"}, ${d.raw?.mentions ?? 0} mentions)`);

    if (apply) {
      await setColumn("nutrition", "product_id", "quality_flags", nutFlags.map((r) => ({ id: r.id, val: pgArray(r.flags) })), "text[]");
      await setColumn("products", "id", "quality_flags", prodFlags.map((r) => ({ id: r.id, val: pgArray(r.flags) })), "text[]");
      await setColumn("prices", "id", "quality_flags", priceRowFlags.map((r) => ({ id: r.id, val: pgArray(r.flags) })), "text[]");
      if (discBad.length) await db.execute(sql`UPDATE brands SET status = 'unverified' WHERE id IN ${discBad.map((d) => d.id)}`);
      log("  written.");
    }
  }

  // ---------------------------------------------------------------------------------------------- confidence
  if (want("confidence")) {
    log("== confidence");
    const rows = await q(sql`SELECT id, extraction, status, evidence IS NOT NULL AS has_evidence, quality_flags, ingredients_quality FROM products`);
    const conf = rows.map((r) => ({
      id: r.id,
      val: productConfidence({ extraction: r.extraction, status: r.status, evidence: r.has_evidence, qualityFlags: r.quality_flags || [], ingredientsQuality: r.ingredients_quality }),
    }));
    const t = {};
    for (const c of conf) t[c.val] = (t[c.val] || 0) + 1;
    log("  products by confidence:", JSON.stringify(t));
    if (apply) {
      await setColumn("products", "id", "confidence", conf, "text");
      log("  written.");
    }
  }
  if (!apply) log("\n(dry run: nothing written; add --apply)");
} finally {
  await handle.close();
}
