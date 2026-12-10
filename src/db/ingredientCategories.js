// Which part of an ice cream an ingredient is: the documented mapping table behind the compare view's ingredient
// shares (MAPPING below is also printed on the "How we compare" page, rule by rule).
//
// Rules are checked in order and the first match wins, so "milk chocolate" is cocoa, "cocoa butter" is cocoa,
// "peanut butter" is nuts, "coconut milk" is fruit, "butter oil" is milk fat, "natural butter flavouring" is a
// flavouring (other), "vegetable oil" is vegetable fat. Keywords cover the languages the sources use most (en, fr, de,
// it, es, nl) and Indian names. An ingredient no rule matches is "unmapped": it is shown as such, never folded into
// another group.
//
// Shares per product (categoryShares): a group's share is the sum of the percentages printed for its ingredients, and
// it exists only when EVERY ingredient of that group has a usable percentage (declared on the pack; or, when estimates
// are allowed, Open Food Facts' estimate). A group with no ingredient on the label is 0 ("none listed"). Anything
// else is null ("not stated"), never a guess.

export const CATEGORIES = ["dairy", "milkFat", "vegFat", "sugar", "cocoa", "fruit", "nuts", "stabilisers", "other", "unmapped"];
export const CATEGORY_LABELS = {
  dairy: "Milk solids / dairy",
  milkFat: "Milk fat",
  vegFat: "Vegetable fat",
  sugar: "Sugar",
  cocoa: "Cocoa",
  fruit: "Fruit",
  nuts: "Nuts",
  stabilisers: "Stabilisers / emulsifiers",
  other: "Other (water, egg, flavourings, cereals, salt, …)",
  unmapped: "Unmapped (no rule matched)",
};

