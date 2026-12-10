// Builds review/sai_review.csv: the short list (under 50 rows) for a human review: brand/company merges, the riskiest
// flavour merges and the 20 audit spot checks, each with a recommendation.  node scripts/sai-review.js
import fs from "node:fs";
const parse = (t) => { const rows=[];let row=[],f='',q=false;for(let i=0;i<t.length;i++){const c=t[i];if(q){if(c=='"'){if(t[i+1]=='"'){f+='"';i++}else q=false}else f+=c}else if(c=='"')q=true;else if(c==','){row.push(f);f=''}else if(c=='\n'){row.push(f.replace(/\r$/,''));rows.push(row);row=[];f=''}else if(c!='\r')f+=c}if(f||row.length){row.push(f);rows.push(row)}const h=rows[0];return rows.slice(1).map(r=>Object.fromEntries(h.map((k,i)=>[k,r[i]])))};
const csv = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const rec = {
  "Gelato Boy|Gelato Bolo": "wrong: different shops, undo",
  "Glaces de Lyon|Manufacture des Belles Glaces": "check: may be the maker's trading name",
  "Mario|Mario's": "check: generic name",
  "Black Cherry|Blackberry": "wrong: different fruit, undo",
  "Pumpkin Pie|Pumpkin Spice": "wrong: different flavour, undo",
};
const out = [["priority", "what", "item", "detail", "source_or_command", "my_recommendation", "your_answer"]];
const merges = parse(fs.readFileSync("review/merge_audit.csv", "utf8"));
for (const m of merges.filter((m) => m.entity_type !== "flavour"))
  out.push([1, `${m.entity_type} merge`, `"${m.merged_name}" -> "${m.kept_name}"`, `merge ${m.merge_id}; similarity ${m.similarity}${m.similarity === "0.000" ? " (decided in a review file / variant folding)" : ""}; keeper has ${m.keeper_rows} rows; ${m.keeper_detail}`, m.undo_command, rec[`${m.kept_name}|${m.merged_name}`] || "ok: same business", ""]);
const flav = merges.filter((m) => m.entity_type === "flavour").sort((a, b) => b.keeper_rows - a.keeper_rows).slice(0, 10);
for (const m of flav) out.push([2, "flavour merge", `"${m.merged_name}" -> "${m.kept_name}"`, `merge ${m.merge_id}; similarity ${m.similarity}; ${m.keeper_rows} products; ${m.keeper_detail}`, m.undo_command, rec[`${m.kept_name}|${m.merged_name}`] || "ok: spelling variant", ""]);
for (const s of parse(fs.readFileSync("review/audit_sample.csv", "utf8")).filter((s) => s.spot_check === "yes"))
  out.push([3, `spot check (${s.source})`, s.name, s.all_match === "true" ? `all ${s.fields_compared} fields matched the source` : `mismatch: ${s.mismatches}`, s.source_url, s.all_match === "true" ? "open the URL; confirm the values" : "open the URL; is ours or the source wrong?", ""]);
fs.writeFileSync("review/sai_review.csv", out.map((r) => r.map(csv).join(",")).join("\n") + "\n");
console.log(out.length - 1, "rows");
for (const r of out.slice(1)) console.log(r[0], r[1], r[2], "|", r[5]);
