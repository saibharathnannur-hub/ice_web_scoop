// Runs one source adapter: hands it its checkpoint, writes what it emits through the Store (deduplicating),
// skips records fetched within --stale-days, and logs the run in crawl_runs.
//
// The adapter interface (src/crawler/adapters/*.js), so a new source is one new file:
//   export default {
//     name: "my-source",
//     description: "...",
//     async run(ctx) -> boolean   // true = stopped at the limit (more left), false = reached the end
//   }
// ctx: { checkpoint, saveCheckpoint(cursor), emit(record) -> Promise<boolean keepGoing>, log(msg), progress(msg),
//        db, store, staleDays, limit }
// A record: { sourceName, url, raw?, owner?, company?, brand?, brands?[], product?, flavour? } (see ingest below).
//   brandId: an existing brand's id, instead of `brand` (sources that start from brands already stored)
//   owner:   the parent of `company` (or, with no company, the brand's owner), e.g. Unilever for Kwality Wall's
import { Store, startRun, finishRun, getCheckpoint, saveCheckpoint } from "../db/store.js";

/**
 * Writes one record. Returns the ids it touched.
 * Source rows (which also mark the record as fetched, for --stale-days) are written last, so a record that
 * fails halfway is retried by the next run instead of being skipped as fresh.
 */
export async function ingest(store, rec) {
  const sources = [];
  const cite = (type, id, raw = null) => id && sources.push([type, id, raw]);

  let ownerId = null;
  if (rec.owner?.name) {
    ownerId = (await store.company(rec.owner))?.id ?? null;
    cite("company", ownerId);
  }
  let companyId = null;
  if (rec.company?.name) {
    const parent = ownerId ? { parentCompanyId: ownerId, parentCompany: rec.owner.name } : {};
    companyId = (await store.company({ ...rec.company, ...parent }))?.id ?? null;
    cite("company", companyId, rec.product ? null : rec.raw);
  }

  const brandIds = rec.brandId ? [rec.brandId] : [];
  for (const brand of [rec.brand, ...(rec.brands || [])].filter((b) => b?.name)) {
    // No source named an owner: the brand stands in for its own company until one does (is_inferred).
    const brandOwnerId =
      companyId ?? ownerId ?? (await store.company({ name: brand.name, country: brand.country, inferred: true }))?.id ?? null;
    const b = await store.brand({ ...brand, companyId: brandOwnerId });
    if (!b) continue;
    brandIds.push(b.id);
    cite("brand", b.id, rec.company || rec.product ? null : rec.raw);
  }

  let productId = null;
  let flavourId = null;
  if (rec.product && brandIds.length) {
    if (rec.flavour) {
      flavourId = (await store.flavour(rec.flavour))?.id ?? null;
      cite("flavour", flavourId);
    }
    productId = (await store.product({ ...rec.product, brandId: brandIds[0], flavourId })).id;
    cite("product", productId, rec.raw ?? null);
  }

  await store.sources(sources, { url: rec.url, sourceName: rec.sourceName });
  return { companyId, brandIds, flavourId, productId };
}

/** Drizzle's "Failed query: <sql>" hides the reason; the driver's error (network, SQL) is in `cause`. */
export function describeError(err) {
  const message = String(err?.message || err).split("\nparams:")[0];
  const cause = err?.cause?.message || err?.cause?.cause?.message;
  return cause && !message.includes(cause) ? `${message.slice(0, 120)} (cause: ${cause})` : message;
}

export async function runAdapter(db, adapter, { limit = 1000, staleDays = 7, restart = false, log = console.log } = {}) {
  const runId = await startRun(db, adapter.name, { limit, staleDays, restart });
  const store = new Store(db, { runId });
  const errors = [];
  let found = 0;
  let skipped = 0;
  const startNew = () => store.stats.new;
  let lastProgress = Date.now();

  const ctx = {
    db,
    store,
    limit,
    staleDays,
    checkpoint: restart ? null : await getCheckpoint(db, adapter.name),
    saveCheckpoint: (cursor) => saveCheckpoint(db, adapter.name, cursor),
    log: (msg) => log(`[${adapter.name}] ${msg}`),
    progress: (msg) => {
      if (Date.now() - lastProgress > 5000) {
        lastProgress = Date.now();
        log(`[${adapter.name}] ${found} found, ${store.stats.new} new, ${skipped} skipped, ${errors.length} errors (${msg})`);
      }
    },
    async emit(rec) {
      if (!rec) return found < limit;
      if (staleDays > 0 && rec.url && (await store.freshUrls(rec.sourceName, [rec.url], staleDays)).size) {
        skipped++;
        return found < limit;
      }
      found++;
      try {
        await ingest(store, rec);
      } catch (err) {
        const message = describeError(err);
        errors.push({ url: rec.url, error: message.slice(0, 300) });
        if (errors.length <= 5) log(`[${adapter.name}] error on ${rec.url}: ${message}`);
      }
      ctx.progress("working");
      return found < limit;
    },
  };

  let status = "ok";
  let more = false;
  try {
    more = await adapter.run(ctx);
    if (errors.length) status = "partial";
  } catch (err) {
    status = found > 0 ? "partial" : "failed";
    errors.push({ url: null, error: `adapter stopped: ${describeError(err).slice(0, 300)}` });
    log(`[${adapter.name}] stopped: ${describeError(err)}`);
  }
  const summary = { status, found, created: startNew(), updated: store.stats.updated, skipped, errors };
  let pruned = 0;
  try {
    pruned = await store.pruneOrphanInferredCompanies();
    await finishRun(db, runId, summary);
  } catch (err) {
    // The database itself is unreachable: the next run marks this one "aborted" and resumes from the checkpoint.
    log(`[${adapter.name}] couldn't record the end of run #${runId}: ${describeError(err)}`);
    if (status === "ok") summary.status = status = "partial";
  }
  log(
    `[${adapter.name}] run #${runId} ${status}: ${found} found, ${summary.created} new rows, ${skipped} skipped as fresh, ` +
      `${errors.length} errors${pruned ? `, ${pruned} placeholder companies replaced by real owners` : ""}` +
      `${more ? " (stopped at --limit; the next run resumes here)" : ""}`
  );
  return { runId, more, ...summary };
}
