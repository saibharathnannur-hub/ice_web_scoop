// Everything the News & Trends report knows about ice cream: what counts as relevant,
// which region an article belongs to, how to categorise it, and the flavours / ingredients /
// brands it looks for. Every entry is a case-insensitive regular expression; word boundaries
// are added automatically, so "mango" never matches "mangosteen".
//
// Edit freely - adding a flavour or brand here is all it takes for it to show up in reports.

// An article is kept only if one of these appears in its headline or snippet
// (or at least twice in the article body when "read articles in full" is on).
export const CORE_TERMS = [
  "ice[- ]?creams?", "icecreams?", "gelatos?", "gelateria", "kulfis?", "frozen desserts?", "frozen treats?",
  "frozen novelt(?:y|ies)", "sorbets?", "soft[- ]serves?", "frozen yog(?:h)?urts?", "froyo", "popsicles?",
  "ice lolly|ice lollies|ice pops?|ice candy|ice candies", "sundaes?", "falooda", "affogato",
  "creamer(?:y|ies)", "scoop shops?", "mochi ice",
];

// Brands that only make ice cream: a headline naming one counts as ice-cream news even without the words
// "ice cream" (e.g. "Vadilal faces distribution reset", "Havmor MD on premiumisation").
export const ICE_CREAM_BRANDS = [
  "havmor", "vadilal", "kwality wall'?s", "baskin[- ]robbins?", "hocco", "hangyo", "naturals ice ?cream",
  "bombay creamery", "arun ice ?creams?", "cream ?bell", "go zero", "apsara ice", "dairy day", "top ?n ?town",
  "huber (?:&|and) holly", "giani'?s", "noto ice ?cream", "magnum ice cream", "\\(micc\\)", "froneri",
  "ben (?:&|and) jerry'?s", "h[aä]agen[- ]dazs", "breyers", "blue bell creameries", "jeni'?s splendid", "salt (?:&|and) straw",
  "van leeuwen", "halo top", "talenti", "graeter'?s", "carvel", "cold stone", "dairy queen", "so delicious",
];

// Headlines matching these are dropped (false positives seen in testing).
export const EXCLUDE = [
  "gel to inr|price today|crypto|binance|token price|coinmarketcap",
  "ice cube",
];

// Publishers that mostly put out paid "market size" press releases.
export const PROMO_DOMAINS = [
  "fortunebusinessinsights.com", "businessresearchinsights.com", "marketgrowthreports.com",
  "marketresearchfuture.com", "openpr.com", "einpresswire.com", "imarcgroup.com", "marketsandmarkets.com",
  "researchandmarkets.com", "globalgrowthinsights.com", "precedenceresearch.com", "expertmarketresearch.com",
  "mordorintelligence.com", "grandviewresearch.com", "custommarketinsights.com", "databridgemarketresearch.com",
];
export const PROMO_TITLE =
  /market size|market share|size,? share|growth report|market overview|market outlook|market forecast|market research report|\bcagr\b|market analysis|\btop \d+ best\b.*\b(machines?|makers?|freezers?|tubs?)\b/i;

// ---------------------------------------------------------------------------
// Region
// ---------------------------------------------------------------------------
export const INDIA_TERMS = [
  "india|indian|indians|bharat",
  "mumbai|delhi|new delhi|bengaluru|bangalore|chennai|hyderabad|kolkata|pune|ahmedabad|surat|jaipur|lucknow|indore|bhopal|kochi|goa|chandigarh|gurugram|noida|nagpur|vadodara|coimbatore|bengal|kerala|gujarat|maharashtra|punjab|tamil nadu|karnataka",
  "crore|lakh|₹|rs\\.? ?\\d+",
  "fssai|blinkit|zepto|instamart|swiggy|zomato|bigbasket|flipkart",
  "amul|havmor|vadilal|kwality wall|mother dairy|hocco|noto|hangyo|naturals ice cream|bombay creamery|arun icecream|cream bell|dairy day|go zero|apsara ice",
];
export const INDIA_DOMAINS = [
  ".in", "indiatimes.com", "livemint.com", "business-standard.com", "thehindu.com", "thehindubusinessline.com",
  "hindustantimes.com", "ndtv.com", "indianexpress.com", "financialexpress.com", "moneycontrol.com", "news18.com",
  "inc42.com", "entrackr.com", "yourstory.com", "afaqs.com", "exchange4media.com", "fnbnews.com",
  "curlytales.com", "mid-day.com", "deccanherald.com", "thefederal.com", "adgully.com", "bestmediainfo.com",
  "indulgexpress.com", "fortuneindia.com", "storyboard18.com", "thelogicalindian.com", "upstox.com", "siasat.com",
];

