// Turns raw feed items into a report: date filter, de-duplication, relevance, tagging,
// story clustering and the aggregate tables the page draws.
import {
  CORE_TERMS, ICE_CREAM_BRANDS, FORMATS, EXCLUDE, PROMO_DOMAINS, PROMO_TITLE, INDIA_TERMS, INDIA_DOMAINS, CATEGORIES,
  DEFAULT_CATEGORY, PROMO_CATEGORY, FLAVOURS, INGREDIENTS, BRANDS, OWN_BRAND,
} from "./lexicon.js";
import { isGoogleNewsLink } from "./fullText.js";

// ---------------------------------------------------------------------------
// Regex helpers
// ---------------------------------------------------------------------------
const B = "(?<![\\p{L}\\p{N}_])";
const E = "(?![\\p{L}\\p{N}_])";
const wrap = (p) => `${B}(?:${p})${E}`;
export const anyOf = (patterns, flags = "iu") => (patterns.length ? new RegExp(patterns.map(wrap).join("|"), flags) : null);
const countIn = (re, text) => (re && text ? (text.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) || []).length : 0);

// Relevance evidence: ice-cream words, or a brand that only makes ice cream.
const CORE = anyOf([...CORE_TERMS, ...ICE_CREAM_BRANDS]);
const EXCLUDE_RE = anyOf(EXCLUDE);
const INDIA_RE = anyOf(INDIA_TERMS);
const OWN_RE = anyOf(OWN_BRAND);
const CATEGORY_RES = CATEGORIES.map((c) => ({ name: c.name, res: c.keywords.map((k) => new RegExp(wrap(k), "iu")) }));

function lexicon(map) {
  return Object.entries(map).map(([name, pats]) => ({ name, re: anyOf(pats) }));
}
const FLAVOUR_LEX = lexicon(FLAVOURS);
const BRAND_LEX = lexicon(BRANDS);
const FORMAT_LEX = lexicon(FORMATS);
const INGREDIENT_GROUP = {};
const INGREDIENT_LEX = [];
for (const [group, terms] of Object.entries(INGREDIENTS)) {
  for (const [name, pats] of Object.entries(terms)) {
    INGREDIENT_LEX.push({ name, re: anyOf(pats) });
    INGREDIENT_GROUP[name] = group;
  }
}
export const findTerms = (lex, text) => (text ? lex.filter((t) => t.re.test(text)).map((t) => t.name) : []);
export const findFlavours = (text) => findTerms(FLAVOUR_LEX, text);

// ---------------------------------------------------------------------------
// Per-article tagging
// ---------------------------------------------------------------------------
export const isExcluded = (a) => !!(EXCLUDE_RE && EXCLUDE_RE.test(a.title));
export const headlineEvidence = (a) => CORE.test(a.title) || CORE.test(a.summary || "");

export function scoreRelevance(a, trusted = false) {
  const t = countIn(CORE, a.title);
  const s = countIn(CORE, a.summary);
  const b = countIn(CORE, a.fullText);
  a.relevance = 3 * t + 1.5 * s + 0.5 * Math.min(b, 6);
  a.basis = t ? "headline" : s ? "snippet" : b >= 2 ? "article body" : trusted ? "ice-cream feed" : "";
  return !!a.basis;
}

function isPromo(a) {
  const d = (a.sourceDomain || "").toLowerCase();
  return PROMO_DOMAINS.some((p) => d === p || d.endsWith("." + p)) || PROMO_TITLE.test(a.title);
}

function regionOf(a) {
  const d = (a.sourceDomain || "").toLowerCase();
  for (const x of INDIA_DOMAINS) {
    if ((x.startsWith(".") && d.endsWith(x)) || d === x || d.endsWith("." + x)) return "India";
  }
  return INDIA_RE.test(`${a.title} ${a.summary || ""} ${(a.fullText || "").slice(0, 800)}`) ? "India" : "Global";
}

