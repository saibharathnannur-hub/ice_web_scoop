// GET /api/db/<route> - shared by the Vercel function (api/db.js) and the local Express server.
//   search    ?q=&type=all|company|brand|flavour|product&page=&pageSize=
//   company   ?id=
//   flavours  ?country=&base_type=&brand=&verified=true|false&q=&page=&pageSize=
//   stats
//   competitors ?country=India&city=&segment=mass|premium|artisanal|kulfi|d2c
//   compare   ?items=b:<brand id>,c:<company id>,p:<product id>,f:<flavour name>  (the compare panel)
//   lookup    ?name=     (the brand scanner's database-first check)
// GET /api/flavour?q=&country=&online=1&fresh=1 (search by flavour) is flavourSearchResponse below.
import { getDb } from "./client.js";
import { search, getCompany, listFlavours, stats, QueryError } from "./queries.js";
import { databaseLookup, flavourSearch, flavourWebSearch } from "./live.js";
import { competitors } from "./competitors.js";
import { compareItems, compareSources, parseItems } from "./compareData.js";
import { methodology } from "./methodology.js";

const ROUTES = {
  search: (db, query) => search(db, query),
  company: (db, query) => getCompany(db, query.id),
  flavours: (db, query) => listFlavours(db, query),
  stats: (db) => stats(db),
  compare: (db, query) => compareItems(db, parseItems(query.items)),
  "compare-sources": (db, query) => compareSources(db, { item: query.item, field: query.field, mode: query.mode || "verified", brand: query.brand || null }),
  methodology: (db) => methodology(db),
  competitors: (db, query) => competitors(db, { country: query.country || "India", city: query.city || null, segment: query.segment || null }),
};

// Postgres hands timestamps back as "2026-12-02 19:47:12.667+00", which not every browser's Date() parses.
const PG_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}(?::?\d{2})?$/;
export function isoDates(value) {
  if (typeof value === "string") return PG_TIMESTAMP.test(value) ? new Date(value).toISOString() : value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(isoDates);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, isoDates(v)]));
  return value;
}

/** GET /api/flavour (search by flavour): { status, body }. */
export async function flavourSearchResponse(query = {}) {
  try {
    const body = await flavourSearch(String(query.q || ""), {
      country: query.country ? String(query.country).slice(0, 60) : null,
      online: query.online === "1" || query.online === "true",
      fresh: query.fresh === "1" || query.fresh === "true",
    });
    return { status: 200, body: isoDates(body) };
  } catch (err) {
    if (err instanceof QueryError) return { status: err.status, body: { error: err.message } };
    console.error(err);
    return { status: 500, body: { error: "The flavour search failed." } };
  }
}

/** GET /api/flavour-web?q=&country=&fresh=1 (find brands selling a flavour on the web, read their menus): { status, body }. */
export async function flavourWebResponse(query = {}) {
  try {
    const body = await flavourWebSearch(String(query.q || ""), {
      country: query.country ? String(query.country).slice(0, 60) : null,
      fresh: query.fresh === "1" || query.fresh === "true",
    });
    return { status: 200, body: isoDates(body) };
  } catch (err) {
    if (err instanceof QueryError || Number.isInteger(err?.status)) return { status: err.status || 500, body: { error: err.message } };
    console.error(err);
    return { status: 500, body: { error: "The web search for this flavour failed." } };
  }
}

/** Returns { status, body }. */
export async function handleDbRoute(route, query = {}) {
  if (route === "lookup") return { status: 200, body: await databaseLookup(String(query.name || "")) };
  const handler = ROUTES[route];
  if (!handler) return { status: 404, body: { error: `Unknown route. Use one of: ${[...Object.keys(ROUTES), "lookup"].join(", ")}.` } };

  let db;
  try {
    db = await getDb();
  } catch {
    db = null;
  }
  if (!db) {
    return { status: 503, body: { enabled: false, error: "The database isn't set up on this deployment yet (no DATABASE_URL)." } };
  }
  try {
    return { status: 200, body: isoDates(await handler(db, query)) };
  } catch (err) {
    if (err instanceof QueryError) return { status: err.status, body: { error: err.message } };
    console.error(err);
    return { status: 500, body: { error: "The database query failed." } };
  }
}