// ---------------------------------------------------------------------------
// Categories - an article can carry several tags; the highest-scoring one (earlier wins ties)
// becomes its main category.
// ---------------------------------------------------------------------------
export const CATEGORIES = [
  {
    name: "Regulation & Food Safety",
    keywords: ["fssai", "fda", "recalls?", "recalled", "recalling", "contaminat\\w*", "listeria", "salmonella",
      "foreign (?:object|material|matter)s?", "small stones", "stones in", "hard objects", "label(?:l)?ing",
      "front-of-pack", "gst", "tax(?:es)?", "ban(?:s|ned)?", "adulterat\\w*", "food safety", "standards?",
      "licen[cs]e", "court", "trademark", "lawsuit", "sue[sd]?", "regulat\\w*", "compliance", "raid(?:s|ed)?", "seized"],
  },
  {
    name: "Launches & New Flavours",
    keywords: ["launch(?:es|ed|ing)?", "introduc(?:es|ed|ing)", "unveil(?:s|ed)?", "debut(?:s|ed)?", "rolls? out",
      "new flavou?rs?", "limited[- ]edition", "seasonal", "returns", "is back", "collab\\w*", "co-brand\\w*",
      "partners? with", "teams up", "tie-?ups?", "new range", "new variant", "inspired", "brings",
      "new (?:[\\p{L}'-]+ ){1,4}flavou?rs?", "drops? new", "serves up", "unwraps?", "now available"],
  },
  {
    name: "Ingredients & Formulation",
    keywords: ["ingredients?", "formulat\\w*", "reformulat\\w*", "stabili[sz]ers?", "emulsifiers?", "sweeteners?",
      "sugar[- ]free", "no added sugar", "sugar reduction", "low[- ]sugar", "protein", "plant[- ]based",
      "dairy[- ]free", "non[- ]dairy", "vegan", "oat milk", "lactose[- ]free", "keto", "low[- ]calorie",
      "clean[- ]label", "milk solids?", "milk fat", "vegetable oil", "palm oil", "cocoa prices?", "vanilla prices?",
      "dairy prices?", "milk prices?", "allulose", "stevia", "erythritol", "carrageenan", "probiotic\\w*",
      "gut health", "glp-1", "healthier", "nutrition", "real milk", "real cream"],
  },
  {
    name: "Channels & Delivery",
    keywords: ["blinkit", "zepto", "instamart", "swiggy", "zomato", "quick[- ]commerce", "q-?commerce", "d2c",
      "direct-to-consumer", "delivery", "e-?commerce", "dark stores?", "cold chain", "freezers?", "distribution",
      "distributors?", "retail(?:ers)?", "supermarkets?", "modern trade", "general trade", "kiosks?", "franchis\\w*",
      "outlets?", "stores?", "shelf", "shelves", "amazon", "bigbasket", "flipkart"],
  },
  {
    name: "Trends & Consumer Insights",
    keywords: ["trends?", "trending", "viral", "consumers?", "gen[- ]?z", "millennials?", "survey", "study",
      "report(?:s|ed)? (?:finds|says|shows)", "preferences?", "prefer", "demand", "popular", "favou?rites?", "craze",
      "obsess\\w*", "instagram", "tiktok", "social media", "premiumi[sz]ation", "premium", "indulgence",
      "year-round", "summer", "heatwave", "weather", "nostalgi\\w*", "hacks?", "on the rise", "moment",
      "ditch(?:es|ing)?", "boom(?:ing)?", "rising", "growing appetite", "renaissance", "wellness"],
  },
  {
    name: "Market & Business",
    keywords: ["market", "industry", "sales", "revenue", "profit\\w*", "earnings", "quarter(?:ly)?", "q[1-4]",
      "share price", "shares (?:rose|fell|jumped|surged|slumped|climbed|gained|dropped)", "buy ?back", "stocks?", "ipo", "listing", "funding", "raises?", "raised", "investors?", "invest\\w*",
      "valuation", "acqui\\w*", "merger", "demerger", "deal", "expan\\w*", "crore", "billion", "million", "enters?",
      "entry", "competition", "rivals?", "price war", "pricing", "ceo", "md", "hires?", "hiring",
      "manufacturing (?:plant|facility|unit)", "new (?:plant|facility|factory)", "factory", "capacity",
      "exports?", "imports?", "tariffs?", "agm", "shareholders?", "competitors?", "capability cent(?:re|er)",
      "trade (?:fair|show)", "expo", "sigep", "iice", "dominance", "stay open", "clos(?:e|es|ed|ing|ure)",
      "shut(?:s|ting)? down", "chains?", "best-selling", "bestsell\\w*", "jobs?", "growth"],
  },
  {
    name: "Recipes, Reviews & Culture",
    keywords: ["recipes?", "how to make", "homemade", "no[- ]churn", "reviews?", "ranked", "ranking",
      "taste[- ]test\\w*", "we tried", "best ice cream", "where to (?:eat|get)", "parlou?rs?", "cafes?",
      "dessert spots?", "festival", "national ice cream", "history", "iconic", "vlogger", "chef", "food guide",
      "best of", "need more love", "catalog(?:ue)?s?", "book", "roadside", "stand", "for sale", "art(?:ist|work)?"],
  },
];
export const DEFAULT_CATEGORY = "General News";
export const PROMO_CATEGORY = "Market Reports (promotional)";

