// Which part of an ice cream an ingredient is, for the compare view's ingredient ratios:
//   dairy (milk solids: milk, cream, milk powder, whey, khoa), milkFat (butter, milk fat, ghee), vegFat (vegetable
//   oils and fats), sugar (sugars, syrups, honey), cocoa, fruit, nuts, stabilisers (stabilisers, emulsifiers,
//   thickeners, gelling agents), other (water, flavourings, salt, colours, eggs, cereals, everything else).
// Rules are keyword lists in the languages the sources use most (en, fr, de, it, es, nl) plus Indian names, checked
// in order: a "milk chocolate" is cocoa, a "cocoa butter" is cocoa, a "peanut butter" is nuts, a "coconut milk" is
// fruit, a "butter oil" is milk fat, a "vegetable oil" is vegetable fat.

export const CATEGORIES = ["dairy", "milkFat", "vegFat", "sugar", "cocoa", "fruit", "nuts", "stabilisers", "other"];
export const CATEGORY_LABELS = {
  dairy: "Milk solids / dairy",
  milkFat: "Milk fat",
  vegFat: "Vegetable fat",
  sugar: "Sugar",
  cocoa: "Cocoa",
  fruit: "Fruit",
  nuts: "Nuts",
  stabilisers: "Stabilisers / emulsifiers",
  other: "Other",
};

const RULES = [
  ["stabilisers", /\be\s?-?(4\d\d|3[2-9]\d|1[0-6]\d\d)\b|[ée]mulsi|stabili[sz]|thicken|gelling|g[ée]lifiant|\bgums?\b|\bgomme|guar|carob|caroube|locust bean|johannisbrot|carrag|lecith|mono-? ?(and|et|und|e|y)? ?di-?glyc|monoglyc|diglyc|pectin|gelatin|g[ée]latine|\bagar|alginat|xanthan|cellulose|\btara\b|[ée]paississ|addensant|estabiliz|espesant|emulgator|verdickung|bindemittel|polysorbat|sorbitan/],
  ["cocoa", /cocoa|cacao|kakao|chocolat|cioccolat|schokol|chocola|\bchoc\b/],
  ["nuts", /\bnuts?\b|hazelnut|almond|amande|mandel|mandorl|almendr|noisette|haseln|nocciol|avellan|pist[aà]ch|pistazie|\bpista\b|cashew|\bkaju\b|walnut|\bnoix\b(?! de coco)|walnu|pecan|p[ée]can|peanut|arachide|cacahu|erdnuss|macadamia|\bbadam\b|praline|pralin|marzipan|nougat|gianduja/],
  ["vegFat", /coconut (oil|fat)|huile de (coco|coprah|palme)|kokos(fett|[öo]l)|olio di (cocco|palma)|aceite de (coco|palma)|copra|palm/],
  ["fruit", /coconut|\bcoco\b|noix de coco|kokos|cocco|\bcoco rallado|fruit|frucht|frutt|fruta|fraise|strawberr|erdbeer|fragol|fresa|raspberr|framboise|himbeer|lampon|frambuesa|mango|mangue|banan|lemon|citron|zitron|limon|\blime|orange|arancia|naranja|apple|pomme|apfel|\bmela\b|manzana|cherr|cerise|kirsch|cilieg|cereza|blueberr|myrtille|heidelbeer|mirtill|blackcurrant|cassis|johannisbeer|passion|maracuja|peach|p[êe]che|pfirsich|\bpesca\b|apricot|abricot|aprikos|albicocc|\bpear\b|poire|\bbirne\b|pineapple|ananas|grape|\braisin|traube|\buva\b|berr(y|ies)|\bbaies\b|beeren|\bplum|prune|pflaume|\bfigs?\b|figue|kiwi|melon|watermelon|past[èe]que|lychee|litchi|guava|goyave|papaya|pomegranate|grenade|\bdates?\b|datte|sitaphal|custard apple|chikoo|chiku|sapota|jamun|alphonso|\byuzu|purée|puree|p[üu]ree|juice|\bjus\b|\bsaft\b|succo|zumo/],
  ["milkFat", /milk ?fat|butter(?! ?milk)|beurre|burro|mantequilla|\bghee\b|anhydrous milk|mati[èe]re grasse (lacti|de lait|butyr)|milchfett|grasso (del latte|butirr)|grasa l[áa]ctea|cream fat|butterfat|butter oil/],
  ["dairy", /milk|\blait|milch|\blatte|leche|\bmelk|cream|cr[èe]me|\bsahne|\bpanna|\bnata\b|whey|lactos|lactos[ée]rum|\bmolke|siero|suero|yog(h)?o?urt|yaourt|joghurt|casein|cas[ée]in|skim|[ée]cr[ée]m[ée]|magermilch|khoa|khoya|\bmawa\b|paneer|\bcurd|condensed|buttermilk|babeurre|quark|fromage blanc|mascarpone|ricotta|cheese|fromage|k[äa]se|formaggio|queso|dairy|lactique|lattiero/],
  ["vegFat", /\boils?\b|\bfats?\b|huile|graisse|mati[èe]re grasse|\b[öo]l\b|[öo]le\b|fett|grass[io]|grasa|aceite|olio|\bpalm|coconut fat|kokosfett|shea|karit[ée]|sunflower|tournesol|sonnenblum|girasol|rapeseed|colza|raps|canola|\bsoy(a|bean)? oil|vegetal|v[ée]g[ée]tal|pflanzlich|vegetale/],
  ["sugar", /sugar|sucre|zucker|zucchero|az[úu]car|\bsuiker|sucrose|saccharose|glucose|glukose|dextrose|fructose|fruktose|syrup|sirop|sirup|sciroppo|jarabe|stroop|honey|\bmiel\b|honig|\bmiele|invert|maltodextrin|maltose|jaggery|\bgur\b|treacle|molass|m[ée]lasse|caramel|karamell|isomalt|sorbitol|maltitol|erythritol|xylitol|stevia|sucralose|aspartam|acesulfam/],
];