/** [category, regular expression, what it covers]: in order; the first match wins. */
export const MAPPING = [
  ["other", /^\s*(water|eau|wasser|acqua|agua|drinking water|potable water)\b/, "water (the name starts with it)"],
  ["other", /ar[ôo]me|aroma|flavou?r|extrait|extract|\bvanill|vanille|vaniglia|essence/, "flavourings, flavour extracts, vanilla"],
  ["stabilisers", /\be\s?-?(322|4\d\d|14[0-5]\d)[a-z]?\b|[ée]mulsi|stabili[sz]|thicken|gelling|g[ée]lifiant|\bgums?\b|\bgomme|guar|carob|caroube|locust bean|johannisbrot|carrag|l[ée]cith|mono-? ?(and|et|und|e|y)? ?di-?glyc|monoglyc|diglyc|pectin|pektin|pettina|gelatin|g[ée]latine|\bagar|alginat|xanthan|cellulose|\btara\b|[ée]paississ|addensant|estabiliz|espesant|emulgator|verdickung|bindemittel|polysorbat|sorbitan|starch|amidon|st[äa]rke|amido|almid[óo]n/, "stabilisers, emulsifiers, thickeners, gelling agents, starches, lecithin (E322), E400–E499, modified starches (E1400–E1452)"],
  ["cocoa", /cocoa|cacao|kakao|chocolat|cioccolat|schokol|chocola|\bchoc\b/, "cocoa, cocoa butter, chocolate"],
  ["nuts", /\bnuts?\b|hazelnut|almond|amande|mandel|mandorl|almendr|noisette|haseln|nocciol|avellan|pist[aà]ch|pistazie|\bpista\b|cashew|\bkaju\b|walnut|\bnoix\b(?! de coco)|walnu|pecan|p[ée]can|peanut|arachide|cacahu|erdnuss|macadamia|\bbadam\b|praline|pralin|marzipan|nougat|gianduja/, "nuts, nut pastes, praline"],
  ["vegFat", /coconut (oil|fat)|(huile|graisse|mati[èe]re grasse) de (noix de )?(coco|coprah|palme)|kokos(?:nuss)?(fett|[öo]l)|olio di (cocco|palma)|aceite de (coco|palma)|copra|palm/, "coconut and palm oils and fats"],
  ["fruit", /coconut|\bcoco\b|noix de coco|kokos|cocco|\bcoco rallado|fruit|frucht|frutt|fruta|fraise|strawberr|erdbeer|fragol|fresa|raspberr|framboise|himbeer|lampon|frambuesa|mango|mangue|banan|lemon|citron|zitron|limon|\blime|orange|arancia|naranja|apple|pomme|apfel|\bmela\b|manzana|cherr|cerise|kirsch|cilieg|cereza|blueberr|myrtille|heidelbeer|mirtill|blackcurrant|cassis|johannisbeer|passion|maracuja|peach|p[êe]che|pfirsich|\bpesca\b|apricot|abricot|aprikos|albicocc|\bpear\b|poire|\bbirne\b|pineapple|ananas|grape|\braisin|traube|\buva\b|berr(y|ies)|\bbaies\b|beeren|\bplum|prune|pflaume|\bfigs?\b|figue|kiwi|melon|watermelon|past[èe]que|lychee|litchi|guava|goyave|papaya|pomegranate|grenade|\bdates?\b|datte|sitaphal|custard apple|chikoo|chiku|sapota|jamun|alphonso|\byuzu|purée|puree|p[üu]ree|juice|\bjus\b|\bsaft\b|succo|zumo/, "fruit, coconut, fruit purées and juices"],
  ["milkFat", /milk ?fat|butter(?! ?milk)|beurre|burro|mantequilla|\bghee\b|anhydrous milk|mati[èe]re grasse (lacti|de lait|butyr)|milchfett|grasso (del latte|butirr)|grasa l[áa]ctea|cream fat|butterfat|butter oil/, "butter, milk fat, ghee, butter oil"],
  ["other", /\bacid|acide|s[äa]ure|[áa]cido|acidity|regulator|correcteur/, "acids and acidity regulators"],
  ["dairy", /milk|\blait|milch|\blatte|leche|\bmelk|cream|cr[èe]me|\bsahne|\bpanna|\bnata\b|whey|lactos|lactos[ée]rum|\bmolke|siero|suero|yog(h)?o?urt|yaourt|joghurt|casein|cas[ée]in|skim|[ée]cr[ée]m[ée]|magermilch|khoa|khoya|\bmawa\b|paneer|\bcurd|condensed|buttermilk|babeurre|quark|fromage blanc|mascarpone|ricotta|cheese|fromage|k[äa]se|formaggio|queso|dairy|lattiero/, "milk, cream, milk powder, whey, khoa, cheese, yoghurt"],
  ["vegFat", /\boils?\b|\bfats?\b|huile|graisse|mati[èe]re grasse|\b[öo]l\b|[öo]le\b|fett(?:e|en)?(?![a-zäöü])|grass[io]|grasa|aceite|olio|\bpalm|coconut fat|kokosfett|shea|karit[ée]|sunflower|tournesol|sonnenblum|girasol|rapeseed|colza|raps|canola|\bsoy(a|bean)? oil|vegetal|v[ée]g[ée]tal|pflanzlich|vegetale/, "vegetable oils and fats"],
  ["sugar", /sugar|sucre|zucker|zucchero|az[úu]car|\bsuiker|sucrose|saccharose|glucose|glukose|dextrose|fructose|fruktose|syrup|sirop|sirup|sciroppo|jarabe|stroop|honey|\bmiel\b|honig|\bmiele|invert|maltodextrin|maltose|jaggery|\bgur\b|treacle|molass|m[ée]lasse|caramel|karamell|isomalt|sorbitol|maltitol|erythritol|xylitol|stevia|sucralose|aspartam|acesulfam/, "sugars, syrups, honey, sweeteners"],
  ["other", /\beggs?\b|œufs?|\boeufs?\b|\bei\b|eigelb|\buova?\b|\bhuevos?\b|yolk|jaune d|albumen/, "eggs, egg yolk"],
  ["other", /\bsalt\b|\bsel\b|\bsalz|\bsale\b|\bsal\b|sodium chloride/, "salt"],
  ["other", /flour|farine|mehl|farina|harina|wheat|bl[ée]\b|weizen|barley|orge|gerste|\brice\b|\briz\b|\boat|avoine|hafer|biscuit|cookie|wafer|gaufrette|cake|brownie|cereal|c[ée]r[ée]ale|malt|crumb|cone|cornet/, "cereals, flour, biscuit, wafer, cake pieces"],
  ["other", /colou?r|colorant|farbstoff|colorante|carotene|carot[èe]ne|annatto|curcumin|turmeric|beetroot|paprika extract|\be\s?-?1[0-9]\d\b|spirulina/, "colours, E100–E199"],
  ["other", /saffron|kesar|safran|zafferano|azafr[áa]n|cardamom|elaichi|cardamome|cinnamon|cannelle|zimt|ginger|gingembre|ingwer|nutmeg|clove|pepper|spice|[ée]pice|gew[üu]rz|rose|gulkand|kewra|mint|menthe|minze|coffee|caf[ée]|kaffee|\btea\b|\bth[ée]\b|matcha/, "spices, saffron, rose, coffee, tea"],
  ["other", /\be\s?-?[23]\d\d[a-z]?\b|vitamin|mineral|calcium|iron|zinc|antioxidant|ascorb|tocopher|preservative|conservat|sorbate|benzoate|raising|carbonate|leaven|baking|yeast|levure|hefe|rum|liqueur|liquor|alcohol|alcool|whisk|brandy|wine|\bvin\b/, "vitamins, minerals, preservatives, antioxidants, acids (E200–E399), raising agents, alcohol"],
];

