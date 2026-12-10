// Spend caps for the paid / quota-limited APIs (Tavily search, Gemini). Every call takes one unit first; past the
// cap the call is refused with QuotaError instead of spending. Counts live in fetch_cache (source "quota", key
// "<service>:<YYYY-MM-DD>" and "<service>:<YYYY-MM>"), so the crawler, scripts and the web app share one budget;
// without a database the count is kept in memory for the process.
//
// Defaults stay under the free tiers: Tavily 1,000 searches a month (cap 900, and 60 a day so a busy day can't
// eat the month); Gemini free models allow a few hundred requests a day (cap 200). Override with
// TAVILY_DAILY_CAP, TAVILY_MONTHLY_CAP, GEMINI_DAILY_CAP, GEMINI_MONTHLY_CAP in .env.
import { sql } from "drizzle-orm";
import { getDb, rowsOf } from "./db/client.js";

export const DEFAULT_CAPS = {
  tavily: { day: 60, month: 900 },
  gemini: { day: 200, month: 4000 },
};

export class QuotaError extends Error {
  constructor(service, period, used, cap) {
    super(`${service} budget reached: ${used}/${cap} calls this ${period} (raise ${service.toUpperCase()}_${period === "day" ? "DAILY" : "MONTHLY"}_CAP to allow more).`);
    this.service = service;
    this.period = period;
    this.status = 429;
  }
}

export function capsFor(service, env = process.env) {
  const d = DEFAULT_CAPS[service] || { day: 100, month: 2000 };
  const n = (v, fallback) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fallback);
  return { day: n(env[`${service.toUpperCase()}_DAILY_CAP`], d.day), month: n(env[`${service.toUpperCase()}_MONTHLY_CAP`], d.month) };
}

const memory = new Map();
let dbForQuota = null;
/** Tests point this at their database (or null for memory only). */
export function setQuotaDb(db) {
  dbForQuota = db;
}

async function quotaDb() {
  if (dbForQuota !== null) return dbForQuota || null;
  try {
    return await getDb();
  } catch {
    return null;
  }
}

/** Adds one call to a counter and returns the new count (atomic on the database). */
async function bump(db, key) {
  if (!db) {
    memory.set(key, (memory.get(key) || 0) + 1);
    return memory.get(key);
  }
  const [row] = rowsOf(
    await db.execute(sql`INSERT INTO fetch_cache (source, key, payload, fetched_at) VALUES ('quota', ${key}, '{"calls":1}'::jsonb, now())
      ON CONFLICT (source, key) DO UPDATE SET payload = jsonb_build_object('calls', (fetch_cache.payload->>'calls')::int + 1), fetched_at = now()
      RETURNING (payload->>'calls')::int AS calls`)
  );
  return row.calls;
}

async function read(db, key) {
  if (!db) return memory.get(key) || 0;
  const [row] = rowsOf(await db.execute(sql`SELECT (payload->>'calls')::int AS calls FROM fetch_cache WHERE source = 'quota' AND key = ${key}`));
  return row?.calls || 0;
}

const periods = (now = new Date()) => ({ day: now.toISOString().slice(0, 10), month: now.toISOString().slice(0, 7) });

/**
 * Takes one call from the budget, or throws QuotaError when the day's or month's cap is reached. The check reads
 * first, so a refused call is not counted.
 */
export async function spend(service, { now = new Date(), env = process.env } = {}) {
  const caps = capsFor(service, env);
  const p = periods(now);
  const db = await quotaDb();
  for (const period of ["day", "month"]) {
    const used = await read(db, `${service}:${p[period]}`);
    if (used >= caps[period]) throw new QuotaError(service, period, used, caps[period]);
  }
  const day = await bump(db, `${service}:${p.day}`);
  await bump(db, `${service}:${p.month}`);
  return { day, caps };
}

/** Calls per day for a service (newest first), for logs and PROGRESS.md. */
export async function usage(service, { days = 14 } = {}) {
  const db = await quotaDb();
  if (!db) return [...memory.entries()].filter(([k]) => k.startsWith(`${service}:`)).map(([k, calls]) => ({ period: k.split(":")[1], calls }));
  return rowsOf(
    await db.execute(sql`SELECT split_part(key, ':', 2) AS period, (payload->>'calls')::int AS calls FROM fetch_cache
      WHERE source = 'quota' AND key LIKE ${`${service}:%`} ORDER BY 1 DESC LIMIT ${days + 2}`)
  );
}
