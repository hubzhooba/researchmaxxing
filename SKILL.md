---
name: research
description: Internet research skill for web search (DuckDuckGo), page crawling, and entity extraction. Use when user asks to research companies, people, topics, or needs web context for LinkedIn outreach personalization.
---

# Research Skill

Search the web (DuckDuckGo), crawl pages (requests/BS4 or crawl4ai), extract structured entities, and link findings to LinkedIn prospects for outreach personalization.

## CLI

```bash
RS=~/.openclaw/skills/research/scripts/db.js
```

Always use the absolute path above.

**Shell quoting:** For any `--flag` that takes JSON or text with special characters, use the file variant: write the value to a temp file and pass `--flag-file /tmp/foo.json` instead of `--flag '...'`.

## Action Tiers

### Auto-execute (read-only)
`list`, `get`, `find`, `stale`, `dashboard`

### Auto-execute (write, local DB only)
`run`, `rerun`, `crawl`, `add`, `link`, `set`, `delete`, `research`

### No browser actions
This skill has no browser automation — all operations are API/HTTP based.

## Commands

### Queries — Web Search

```bash
# Search the web (calls DuckDuckGo, stores results)
node $RS queries run --query "dLocal payments funding" [--source text|news] [--max-results 10] [--region us-en] [--timelimit d|w|m|y] [--tags '["fintech"]']

# List saved queries
node $RS queries list [--tag fintech] [--limit 20]

# Get query with results
node $RS queries get <id>

# Re-run a saved query (refreshes results)
node $RS queries rerun <id>

# Delete query and its results
node $RS queries delete <id>
```

### Results — Search Results

```bash
# List results for a query
node $RS results list --query-id <id>

# Get a specific result
node $RS results get <id>

# Find results by URL
node $RS results find --url "dlocal.com"
```

### Pages — Crawl & Cache

```bash
# Crawl a URL (auto: tries light first, heavy if content < 200 chars)
node $RS pages crawl --url "https://dlocal.com" [--method light|heavy|auto] [--force]

# Get cached page content
node $RS pages get <id> [--summary]

# List crawled pages
node $RS pages list [--status success|failed|stale]

# List stale cache entries (past TTL)
node $RS pages stale

# Find page by URL
node $RS pages find --url "https://dlocal.com"

# Delete cached page
node $RS pages delete <id>
```

**Crawl methods:**
- `light` — requests + BeautifulSoup. Fast, no browser. Works for 80%+ of pages.
- `heavy` — crawl4ai (Playwright). Handles JS-rendered SPAs. Requires `pip install crawl4ai && playwright install`.
- `auto` (default) — tries light, escalates to heavy if content < 200 chars.

**Cache:** Pages cached for 7 days (configurable via `settings set cache_ttl_days`). Use `--force` to bypass.

### Entities — Extracted Data

```bash
# List entities with filters
node $RS entities list [--type person|company|email|phone|technology] [--page-id X] [--linkedin-prospect-id X]

# Add an entity (agent decides what to extract)
node $RS entities add --page-id X --type person --name "Jane Doe" [--value "jane@co.com"] [--context "CTO at dLocal"] [--confidence high]

# Find entities by name
node $RS entities find --name "dLocal"

# Link entity to LinkedIn prospect
node $RS entities link <id> --linkedin-prospect-id <prospect_id>

# Delete entity
node $RS entities delete <id>
```

### Settings

```bash
# List all settings
node $RS settings list

# Update a setting
node $RS settings set cache_ttl_days --value 14
node $RS settings set crawl_delay_ms --value 2000
node $RS settings set default_max_results --value 20
node $RS settings set default_crawl_method --value light
node $RS settings set default_region --value us-en
```

**Search options:**
- `--region` — DDG region code: `wt-wt` (global, default), `us-en`, `uk-en`, `ar-es`, `br-pt`, etc.
- `--timelimit` — Time filter: `d` (day), `w` (week), `m` (month), `y` (year)
- `--source news` — News-specific results (better with `--timelimit`)

### Quick — Dashboard & All-in-One

```bash
# Dashboard: recent queries, crawl stats, entity counts
node $RS quick dashboard

# All-in-one: search + parallel crawl top 3 + (agent extracts entities after)
node $RS quick research --query "dLocal payments" [--crawl] [--extract] [--source news] [--region us-en] [--timelimit m]

# Prospect research: search + parallel crawl + extract company names + generate LinkedIn search queries
node $RS quick prospect-research --query "coworking Philippines" [--roles "HR,Sales"] [--region us-en] [--timelimit m]
# Returns: search results, crawled pages, company names, and ready-to-use LinkedIn search queries
```

**Parallel crawling:** `quick research --crawl` and `quick prospect-research` crawl up to 3 URLs concurrently (no sequential delays). Typical time: 2-3 seconds for search + crawl.

## LinkedIn Integration Workflow

### Quick (prospect-research — 1 command)

```bash
# All-in-one: research companies → generate LinkedIn search queries
node $RS quick prospect-research --query "coworking Philippines" --roles "HR,Sales"
# → {companies_found: ["WeWork", "KMC Solutions", ...], linkedin_searches: [{linkedin_search_query: "WeWork HR"}, ...]}

# Then use LinkedIn skill to find prospects
node $LI searches run --query "WeWork HR"
```

### Detailed (multi-step)

```bash
# 1. Get prospect from LinkedIn skill
node $LI prospects get 42
# → {name: "Horacio Raviolo", company: "dLocal", ...}

# 2. Research their company
node $RS queries run --query "dLocal funding news partnerships"
node $RS pages crawl --url <top_result_url>

# 3. Extract and link findings
node $RS entities add --page-id 7 --type company --name "dLocal" --context "Series B, $20M"
node $RS entities link 15 --linkedin-prospect-id 42

# 4. Query all research for a prospect
node $RS entities list --linkedin-prospect-id 42
# → All extracted context for personalized outreach
```

## Dependencies

- `duckduckgo-search` (pip) — DDG search, no API key
- `requests` + `beautifulsoup4` (pip) — light crawl
- `crawl4ai` (pip, optional) — heavy crawl for JS-rendered pages
- `node:sqlite` (built-in Node.js) — no npm deps
