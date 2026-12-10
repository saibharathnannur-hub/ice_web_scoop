// Checks the compare panel's HTML against the API's numbers (used by test/compare.mjs and scripts/verify-compare.js):
//   1. every chart mark (data-chart) has the exact value of the table cell for the same metric, and of the API
//   2. every table number (data-value) is exactly the API metric's value; "ok" cells always have a value
//   3. every radar point equals the ranking table's pillar score for that item
//   4. no table cell shows a digit outside a sourced number (data-src / data-score), apart from names and notes
//   5. no "NaN", "undefined", "null" or "[object" anywhere
// Returns a list of problems (empty = all good) and counts of what was checked.

const ATTR = /([a-z-]+)="([^"]*)"/g;
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function attrsOf(tag) {
  const out = {};
  for (const m of tag.matchAll(ATTR)) out[m[1]] = unesc(m[2]);
  return out;
}
const tagsWith = (html, attr) => [...html.matchAll(new RegExp(`<[a-z]+[^>]*\\s${attr}="[^"]*"[^>]*>`, "g"))].map((m) => attrsOf(m[0]));

function metricAt(data, ref) {
  const [key, mode, field, brand] = ref.split("|");
  const item = data.items.find((i) => i.key === key);
  const views = brand ? item?.brands?.find((b) => String(b.id) === brand)?.views : item?.views;
  return views?.[mode]?.metrics?.[field];
}

export function checkPanel(CompareCore, data, { modes = ["verified", "all"], weights, off = [] } = {}) {
  const problems = [];
  const counts = { charts: 0, cells: 0, radar: 0, groups: 0 };
  for (const mode of modes) {
    for (const g of CompareCore.groupItems(data.items)) {
      counts.groups++;
      const html = CompareCore.renderGroup(g, { mode, weights: weights || CompareCore.DEFAULT_WEIGHTS, off });
      const where = `${mode}/${g.type}`;
      if (/\bNaN\b|undefined|\bnull\b|\[object/.test(html.replace(/<[^>]+>/g, " "))) problems.push(`${where}: NaN / undefined / null / [object in the text`);

      const cells = tagsWith(html, "data-src").filter((a) => a.class === "num");
      const byRef = new Map();
      for (const c of cells) {
        counts.cells++;
        const m = metricAt(data, c["data-src"]);
        if (!m) {
          problems.push(`${where}: cell ${c["data-src"]} has no metric in the API answer`);
          continue;
        }
        if (c["data-status"] !== m.status) problems.push(`${where}: cell ${c["data-src"]} status ${c["data-status"]} ≠ API ${m.status}`);
        if (m.status === "ok" && c["data-value"] !== String(m.value)) problems.push(`${where}: cell ${c["data-src"]} shows ${c["data-value"]} ≠ API ${m.value}`);
        if (m.status !== "ok" && c["data-value"] !== "") problems.push(`${where}: cell ${c["data-src"]} has a value without data`);
        const prev = byRef.get(c["data-src"]);
        if (prev != null && prev !== c["data-value"]) problems.push(`${where}: two cells for ${c["data-src"]} disagree (${prev} vs ${c["data-value"]})`);
        byRef.set(c["data-src"], c["data-value"]);
      }

      for (const ch of tagsWith(html, "data-chart")) {
        if (ch["data-chart"] === "radar") continue;
        counts.charts++;
        const ref = ch["data-src"];
        const m = metricAt(data, ref);
        if (!m || m.status !== "ok") problems.push(`${where}: chart ${ref} drawn without an ok metric`);
        else if (ch["data-value"] !== String(m.value)) problems.push(`${where}: chart ${ref} = ${ch["data-value"]} ≠ API ${m.value}`);
        if (!byRef.has(ref)) problems.push(`${where}: chart ${ref} has no table cell`);
        else if (byRef.get(ref) !== ch["data-value"]) problems.push(`${where}: chart ${ref} = ${ch["data-value"]} ≠ table ${byRef.get(ref)}`);
      }

      const score = CompareCore.scoreItems(g.items, weights || CompareCore.DEFAULT_WEIGHTS, { off, type: g.type });
      const scoreCells = tagsWith(html, "data-score").filter((a) => a.class === "num" && a["data-pillar"]);
      for (const pt of tagsWith(html, "data-chart").filter((a) => a["data-chart"] === "radar")) {
        counts.radar++;
        const row = score.items.find((r) => r.key === pt["data-item"]);
        const cellV = scoreCells.find((c) => c["data-score"] === pt["data-item"] && c["data-pillar"] === pt["data-pillar"])?.["data-value"];
        if (!row?.ranked) problems.push(`${where}: radar for unranked ${pt["data-item"]}`);
        else if (pt["data-value"] !== String(row.pillars[pt["data-pillar"]])) problems.push(`${where}: radar ${pt["data-item"]}/${pt["data-pillar"]} = ${pt["data-value"]} ≠ score ${row.pillars[pt["data-pillar"]]}`);
        if (cellV !== pt["data-value"]) problems.push(`${where}: radar ${pt["data-item"]}/${pt["data-pillar"]} = ${pt["data-value"]} ≠ table ${cellV}`);
      }

      // Unsourced digits in table cells: drop sourced numbers, names, notes and buttons, then look for digits.
      for (const m of html.matchAll(/<table[^>]*data-table="([a-z]+)"[\s\S]*?<\/table>/g)) {
        for (const td of m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)) {
          let rest = td[1];
          for (let k = 0; k < 4; k++) rest = rest.replace(/<span class="num"[^>]*>(?:(?!<span class="num")[\s\S])*?<\/span>(\s*<\/span>)?/g, "");
          rest = rest.replace(/<strong>[\s\S]*?<\/strong>|<div class="cmp-sub">[\s\S]*?<\/div>|<button[\s\S]*?<\/button>|<[^>]+>/g, "");
          if (/\d/.test(rest)) problems.push(`${where}: ${m[1]} table cell has a number without a source: "${rest.trim().slice(0, 60)}"`);
        }
      }
    }
  }
  return { problems, counts };
}