// ---------------------------------------------------------------------------
// Flavours: canonical name -> patterns
// ---------------------------------------------------------------------------
export const FLAVOURS = {
  // Classics
  "Vanilla": ["(?<!plain )vanilla"],
  "Chocolate": ["chocolate", "choco", "cocoa"],
  "Strawberry": ["strawberr(?:y|ies)"],
  "Butterscotch": ["butterscotch", "butter scotch"],
  "Cookies & Cream": ["cookies (?:and|&|n) cream", "cookies 'n' cream", "oreo"],
  "Coffee": ["coffee", "espresso", "mocha", "cappuccino", "latte"],
  "Caramel": ["(?<!salted )caramel", "dulce de leche", "toffee"],
  "Salted Caramel": ["salted caramel"],
  "Mint Chocolate Chip": ["mint choc(?:olate)? chip", "mint chocolate", "choc mint"],
  "Rocky Road": ["rocky road"],
  "Cookie Dough": ["cookie dough"],
  "Brownie / Fudge": ["brownies?", "fudge"],
  "Cheesecake": ["cheesecakes?"],
  "Tiramisu": ["tiramisu"],
  "Peanut Butter": ["peanut butter"],
  "Hazelnut / Nutella": ["hazelnut", "nutella", "gianduja"],
  "Biscoff / Speculoos": ["biscoff", "speculoos", "lotus biscuit"],
  "Birthday Cake / Funfetti": ["birthday cake", "funfetti", "cake batter"],
  "Cotton Candy / Bubblegum": ["cotton candy", "bubble ?gum", "candy floss"],
  "Rum & Raisin": ["rum (?:and|&|n) raisin", "rum raisin"],
  "Irish Cream / Boozy": ["irish cream", "baileys", "boozy", "alcohol-infused", "whisk(?:e)?y", "bourbon", "tequila", "wine ice cream"],
  "Cereal Milk": ["cereal milk", "cornflakes?", "fruity pebbles"],
  "Croissant": ["croissants?"],
  "Dubai Chocolate / Kunafa": ["dubai chocolate", "kunafa", "knafeh", "kataifi"],
  "S'mores / Marshmallow": ["s'?mores", "marshmallows?"],
  "Honey": ["honey(?:comb)?", "hot honey"],
  // Fruits
  "Mango / Alphonso": ["mango alphonso", "alphonso mango", "mangoe?s?", "alphonso", "aam ?ras", "hapus", "aam", "totapuri"],
  "Blueberry": ["blueberr(?:y|ies)"],
  "Raspberry": ["raspberr(?:y|ies)"],
  "Cherry": ["cherr(?:y|ies)"],
  "Black Currant": ["black ?currant"],
  "Lychee": ["lychees?", "litchis?"],
  "Guava": ["guavas?", "amrood"],
  "Jamun": ["kala jamun", "(?<!gulab )jamun", "java plum", "jambul", "naval pazham"],
  "Sitaphal / Custard Apple": ["sitaphal", "sitafal", "seethaphal", "sharifa", "seetha ?pazham", "custard apple"],
  "Chikoo / Sapota": ["chikoo", "chiku", "chickoo", "sapota", "sapodilla"],
  "Jackfruit": ["jackfruit"],
  "Tender Coconut": ["tender coconut", "coconut ice cream", "nariyal", "narial", "elaneer", "ilaneer"],
  "Pineapple": ["pineapples?"],
  "Orange / Citrus": ["orange(?! county)", "citrus", "lemon", "lime", "yuzu", "mandarin", "tangerine"],
  "Watermelon": ["watermelons?"],
  "Passion Fruit": ["passion ?fruit"],
  "Dragon Fruit": ["dragon ?fruit", "pitaya"],
  "Avocado": ["avocados?"],
  "Fig / Anjeer": ["figs?", "anjeer", "anjir"],
  "Banana": ["bananas?", "banoffee"],
  "Apple / Pumpkin Spice": ["apple pie", "pumpkin spice", "pumpkin", "apple cider"],
  "Berries (mixed)": ["mixed berr(?:y|ies)", "berry", "berries"],
  "Tutti Frutti": ["tutti[- ]?frutti"],
  // Indian & mithai-inspired
  // Compound flavours first: the first family that matches is the product's family ("Kesar Pista" is not just "Kesar").
  "Rajbhog": ["rajbhog", "raj bhog", "rajbhoj"],
  "Kesar Pista": ["kesar[- ]pista(?:chio)?", "pista[- ]kesar", "saffron (?:and |& )?pistachio"],
  "Kesar Badam": ["kesar[- ]badam", "badam[- ]kesar", "saffron (?:and |& )?almond"],
  "Kaju Draksh / Cashew Raisin": ["kaju[- ]?dra(?:ksh|kh|k)", "kaju kishmish", "cashew (?:and |& )?raisins?"],
  "Kesar / Saffron": ["kesar", "kesari", "zafran", "saffron"],
  "Pista / Pistachio": ["pista(?:chios?)?"],
  "Malai / Rabdi": ["malai kulfi", "malai", "rabdi", "rabri", "basundi", "khoya", "mawa"],
  "Gulab Jamun": ["gulab jamun"],
  "Rasmalai / Rasgulla": ["ras ?malai", "rasgull?as?", "rosogollas?"],
  "Paan": ["meetha paan", "paan", "betel"],
  "Rose / Gulkand": ["gulkand", "gulqand", "rose petals?", "rose[- ]flavou?r(?:ed)?", "rose ice[- ]?cream", "rose kulfi", "rose milk", "rose ?water", "rose and cardamom"],
  "Cardamom / Elaichi": ["cardamom", "elaichi"],
  "Chai / Filter Coffee": ["chai", "masala tea", "filter kaapi", "filter coffee"],
  "Jaggery / Gud": ["jaggery", "gud", "gur"],
  "Chaat / Tamarind / Khatta-Meetha": ["chaat", "tamarind", "imli", "khatta[- ]meetha", "chatpata"],
  "Modak / Festive Mithai": ["modaks?", "kaju katli", "jalebi", "ladoos?", "laddoos?", "halwa", "mithai", "shrikhand", "mishti doi", "sandesh", "kheer", "payasam", "phirni"],
  "Badam / Almond": ["badam", "almonds?"],
  "Kaju / Cashew": ["kaju", "cashews?"],
  "Dry Fruit": ["dry ?fruits?", "dryfruit", "american nuts", "nutty"],
  "Kulfi": ["kulfis?", "matka kulfi"],
  "Falooda": ["falooda", "faluda"],
  "Thandai": ["thandai"],
  // Global trend flavours
  "Matcha / Green Tea": ["matcha", "green tea"],
  "Ube": ["ube"],
  "Black Sesame": ["black sesame", "sesame"],
  "Mochi": ["mochi"],
  "Savoury (miso, olive oil, cheese...)": ["miso", "savou?ry", "olive oil", "cheese ice cream", "parmesan", "pickle", "soy sauce", "veggies?", "vegetables?"],
  "Spicy / Swicy": ["spicy", "swicy", "chil(?:l)?i", "jalape[nñ]o", "gochujang", "sriracha", "hot sauce", "black pepper", "peri[- ]peri"],
  "Lavender / Floral": ["lavender", "hibiscus", "elderflower", "earl grey", "jasmine"],
  "Cinnamon / Spice": ["cinnamon", "nutmeg", "ginger", "star anise", "clove"],
  "Date / Khajur": ["medjool", "khajur", "date palm", "date syrup", "dates (?:and|&)"],
};

