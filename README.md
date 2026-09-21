# 🍦 Ice Cream Scout

Type an ice cream brand's name (or paste its website) and get its flavors, ingredients, pack sizes and prices,
plus Zomato ratings for its outlets.

Live: https://icecream-scout.vercel.app

## How it works

A brand name is turned into links, then several sources are read and merged into one table:

| Source | What it provides | Notes |
| --- | --- | --- |
| The brand's own website | flavors, ingredients, sizes, prices | up to 3 of the brand's own sites; the main one first |
| Zomato (via Apify) | outlet ratings and review counts; menu items as a fallback | Zomato hides menu prices from logged-out visitors, so prices never come from here |
| DMart storefront API | selling price, MRP and pack size for packaged brands | blocks cloud servers, so this only fills in when running locally |
| Open Food Facts | ingredients printed on the pack | free and open (ODbL) |

The brand's own site is always preferred. The other sources are only used when the table would otherwise be
half empty, and both extraction passes are merged so a column can only ever gain data.

## News & Trends (`/news.html`)

A second page that scrapes the news about ice cream every time you search and turns it into a report on the spot.
Type a flavour, ingredient, brand or trend (or nothing, for the whole-industry pulse) and it returns:

- **Biggest stories**: articles about the same event are grouped, so 80 write-ups of one recall show as one story
- **Coverage over time**, split India / Global
- **Flavours, ingredients & formulation, brands, formats** mentioned, each with India/Global counts and a ▲▼ when
  mentions rose or fell in the newer half of the period. Flavours already in `src/myBrand.json` get a "yours" badge
- **What the coverage is about**: regulation & safety, launches, ingredients, channels (quick commerce etc.),
  trends, market & business, recipes & culture
- **Every article** in a filterable table (click any bar to filter), with **CSV downloads**
- **AI takeaways** (optional): a short briefing written by Gemini from the stories, when `GEMINI_API_KEY` is set

| Source | What it adds | Notes |
| --- | --- | --- |
| Google News RSS (India + US editions) | the bulk of results, incl. trade press via `site:` searches (ET, Mint, BS, afaqs, FoodNavigator, Dairy Foods…) | free, no key |
| Bing News RSS | extra results with real snippets and direct publisher links | free, no key |
| FoodNavigator / DairyReporter, Food Dive RSS | industry news, filtered down to ice cream | Food Dive refuses some servers |

Options: region (India / Global / both), period (3–30 days) and **Read top articles in full**, which opens the
~24 biggest stories to find flavours and ingredients mentioned in the body (slower: up to ~30 s). It respects each
site's robots.txt. Reports are cached for 15 minutes; the link in the address bar reopens the same search.

Everything the report looks for lives in `src/news/lexicon.js` (flavours, ingredients, brands, categories, what
counts as India). Add a flavour or brand there and it shows up in reports. The searches themselves are in
`src/news/sources.js`.

Tests run without internet, against real feeds captured in `test/fixtures`:

```bash
npm test                 # unit + offline report checks
npm run news:offline     # the site on http://localhost:3000 using the captured feeds
```

## Setup

```bash
npm install
cp .env.example .env   # then fill in your keys
npm start              # http://localhost:3000
```

On Windows, `npm.cmd start` works if PowerShell blocks `npm`, or double-click `start.bat`.

### Keys

All three have free tiers that need no credit card. The app degrades gracefully when one is missing.

| Variable | Used for | Free tier |
| --- | --- | --- |
| `GEMINI_API_KEY` | reading pages and building the table | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `TAVILY_API_KEY` | turning a brand name into links | 1,000 searches a month |
| `APIFY_TOKEN` | fetching Zomato from a server Zomato doesn't block | $5 credit a month |

Without `APIFY_TOKEN` the app reads Zomato directly, which works locally but not from a cloud host.

## Known limits

- **Prices are the weak column.** They appear when the brand's own site publishes them. Delivery apps hide
  prices from logged-out visitors, and DMart blocks cloud servers.
- **Scans take 25-105 seconds**, longer when the fallback sources are needed.
- **Swiggy and Blinkit are not supported.** Both block automated reading, and this app does not try to
  get around that.
- Free Gemini models hit daily limits; the app falls back through several models automatically.

## Layout

```
api/        Vercel serverless endpoints (scan, brand, zomato, sales, news, news-insights)
src/        the actual logic, shared by Vercel and the local Express server
src/news/   News & Trends: sources, feed parsing, tagging, story grouping, report building
test/       offline tests and captured feeds (not deployed)
public/     the pages: index.html (brand scanner) and news.html (News & Trends)
```
