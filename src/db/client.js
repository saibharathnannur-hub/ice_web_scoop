// One place that decides which database the app talks to:
//   DATABASE_URL set          -> Neon (hosted Postgres, over its serverless HTTP driver)
//   not set, running locally  -> PGlite (real Postgres compiled to WASM) in ./.data/pglite
//   not set, on Vercel        -> no database: the site falls back to the live scan flow
// Callers ask `await getDb()` and treat null as "no database"; nothing here throws for a missing database.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../env.js";

const projectRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MIGRATIONS_DIR = path.join(projectRoot, "drizzle");
const DEFAULT_PGLITE_DIR = path.join(projectRoot, ".data", "pglite");

export function dbMode() {
  if (process.env.DATABASE_URL) return "neon";
  if (process.env.VERCEL || process.env.DB_DISABLED === "1") return null;
  return "pglite";
}

// Module names in variables so Vercel's bundler doesn't pack PGlite (WASM, several MB) into functions
// that only ever use Neon, and vice versa.
const PGLITE = "@electric-sql/pglite";
const PGLITE_TRGM = "@electric-sql/pglite/contrib/pg_trgm";
const DRIZZLE_PGLITE = "drizzle-orm/pglite";

/**
 * fetch for Neon's HTTP driver that retries what a network blip causes (a dropped connection, 429, 502-504)
 * with backoff. SQL errors come back as 4xx and are not retried. Seen in the first Neon crawl: one
 * "fetch failed" stopped an Open Food Facts batch halfway.
 */
export function retryingFetch(fetchImpl = globalThis.fetch, { retries = 4, baseDelayMs = 500, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  return async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetchImpl(url, init);
        if (attempt < retries && [429, 502, 503, 504].includes(res.status)) {
          await wait(baseDelayMs * 2 ** attempt);
          continue;
        }
        return res;
      } catch (err) {
        if (attempt >= retries || err?.name === "AbortError") throw err;
        await wait(baseDelayMs * 2 ** attempt);
      }
    }
  };
}

/** Opens a database. `memory: true` gives a throwaway in-memory PGlite (used by the tests). */
export async function openDb({ mode = dbMode(), dataDir, memory = false } = {}) {
  if (mode === "neon") {
    const { neon, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.fetchFunction = retryingFetch();
    const { drizzle } = await import("drizzle-orm/neon-http");
    return { db: drizzle(neon(process.env.DATABASE_URL)), mode, close: async () => {} };
  }
  if (mode === "pglite") {
    const { PGlite } = await import(PGLITE);
    const { pg_trgm } = await import(PGLITE_TRGM);
    const { drizzle } = await import(DRIZZLE_PGLITE);
    let release = () => {};
    let dir;
    if (!memory) {
      dir = dataDir || process.env.PGLITE_DIR || DEFAULT_PGLITE_DIR;
      fs.mkdirSync(dir, { recursive: true });
      release = takeLock(dir);
    }
    const options = { extensions: { pg_trgm } };
    const client = dir ? new PGlite(dir, options) : new PGlite(options);
    await client.waitReady;
    return {
      db: drizzle(client),
      mode,
      close: async () => {
        await client.close();
        release();
      },
    };
  }
  return null;
}

// PGlite is single-process: two processes writing one data folder corrupt it. A lock file makes the second
// one (say, the dev server while a crawl runs) back off cleanly instead.
function takeLock(dir) {
  const lock = path.join(dir, "..", path.basename(dir) + ".lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      const release = () => fs.rmSync(lock, { force: true });
      process.once("exit", release);
      return release;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const pid = Number(fs.readFileSync(lock, "utf8"));
      if (pid && isAlive(pid)) {
        throw new DbLockedError(`The local database is in use by another process (pid ${pid}). Stop it, or set DATABASE_URL.`);
      }
      fs.rmSync(lock, { force: true }); // stale lock from a crashed process
    }
  }
  throw new DbLockedError("Couldn't lock the local database folder.");
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export class DbLockedError extends Error {}

let shared = null;

/** The app-wide database, opened on first use. Resolves to null when there is no database to use. */
export function getDb() {
  if (!shared) {
    shared = openDb()
      .then((handle) => handle?.db ?? null)
      .catch((err) => {
        console.warn(`[db] database unavailable, using live lookups only: ${err.message}`);
        return null;
      });
  }
  return shared;
}

/** Tests only: make getDb() hand out this database (an in-memory PGlite), or null for "no database". */
export function setSharedDbForTests(db) {
  shared = Promise.resolve(db);
}

/** Rows from db.execute(), whichever driver ran it. */
export const rowsOf = (result) => (Array.isArray(result) ? result : result?.rows ?? []);