// ---------------------------------------------------------------------------
// Ingredients & formulation themes: group -> { canonical name -> patterns }
// ---------------------------------------------------------------------------
export const INGREDIENTS = {
  "Dairy": {
    "Milk / Cream": ["whole milk", "fresh cream", "real (?:milk|cream|dairy)", "dairy cream", "heavy cream", "milk and cream", "100% (?:real )?milk"],
    "Milk Solids / Powder": ["milk solids?", "milk powder", "skim(?:med)? milk powder", "smp", "milk fat", "butter ?fat", "milkfat"],
    "A2 / Buffalo / Special Milk": ["a2 milk", "a2 ghee", "buffalo milk", "camel milk", "goat milk", "desi cow"],
    "Khoya / Mawa": ["khoya", "khoa", "mawa"],
  },
  "Plant-based & Free-from": {
    "Plant-based (general)": ["plant[- ]based", "vegan", "dairy[- ]free", "non[- ]dairy"],
    "Oat Milk": ["oat ?milk", "oat-based", "oatly"],
    "Almond / Cashew Base": ["almond milk", "cashew milk", "cashew-based", "almond-based"],
    "Coconut Milk / Cream": ["coconut milk", "coconut cream", "coconut-based"],
    "Lactose-free": ["lactose[- ]free"],
  },
  "Sweeteners": {
    "Sugar Reduction": ["sugar reduction", "less sugar", "low[- ]sugar", "reduced sugar", "no added sugar", "sugar[- ]free", "zero sugar"],
    "Stevia / Monk Fruit": ["stevia", "monk ?fruit"],
    "Allulose / Erythritol / Polyols": ["allulose", "erythritol", "maltitol", "sorbitol", "xylitol", "polyols?", "sugar alcohols?"],
    "Jaggery / Natural Sugars": ["jaggery", "coconut sugar", "date sugar", "date syrup", "honey-sweetened"],
    "Sucralose / Artificial": ["sucralose", "aspartame", "acesulfame", "artificial sweeteners?"],
    "Glucose / Corn Syrup": ["glucose syrup", "corn syrup", "dextrose", "invert sugar", "liquid glucose"],
  },
  "Stabilisers & Emulsifiers": {
    "Stabilisers (general)": ["stabili[sz]ers?"],
    "Emulsifiers (general)": ["emulsifiers?"],
    "Guar / Locust Bean / Xanthan": ["guar gum", "locust bean gum", "carob bean gum", "xanthan", "tara gum"],
    "Carrageenan": ["carrageenan"],
    "Gelatin / Pectin / CMC": ["gelatin(?:e)?", "pectin", "carboxymethyl ?cellulose", "cmc", "cellulose gum"],
    "Mono- & Diglycerides / Lecithin": ["mono- ?(?:and|&) ?diglycerides", "lecithin", "polysorbate"],
  },
  "Fats & Oils": {
    "Vegetable Oil / Palm Oil": ["vegetable (?:oil|fat)", "palm oil", "palm kernel", "hydrogenated"],
    "Coconut Oil": ["coconut oil"],
  },
  "Functional & Health": {
    "Protein / Whey": ["high[- ]protein", "protein", "whey", "casein", "pea protein", "collagen"],
    "Probiotics / Prebiotics / Fibre": ["probiotics?", "prebiotics?", "gut health", "fib(?:re|er)", "inulin"],
    "Low-calorie / Keto": ["low[- ]calorie", "keto", "light ice cream", "guilt[- ]free"],
    "GLP-1 / Weight-loss Drugs": ["glp-?1", "ozempic", "wegovy", "mounjaro"],
  },
  "Flavourings & Colours": {
    "Natural Colours": ["natural colou?rs?", "beetroot", "spirulina", "butterfly pea", "turmeric"],
    "Artificial Colours / Flavours": ["artificial colou?rs?", "artificial flavou?rs?", "synthetic colou?rs?", "red (?:no\\.? ?)?40", "dyes?"],
    "Clean Label": ["clean[- ]label", "no preservatives", "preservative[- ]free", "all[- ]natural", "real ingredients"],
  },
  "Commodities": {
    "Cocoa (prices/supply)": ["cocoa (?:prices?|costs?|supply|shortage)", "cocoa beans?"],
    "Vanilla (prices/supply)": ["vanilla (?:prices?|beans?|supply|costs?)", "natural vanilla", "vanilla extract"],
    "Milk / Dairy Prices": ["milk prices?", "dairy prices?", "milk procurement", "input costs?"],
  },
};

