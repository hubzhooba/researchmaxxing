# Research ↔ LinkedIn Integration

## Overview

The Research and LinkedIn skills are independently deployable. The agent orchestrates cross-skill workflows — there is no shared code or cross-DB coupling.

## Entity Linking

The `entities` table has an optional `linkedin_prospect_id` column. This is an advisory FK — it stores the prospect ID from the LinkedIn skill's database, but there's no enforced relationship.

```bash
# Link a research entity to a LinkedIn prospect
node $RS entities link <entity_id> --linkedin-prospect-id <prospect_id>

# Find all research for a prospect
node $RS entities list --linkedin-prospect-id <prospect_id>
```

## Typical Workflow

1. **Identify prospect** — `node $LI prospects get <id>` or browse campaign targets
2. **Search** — `node $RS queries run --query "<company> news funding"`
3. **Crawl** — `node $RS pages crawl --url <relevant_url>` for each interesting result
4. **Extract** — Agent reads page content, identifies key facts, stores as entities
5. **Link** — `node $RS entities link <entity_id> --linkedin-prospect-id <prospect_id>`
6. **Personalize** — Agent uses linked entities to craft connection notes / messages

## CLI Shortcuts

```bash
LI=~/.openclaw/skills/linkedin/scripts/db.js
RS=~/.openclaw/skills/research/scripts/db.js
```
