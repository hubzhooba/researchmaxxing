# Researchmaxxing

AI-powered internet research skill for [OpenClaw](https://github.com/anthropics/openclaw). Search the web via DuckDuckGo, crawl and cache pages, extract structured entities, and feed findings into LinkedIn outreach via [Linkmaxxing](https://github.com/hubzhooba/Linkmaxxing).

## How It Works

Researchmaxxing uses DuckDuckGo for search (no API key needed) and a two-tier crawling system for page content extraction. Everything is stored in a local SQLite database — no cloud dependencies, no external APIs.

```
You <-> Claude (via OpenClaw) <-> Research Skill
                                      |
                    +---------+-------+--------+
                    |         |                |
               DuckDuckGo  Crawlers      SQLite DB
               (search)    (light/heavy) (queries, results,
                                          pages, entities)
                                              |
                                        Linkmaxxing        (optional)
                                    (prospect linking,
                                     outreach workflows)
```

## Features

### Web Search
- DuckDuckGo text and news search — no API key, no rate limits
- Region-scoped results (`us-en`, `uk-en`, `ar-es`, `br-pt`, etc.)
- Time filtering (`d` day, `w` week, `m` month, `y` year)
- Results stored and queryable in SQLite

### Two-Tier Page Crawling
- **Light** — `requests` + BeautifulSoup. Fast, no browser. Works for 80%+ of pages.
- **Heavy** — `crawl4ai` (Playwright). Handles JS-rendered SPAs. Optional dependency.
- **Auto** (default) — tries light first, escalates to heavy if content < 200 chars.

Content extraction features:
- Article-first extraction (finds `<article>`, `<main>`, `[role="main"]` before stripping)
- Boilerplate removal within article subtree only (nav, footer, cookie banners, social widgets)
- 500-char guard prevents false positives on large content wrappers
- Browser-like request headers to reduce 403s
- 100KB content truncation to prevent DB bloat
- 7-day page cache with `--force` bypass

### Parallel Batch Crawling
`crawl_batch.py` crawls multiple URLs concurrently via `asyncio` + thread pool:
- 3 URLs in parallel by default (configurable concurrency)
- No sequential delays — ~3x faster than one-at-a-time
- Used automatically by `quick research --crawl` and `quick prospect-research`

### Entity Extraction
Agent-driven entity extraction (no auto-NER in v1):
- Types: `person`, `company`, `email`, `phone`, `technology`
- Confidence levels: `high`, `medium`, `low`
- Advisory FK to LinkedIn prospects via `linkedin_prospect_id`

### Prospect Research (One Command)
```bash
node $RS quick prospect-research --query "coworking Philippines" --roles "HR,Sales" --region us-en
```

Does everything in ~3-5 seconds:
1. Search DuckDuckGo for companies/context
2. Parallel crawl top 3 results
3. Extract company names from page titles and domains (with aggregator filtering)
4. Generate ready-to-use LinkedIn search queries for each company x role

Output:
```json
{
  "companies_found": ["KMC Solutions", "WeWork", "Regus"],
  "linkedin_searches": [
    {"company": "KMC Solutions", "role": "HR", "linkedin_search_query": "KMC Solutions HR"},
    {"company": "KMC Solutions", "role": "Sales", "linkedin_search_query": "KMC Solutions Sales"},
    {"company": "WeWork", "role": "HR", "linkedin_search_query": "WeWork HR"}
  ]
}
```

## Linkmaxxing Integration

Researchmaxxing pairs with [Linkmaxxing](https://github.com/hubzhooba/Linkmaxxing) for research-driven prospecting:

```bash
RS=~/.openclaw/skills/research/scripts/db.js
LI=~/.openclaw/skills/linkedin/scripts/db.js

# 1. Research + generate LinkedIn queries (one command)
node $RS quick prospect-research --query "AI crypto tokens" --roles "CEO,CTO"

# 2. Search LinkedIn using generated queries
# (uses openclaw browser to search and extract profiles)

# 3. Link research to prospects
node $RS entities add --page-id 7 --type company --name "Bittensor" --context "AI + blockchain, $2.17B mcap"
node $RS entities link 15 --linkedin-prospect-id 42

# 4. Pull all research for a prospect
node $RS entities list --linkedin-prospect-id 42
```

The two skills use independent SQLite databases. The only link is `entities.linkedin_prospect_id` — an advisory foreign key. The agent orchestrates the workflow; no shared code, no cross-DB coupling.

## Database Schema

SQLite database at `data/research.db` (auto-created):

| Table | Purpose |
|-------|---------|
| `queries` | Saved search queries with tags and run tracking |
| `results` | Search results per query (title, url, snippet, position) |
| `pages` | Crawled page cache (url UNIQUE, markdown content, 7-day TTL) |
| `entities` | Extracted data with optional `linkedin_prospect_id` FK |
| `settings` | Key-value config (cache TTL, crawl method, region, etc.) |

## CLI Reference

```bash
RS=scripts/db.js

# Search
node $RS queries run --query "dLocal payments" [--source text|news] [--max-results 10] [--region us-en] [--timelimit d|w|m|y]
node $RS queries list [--tag fintech] [--limit 20]
node $RS queries get <id>
node $RS queries rerun <id>
node $RS queries delete <id>

# Results
node $RS results list --query-id <id>
node $RS results get <id>
node $RS results find --url "dlocal.com"

# Pages
node $RS pages crawl --url "https://dlocal.com" [--method light|heavy|auto] [--force]
node $RS pages get <id> [--summary]
node $RS pages list [--status success|failed|stale]
node $RS pages stale
node $RS pages find --url "dlocal.com"
node $RS pages delete <id>

# Entities
node $RS entities list [--type person|company|email|phone|technology] [--page-id X] [--linkedin-prospect-id X]
node $RS entities add --page-id X --type company --name "dLocal" [--value "payments"] [--context "Series B"] [--confidence high]
node $RS entities find --name "dLocal"
node $RS entities link <id> --linkedin-prospect-id <prospect_id>
node $RS entities delete <id>

# Settings
node $RS settings list
node $RS settings set cache_ttl_days --value 14
node $RS settings set default_crawl_method --value light
node $RS settings set default_region --value us-en

# Quick
node $RS quick dashboard
node $RS quick research --query "dLocal payments" [--crawl] [--extract] [--source news] [--region us-en] [--timelimit m]
node $RS quick prospect-research --query "coworking Philippines" [--roles "HR,Sales"] [--region us-en]
```

### Search Options

| Flag | Values | Description |
|------|--------|-------------|
| `--source` | `text`, `news` | Text search or news-specific results |
| `--region` | `wt-wt`, `us-en`, `uk-en`, `ar-es`, `br-pt` | DDG region code (`wt-wt` = global) |
| `--timelimit` | `d`, `w`, `m`, `y` | Time filter: day, week, month, year |
| `--max-results` | number | Max results to return (default 10) |

### Crawl Methods

| Method | Stack | Speed | JS Support |
|--------|-------|-------|------------|
| `light` | requests + BeautifulSoup | Fast (~1-3s) | No |
| `heavy` | crawl4ai (Playwright) | Slow (~10-20s) | Yes |
| `auto` | Light first, heavy fallback | Adaptive | Yes (fallback) |

## Project Structure

```
.
├── SKILL.md                    # Skill definition (loaded by OpenClaw agent)
├── README.md
├── package.json
├── scripts/
│   ├── db.js                   # SQLite database + CLI (Node.js)
│   ├── search.py               # DuckDuckGo search wrapper
│   ├── crawl.py                # Two-tier URL fetcher (light/heavy/auto)
│   └── crawl_batch.py          # Parallel batch crawler (asyncio)
├── data/
│   └── research.db             # Local SQLite database (gitignored)
└── docs/
    └── integration.md          # LinkedIn cross-skill reference
```

## Requirements

- [OpenClaw](https://github.com/anthropics/openclaw)
- Node.js 22+ (uses `node:sqlite` built-in)
- Python 3.10+
- `pip install ddgs requests beautifulsoup4`
- `pip install crawl4ai && playwright install` (optional, for JS-rendered pages)
- [Linkmaxxing](https://github.com/hubzhooba/Linkmaxxing) (optional, for LinkedIn integration)

## License

MIT