// ---------------------------------------------------------------------------
// Formats & packs: canonical name -> patterns
// ---------------------------------------------------------------------------
export const FORMATS = {
  "Cone": ["cones?", "cornetto"],
  "Cup": ["cups?"],
  "Stick / Bar": ["sticks?", "(?<!chocolate )(?<!candy )bars?", "choc ?bars?", "lolly", "lollies", "popsicles?", "candies"],
  "Tub / Pint / Family pack": ["tubs?", "pints?", "family packs?", "take-?home packs?", "litre packs?", "1 ?l(?:itre)? packs?"],
  "Sandwich": ["sandwich(?:es)?"],
  "Sundae / Scoop shop": ["sundaes?", "scoops?", "parlou?rs?", "scoop shops?", "gelateria"],
  "Soft serve / Shake": ["soft[- ]serves?", "shakes?", "thick ?shakes?", "frozen yog(?:h)?urt", "froyo"],
  "Mochi / Bites": ["mochi", "bites", "minis?"],
  "Cake / Dessert combo": ["ice cream cakes?", "brownie sundae", "croissant", "waffles?", "affogato", "falooda"],
  "Kulfi / Matka": ["kulfis?", "matka"],
  "Packaging / Sustainability": ["packaging", "paper-based", "recyclable", "tetra pak", "plastic"],
  "Price point (₹10 / low-price)": ["₹ ?10", "rs\\.? ?10(?!\\d)", "10-cent", "low[- ]price", "affordable", "sachet"],
};