/** The category of one ingredient (its name as printed, and its Open Food Facts taxonomy id when known). */
export function ingredientCategory(name, taxonomyId = null) {
  const printed = String(name ?? "").normalize("NFKC").toLowerCase();
  const text = `${printed} ${String(taxonomyId ?? "").replace(/^[a-z]{2}:/, "").replace(/-/g, " ")}`;
  for (const [cat, re] of MAPPING) if (re.test(cat === "other" && re === MAPPING[0][1] ? printed : text)) return cat;
  return "unmapped";
}

// ------------------------------------------------------------------------------------------- the whole label
// "Products listing vegetable fat" and "stabilisers / emulsifiers listed" read the full ingredient text, compound
// ingredients included: coconut oil inside "chocolate coating (sugar, coconut oil, …)" is on the label too.
const CLASS_WORD = /^(?:stabili[sz]ers?|stabilisants?|stabili[sz]ing agents?|emulsifiers?|[ée]mulsifiants?|emulsifying agents?|thickeners?|thickening agents?|[ée]paississants?|gelling agents?|g[ée]lifiants?|emulgator(?:en)?|stabilisator(?:en)?|verdickungsmittel|geliermittel|addensanti?|emulsionanti?|stabilizzanti?|gelificanti?|espesantes?|emulsionantes?|estabilizantes?|gelificantes?|(?:stabili[sz]ers?|emulsifiers?|thickeners?)(?: and | & |\/)(?:stabili[sz]ers?|emulsifiers?|thickeners?))$/;
const ALLERGEN_TAIL = /\.\s*(?:may contain|contains? (?:milk|nuts?|soy|wheat|egg|gluten|traces)|allergen|peut contenir|kann spuren|f[üu]r allergene|siehe fettgedruckt|pu[òo] contenere|puede contener|traces? of)\b[\s\S]*$/i;

/**
 * The ingredients printed on a label, compound ingredients unpacked: [{ name, depth, hasChildren }].
 * "Stabilisers (E412, E410)" -> Stabilisers (depth 0, hasChildren), E412 (1), E410 (1); "emulsifier: lecithin" the same.
 */