function categorise(a) {
  const body = (a.fullText || "").slice(0, 6000);
  const head = [], bod = [];
  for (const { name, res } of CATEGORY_RES) {
    let h = 0, b = 0;
    for (const re of res) {
      if (re.test(a.title)) h += 3;
      if (a.summary && re.test(a.summary)) h += 1.5;
      if (body && re.test(body)) b += 1;
    }
    head.push([name, h]);
    bod.push([name, b]);
  }
  const tags = head.filter(([, s]) => s > 0).map(([n]) => n);
  if (tags.length) return { category: head.reduce((best, x) => (x[1] > best[1] ? x : best))[0], tags };
  const strong = bod.filter(([, s]) => s >= 3);
  if (strong.length) {
    const best = strong.reduce((b, x) => (x[1] > b[1] ? x : b))[0];
    return { category: best, tags: [best] };
  }
  return { category: DEFAULT_CATEGORY, tags: [] };
}

export function enrich(a) {
  const text = [a.title, a.summary, a.fullText].filter(Boolean).join("\n");
  a.isPromo = isPromo(a);
  a.region = regionOf(a);
  Object.assign(a, a.isPromo ? { category: PROMO_CATEGORY, tags: [PROMO_CATEGORY] } : categorise(a));
  a.flavours = findTerms(FLAVOUR_LEX, text);
  a.ingredients = findTerms(INGREDIENT_LEX, text);
  a.brands = findTerms(BRAND_LEX, text);
  a.formats = findTerms(FORMAT_LEX, text);
  a.ownBrand = !!(OWN_RE && OWN_RE.test(text));
  return a;
}