// ---------------------------------------------------------------------------
// Brands: canonical name -> patterns
// ---------------------------------------------------------------------------
export const BRANDS = {
  // India
  "Amul": ["amul"],
  "Kwality Wall's": ["kwality wall'?s", "kwality walls"],
  "Havmor": ["havmor"],
  "Vadilal": ["vadilal"],
  "Mother Dairy": ["mother dairy"],
  "Baskin Robbins": ["baskin[- ]robbins?"],
  "Naturals": ["naturals ice ?cream", "natural ice cream"],
  "Hocco": ["hocco"],
  "NOTO": ["noto"],
  "Hangyo": ["hangyo"],
  "Bombay Creamery (Reliance)": ["bombay creamery", "reliance consumer", "rcpl", "reliance (?:enters|ice ?cream)"],
  "Arun / Hatsun": ["arun ice ?creams?", "hatsun"],
  "Cream Bell": ["cream ?bell"],
  "Go Zero": ["go zero"],
  "Apsara": ["apsara ice"],
  "Dairy Day": ["dairy day"],
  "Top n Town": ["top ?n ?town"],
  "Giani's": ["giani'?s?"],
  "Huber & Holly": ["huber (?:&|and) holly"],
  "Cold Stone Creamery": ["cold stone"],
  "London Dairy": ["london dairy"],
  "Moishi": ["moishi"],
  "Scoop Wonder": ["scoop wonder"],
  "Keventers": ["keventers"],
  // Global
  "Magnum Ice Cream Company": ["magnum ice cream company", "tmicc"],
  "Magnum": ["magnum(?! ice cream company)"],
  "Unilever": ["unilever"],
  "Froneri": ["froneri"],
  "Nestle": ["nestl[eé]"],
  "Ben & Jerry's": ["ben (?:&|and) jerry'?s"],
  "Haagen-Dazs": ["h[aä]agen[- ]dazs"],
  "Breyers": ["breyers"],
  "Blue Bell": ["blue bell"],
  "Blue Bunny / Wells": ["blue bunny", "wells enterprises"],
  "Jeni's": ["jeni'?s"],
  "Salt & Straw": ["salt (?:&|and) straw"],
  "Van Leeuwen": ["van leeuwen"],
  "Halo Top": ["halo top"],
  "Talenti": ["talenti"],
  "Tillamook": ["tillamook"],
  "Graeter's": ["graeter'?s"],
  "Dairy Queen": ["dairy queen"],
  "Carvel": ["carvel"],
  "So Delicious (Danone)": ["so delicious", "danone"],
  "Oatly": ["oatly"],
  "Stewart's": ["stewart'?s"],
  "Mars (ice cream)": ["mars wrigley", "snickers ice"],
  "Tetra Pak": ["tetra pak"],
};

// Your own brand - any mention is highlighted at the top of the report.
export const OWN_BRAND = ["meetha ?pitara"];