/** The category of one ingredient (its name as printed, and its Open Food Facts taxonomy id when known). */
export function ingredientCategory(name, taxonomyId = null) {
  const text = `${String(name ?? "")} ${String(taxonomyId ?? "").replace(/^[a-z]{2}:/, "").replace(/-/g, " ")}`
    .normalize("NFKC")
    .toLowerCase();
  // Water first: "eau", "wasser", "acqua", "agua", "water" are never one of the named parts.
  if (/^\s*(water|eau|wasser|acqua|agua|water)\b/.test(String(name ?? "").toLowerCase())) return "other";
  for (const [cat, re] of RULES) if (re.test(text)) return cat;
  return "other";
}

/**
 * Ratios of one product's top-level ingredients with percentages: rows [{ name, taxonomyId, percent, percentKind }].
 * Returns null when the known percentages cover less than MIN_COVERAGE % of the product or add up to more than
 * 100.5 % (implausible); else { ratios: { category: % }, kind: declared | estimated | mixed, covered }. The part of
 * the recipe without a percentage is counted as "other" (it is unknown, not left out).
 */
export const MIN_COVERAGE = 60;
export function productRatios(rows) {
  const withPct = (rows || []).filter((r) => r.percent != null && Number(r.percent) >= 0);
  const covered = withPct.reduce((s, r) => s + Number(r.percent), 0);
  if (covered < MIN_COVERAGE || covered > 100.5) return null;
  const ratios = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  for (const r of withPct) ratios[ingredientCategory(r.name, r.taxonomyId)] += Number(r.percent);
  ratios.other += Math.max(0, 100 - covered);
  for (const c of CATEGORIES) ratios[c] = Math.round(ratios[c] * 10) / 10;
  const kinds = new Set(withPct.map((r) => (r.percentKind === "declared" ? "declared" : "estimated")));
  return { ratios, kind: kinds.size > 1 ? "mixed" : [...kinds][0], covered: Math.round(covered) };
}