// ---------------------------------------------------------------------------
// De-duplication
// ---------------------------------------------------------------------------
const normTitle = (t) => (String(t || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(" ");

export function canonicalUrl(url) {
  try {
    const u = new URL(url);
    let host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    const path = u.pathname.replace(/\/amp\/?$/, "").replace(/\/+$/, "") || "/";
    for (const k of [...u.searchParams.keys()]) {
      if (/^utm_|^(ocid|cmpid|fbclid|gclid|ref|ref_src|oc|src|from)$/i.test(k)) u.searchParams.delete(k);
    }
    const q = u.searchParams.toString();
    return `${host}${path}${q ? "?" + q : ""}`;
  } catch {
    return String(url || "").toLowerCase();
  }
}

export function mergeDuplicates(items) {
  const byKey = new Map();
  const out = [];
  for (const it of items) {
    it.foundBy = [...new Set([...(it.foundBy || []), it.query])];
    const keys = [];
    if (it.url && !isGoogleNewsLink(it.url)) keys.push("u:" + canonicalUrl(it.url));
    const nt = normTitle(it.title);
    if (nt) keys.push("t:" + nt + "|" + (it.sourceDomain || it.source || "").toLowerCase());
    const hit = keys.map((k) => byKey.get(k)).find(Boolean);
    if (!hit) {
      out.push(it);
      keys.forEach((k) => byKey.set(k, it));
      continue;
    }
    hit.foundBy = [...new Set([...hit.foundBy, ...it.foundBy])];
    if (isGoogleNewsLink(hit.url) && !isGoogleNewsLink(it.url)) {
      hit.url = it.url;
      hit.sourceDomain = it.sourceDomain || hit.sourceDomain;
    }
    if ((it.summary || "").length > (hit.summary || "").length) hit.summary = it.summary;
    if (it.published && (!hit.published || it.published < hit.published)) hit.published = it.published;
    if (it.edition === "IN") hit.edition = "IN";
    keys.forEach((k) => { if (!byKey.has(k)) byKey.set(k, hit); });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Story clustering (TF-IDF on headlines, greedy against cluster centroids)
// ---------------------------------------------------------------------------
const STOP = new Set(`a an the and or but of to in on at for from by with without as is are was were be been being it its this
that these those into over after before about than then so if not no yes you your we our they their them he she his her i me my
will would can could should may might must has have had do does did just also more most very new how why what when where who
which all any some up down out off here there now today get gets got make makes made says said say via amid while ice cream creams
icecream icecreams frozen dessert desserts india indian indians us uk news update latest know need check watch video photos read
full top best first one two three year years day days week weeks s`.split(/\s+/));

function stem(t) {
  for (const suf of ["'s", "ing", "ers", "ies", "ied", "ed", "es", "s"]) {
    if (t.endsWith(suf) && t.length - suf.length >= 3) return t.slice(0, -suf.length) + (suf === "ies" || suf === "ied" ? "y" : "");
  }
  return t;
}

export function tokens(text) {
  return (String(text || "").toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}₹]+(?:'[a-z]+)?/gu) || [])
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);
}

function vectorise(items) {
  const docs = items.map((it) => tokens(`${it.title} ${(it.summary || "").slice(0, 160)}`));
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const n = Math.max(docs.length, 1);
  return docs.map((d) => {
    const tf = new Map();
    for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
    const v = new Map();
    let norm = 0;
    for (const [t, c] of tf) {
      const w = (1 + Math.log(c)) * Math.log((1 + n) / (1 + df.get(t)));
      v.set(t, w);
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [t, w] of v) v.set(t, w / norm);
    return v;
  });
}

export function clusterStories(items, threshold = 0.35, mergeThreshold = 0.28) {
  if (!items.length) return [];
  const t0 = new Date(0);
  const order = items.map((_, i) => i).sort((a, b) => (items[a].published || t0) - (items[b].published || t0));
  const vecs = vectorise(items);
  const centroids = [], members = [], index = new Map();

  for (const i of order) {
    const v = vecs[i];
    const cands = new Set();
    for (const t of v.keys()) for (const c of index.get(t) || []) cands.add(c);
    let best = -1, bestSim = 0;
    for (const c of cands) {
      const cent = centroids[c];
      let dot = 0, cn = 0;
      for (const [t, w] of v) dot += w * (cent.get(t) || 0);
      if (dot <= 0) continue;
      for (const x of cent.values()) cn += x * x;
      const sim = dot / (Math.sqrt(cn) || 1);
      if (sim > bestSim) { best = c; bestSim = sim; }
    }
    if (best >= 0 && bestSim >= threshold) {
      members[best].push(i);
      const cent = centroids[best];
      for (const [t, w] of v) {
        cent.set(t, (cent.get(t) || 0) + w);
        if (!index.has(t)) index.set(t, new Set());
        index.get(t).add(best);
      }
    } else {
      centroids.push(new Map(v));
      members.push([i]);
      for (const t of v.keys()) {
        if (!index.has(t)) index.set(t, new Set());
        index.get(t).add(centroids.length - 1);
      }
    }
  }

  // Second pass: merge clusters whose centroids point at the same event (one recall written up
  // 80 different ways ends up as a handful of first-pass clusters).
  const unit = centroids.map((cent) => {
    let n = 0;
    for (const x of cent.values()) n += x * x;
    n = Math.sqrt(n) || 1;
    return new Map([...cent].map(([t, w]) => [t, w / n]));
  });
  const catOf = members.map((idxs) => {
    const tally = new Map();
    for (const i of idxs) if (items[i].category) tally.set(items[i].category, (tally.get(items[i].category) || 0) + 1);
    const best = [...tally.entries()].sort((x, y) => y[1] - x[1])[0];
    return best && best[1] >= idxs.length * 0.6 ? best[0] : null;
  });
  const parent = centroids.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const bySize = centroids.map((_, i) => i).sort((a, b) => members[b].length - members[a].length);
  for (let x = 0; x < bySize.length; x++) {
    const a = bySize[x];
    if (members[a].length < 2) continue; // only grow stories that already have several articles
    for (let y = 0; y < bySize.length; y++) {
      const b = bySize[y];
      if (a === b || find(a) === find(b)) continue;
      let dot = 0;
      const [small, big] = unit[a].size < unit[b].size ? [unit[a], unit[b]] : [unit[b], unit[a]];
      for (const [t, w] of small) dot += w * (big.get(t) || 0);
      // Two sizeable groups in the same (specific) category can merge on a looser match:
      // e.g. "Recall on frozen dessert pints" x57 and "So Delicious recalls dessert over stones" x26.
      const sameTopic = members[b].length >= 3 && catOf[a] && catOf[a] === catOf[b] && catOf[a] !== DEFAULT_CATEGORY;
      if (dot >= mergeThreshold || (sameTopic && dot >= 0.15)) parent[find(b)] = find(a);
    }
  }
  const mergedMembers = new Map();
  members.forEach((idxs, c) => {
    const root = find(c);
    if (!mergedMembers.has(root)) mergedMembers.set(root, []);
    mergedMembers.get(root).push(...idxs);
  });
  const finalCentroids = [...mergedMembers.keys()].map((root) => {
    const cent = new Map();
    for (const i of mergedMembers.get(root)) for (const [t, w] of vecs[i]) cent.set(t, (cent.get(t) || 0) + w);
    return cent;
  });
  members.length = 0;
  centroids.length = 0;
  for (const [k, root] of [...mergedMembers.keys()].entries()) {
    members.push(mergedMembers.get(root));
    centroids.push(finalCentroids[k]);
  }

  const clusters = members.map((idxs, c) => {
    const cent = centroids[c];
    let cn = 0;
    for (const x of cent.values()) cn += x * x;
    cn = Math.sqrt(cn) || 1;
    const score = (i) => {
      let dot = 0;
      for (const [t, w] of vecs[i]) dot += w * (cent.get(t) || 0);
      const it = items[i];
      return dot / cn + (isGoogleNewsLink(it.url) ? 0 : 0.05) + (it.summary ? 0.03 : 0);
    };
    return idxs.map((i) => ({ i, s: score(i) })).sort((a, b) => b.s - a.s).map(({ i }) => items[i]);
  });
  const latest = (cl) => Math.max(...cl.map((it) => (it.published || t0).getTime()));
  clusters.sort((a, b) => b.length - a.length || latest(b) - latest(a));
  clusters.forEach((cl, k) => cl.forEach((it) => { it.storyId = `S${k + 1}`; it.storySize = cl.length; }));
  return clusters;
}

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------
export function localDay(date, tzOffsetMin = 330) {
  if (!date) return "";
  return new Date(date.getTime() + tzOffsetMin * 60000).toISOString().slice(0, 10);
}

export function termTable(articles, field, { windowStart, midpoint, catalogue, groups } = {}) {
  const rows = new Map();
  const sorted = [...articles].sort((a, b) => b.storySize - a.storySize || b.relevance - a.relevance);
  for (const a of sorted) {
    if (a.isPromo) continue;
    for (const term of a[field]) {
      if (!rows.has(term)) {
        rows.set(term, { term, group: groups?.[term] || "", count: 0, india: 0, global: 0, recent: 0, earlier: 0,
          inCatalogue: !!catalogue?.has(term), examples: [], _stories: new Set() });
      }
      const r = rows.get(term);
      r.count += 1;
      r[a.region === "India" ? "india" : "global"] += 1;
      if (a.published && midpoint) {
        if (a.published >= midpoint) r.recent += 1;
        else if (!windowStart || a.published >= windowStart) r.earlier += 1;
      }
      if (r.examples.length < 3 && !r._stories.has(a.storyId)) {
        r._stories.add(a.storyId);
        r.examples.push({ title: a.title, url: a.url, source: a.source });
      }
    }
  }
  return [...rows.values()]
    .map(({ _stories, ...r }) => ({ ...r, stories: _stories.size }))
    .sort((a, b) => b.stories - a.stories || b.count - a.count || b.recent - a.recent);
}

export { INGREDIENT_GROUP, DEFAULT_CATEGORY, PROMO_CATEGORY, CATEGORIES };