export function labelTerms(text) {
  const body = String(text ?? "").replace(ALLERGEN_TAIL, "").replace(/[_*]/g, "");
  const out = [];
  let depth = 0;
  let colon = 0; // "class: member" opens a level that the next comma at the same bracket depth doesn't close
  let buf = "";
  const flush = (next) => {
    const name = buf.replace(/\(?\s*[<>]?\s*\d+(?:[.,]\d+)?\s*%\s*\)?/g, " ").replace(/\s+/g, " ").replace(/^[\s.\-–—]+|[\s.\-–—]+$/g, "").replace(/^(?:and|&|et|und|e|y|ed)\s+/i, "").trim();
    buf = "";
    const ins = /^(?:ins\s*)?(\d{3,4}[a-z]?)(?:\s*\(?[ivx]+\)?)?$/i.exec(name);
    if (ins && depth + colon > 0) out.push({ name: `E${ins[1]}`, depth: depth + colon, hasChildren: false, printed: name });
    else if (name && /\p{L}/u.test(name)) out.push({ name, depth: depth + colon, hasChildren: next === "(" || next === "[" || next === ":" });
  };
  for (const ch of body) {
    if (ch === "(" || ch === "[") { flush(ch); depth++; }
    else if (ch === ")" || ch === "]") { flush(ch); depth = Math.max(0, depth - 1); colon = 0; }
    else if (ch === ":") { flush(ch); colon = 1; }
    else if (ch === "," || ch === ";") { flush(ch); if (ch === ";" ) colon = 0; }
    else if (ch === "." ) { flush(ch); colon = 0; }
    else buf += ch;
  }
  flush(null);
  return out;
}

/** From the label text: { vegFat: [names], stabilisers: [names] }. A class word with members counts its members. */
export function labelFacts(text) {
  const terms = labelTerms(text);
  const vegFat = [];
  const stabilisers = [];
  for (const t of terms) {
    const cat = ingredientCategory(t.name);
    if (cat === "vegFat") vegFat.push(t.name);
    if (cat === "stabilisers" && !(t.hasChildren && CLASS_WORD.test(t.name.toLowerCase().trim()))) stabilisers.push(t.name);
  }
  // An additive printed twice (inside a compound ingredient and again on its own) is one additive.
  const key = (n) => n.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/g, "");
  const distinct = (list) => list.filter((n, i) => list.findIndex((m) => key(m) === key(n)) === i);
  return { terms: terms.length, vegFat: distinct(vegFat), stabilisers: distinct(stabilisers) };
}

/** The documented table as plain data: [{ order, category, label, covers, pattern }]. */
export function mappingTable() {
  return MAPPING.map(([category, re, covers], i) => ({ order: i + 1, category, label: CATEGORY_LABELS[category], covers, pattern: re.source }));
}

/**
 * Group shares of one product: rows [{ name, taxonomyId, percent, percentKind, usable }] where `usable` says whether
 * this row's percentage may be used (the caller decides: declared only, or declared + estimated).
 * Returns { shares: { category: number | null }, kinds: { category: "declared" | "estimated" | "none" | null },
 * members: { category: [row] }, total, notStated } or null when the ingredient list is empty or the usable
 * percentages add up to more than 100.5 % (inconsistent data).
 */
export function categoryShares(rows) {
  if (!rows?.length) return null;
  const members = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  for (const r of rows) members[r.category || ingredientCategory(r.name, r.taxonomyId)].push(r);
  const shares = {};
  const kinds = {};
  for (const c of CATEGORIES) {
    const list = members[c];
    if (!list.length) {
      shares[c] = 0;
      kinds[c] = "none";
    } else if (list.every((r) => r.usable && r.percent != null)) {
      shares[c] = round1(list.reduce((s, r) => s + Number(r.percent), 0));
      kinds[c] = list.every((r) => r.percentKind === "declared") ? "declared" : "estimated";
    } else {
      shares[c] = null;
      kinds[c] = null;
    }
  }
  const total = round1(CATEGORIES.reduce((s, c) => s + (shares[c] ?? 0), 0));
  if (total > 100.5) return null;
  return { shares, kinds, members, total, notStated: round1(Math.max(0, 100 - total)) };
}

const round1 = (x) => Math.round(x * 10) / 10;
