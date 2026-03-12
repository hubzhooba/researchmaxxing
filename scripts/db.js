#!/usr/bin/env node

/**
 * Research Skill — SQLite database + CLI
 * Web research: search (DDG), crawl pages, extract entities, link to LinkedIn prospects.
 * Usage: node db.js <resource> <action> [positional...] [--option value]
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_PATH = resolve(__dirname, '../data/research.db');

const DEFAULT_SETTINGS = {
  cache_ttl_days: '7',
  crawl_delay_ms: '1000',
  default_max_results: '10',
  default_crawl_method: 'auto',
  default_region: 'wt-wt',
};

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs() {
  const args = process.argv.slice(2);
  const resource = args[0];
  const action = args[1];
  const options = {};
  const positional = [];

  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options[key] = next;
        i++;
      } else {
        options[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  // Resolve --foo-file /path → --foo with file contents
  for (const key of Object.keys(options)) {
    if (key.endsWith('-file') && typeof options[key] === 'string') {
      const baseKey = key.slice(0, -5);
      try {
        options[baseKey] = readFileSync(options[key], 'utf-8').trim();
      } catch (e) {
        die(`Cannot read file for --${key}: ${e.message}`);
      }
      delete options[key];
    }
  }

  return { resource, action, options, positional };
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

function getDb() {
  const dataDir = dirname(DB_PATH);
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  return new DatabaseSync(DB_PATH);
}

function initDb(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS queries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query TEXT NOT NULL,
      source TEXT DEFAULT 'text',
      max_results INTEGER DEFAULT 10,
      tags TEXT,
      result_count INTEGER DEFAULT 0,
      last_run_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query_id INTEGER NOT NULL REFERENCES queries(id) ON DELETE CASCADE,
      title TEXT,
      url TEXT,
      snippet TEXT,
      position INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE NOT NULL,
      title TEXT,
      content_md TEXT,
      method_used TEXT,
      content_length INTEGER DEFAULT 0,
      status TEXT DEFAULT 'success',
      error TEXT,
      crawled_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id INTEGER REFERENCES pages(id),
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT,
      context TEXT,
      confidence TEXT DEFAULT 'medium',
      linkedin_prospect_id INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_results_query ON results(query_id);
    CREATE INDEX IF NOT EXISTS idx_pages_url ON pages(url);
    CREATE INDEX IF NOT EXISTS idx_pages_status ON pages(status);
    CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
    CREATE INDEX IF NOT EXISTS idx_entities_page ON entities(page_id);
    CREATE INDEX IF NOT EXISTS idx_entities_linkedin ON entities(linkedin_prospect_id);
  `);

  // Seed default settings
  const stmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    stmt.run(k, v);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function now() {
  return new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

function out(data) {
  console.log(JSON.stringify(data, null, 2));
}

function die(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

function requireOpt(val, name) {
  if (val === undefined || val === null || val === '') die(`--${name} is required`);
  return val;
}

function parseJsonField(val) {
  if (!val) return [];
  try { return JSON.parse(val); } catch { return []; }
}

function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : DEFAULT_SETTINGS[key] || null;
}

function runPython(script, args, { noDie = false } = {}) {
  const scriptPath = resolve(__dirname, script);
  try {
    const result = execFileSync('python3', [scriptPath, ...args], {
      encoding: 'utf-8',
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(result.trim());
  } catch (e) {
    const msg = e.stderr ? e.stderr.trim() : e.message;
    if (noDie) return { error: `${script} failed: ${msg}` };
    die(`${script} failed: ${msg}`);
  }
}

/** Crawl multiple URLs in parallel via crawl_batch.py */
function crawlBatch(urls, method = 'auto') {
  if (!urls.length) return [];
  const scriptPath = resolve(__dirname, 'crawl_batch.py');
  try {
    const result = execFileSync('python3', [
      scriptPath, '--urls', JSON.stringify(urls), '--method', method,
      '--concurrency', '3',
    ], {
      encoding: 'utf-8',
      timeout: 90_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(result.trim());
  } catch (e) {
    const msg = e.stderr ? e.stderr.trim() : e.message;
    return urls.map(url => ({ url, error: `batch crawl failed: ${msg}` }));
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function handleQueries(db, action, options, positional) {
  switch (action) {
    case 'run': {
      const query = requireOpt(options.query, 'query');
      const source = options.source || 'text';
      const maxResults = parseInt(options['max-results'] || getSetting(db, 'default_max_results') || '10');
      const tags = options.tags || null;

      // Call search.py
      const searchArgs = ['--query', query, '--source', source, '--max-results', String(maxResults)];
      const region = options.region || getSetting(db, 'default_region') || 'wt-wt';
      searchArgs.push('--region', region);
      if (options.timelimit) searchArgs.push('--timelimit', options.timelimit);
      const searchResults = runPython('search.py', searchArgs);

      // Upsert query
      const existing = db.prepare('SELECT id FROM queries WHERE query = ? AND source = ?').get(query, source);
      let queryId;
      if (existing) {
        queryId = existing.id;
        db.prepare(`
          UPDATE queries SET max_results = ?, tags = COALESCE(?, tags), result_count = ?,
          last_run_at = ?, updated_at = ? WHERE id = ?
        `).run(maxResults, tags, searchResults.length, now(), now(), queryId);
        // Clear old results
        db.prepare('DELETE FROM results WHERE query_id = ?').run(queryId);
      } else {
        const info = db.prepare(`
          INSERT INTO queries (query, source, max_results, tags, result_count, last_run_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(query, source, maxResults, tags, searchResults.length, now(), now());
        queryId = Number(info.lastInsertRowid);
      }

      // Insert results
      const insertResult = db.prepare(`
        INSERT INTO results (query_id, title, url, snippet, position) VALUES (?, ?, ?, ?, ?)
      `);
      searchResults.forEach((r, i) => {
        insertResult.run(queryId, r.title || '', r.url || r.href || '', r.snippet || r.body || '', i + 1);
      });

      const rows = db.prepare('SELECT * FROM results WHERE query_id = ? ORDER BY position').all(queryId);
      return out({ query_id: queryId, query, source, result_count: rows.length, results: rows });
    }

    case 'list': {
      const tag = options.tag;
      const limit = parseInt(options.limit || '20');
      let sql = 'SELECT * FROM queries';
      const params = [];
      if (tag) {
        sql += " WHERE tags LIKE ?";
        params.push(`%${tag}%`);
      }
      sql += ' ORDER BY updated_at DESC LIMIT ?';
      params.push(limit);
      return out(db.prepare(sql).all(...params));
    }

    case 'get': {
      const id = positional[0];
      if (!id) die('Query ID required: queries get <id>');
      const query = db.prepare('SELECT * FROM queries WHERE id = ?').get(id);
      if (!query) die(`Query ${id} not found`);
      const results = db.prepare('SELECT * FROM results WHERE query_id = ? ORDER BY position').all(id);
      return out({ ...query, results });
    }

    case 'rerun': {
      const id = positional[0];
      if (!id) die('Query ID required: queries rerun <id>');
      const query = db.prepare('SELECT * FROM queries WHERE id = ?').get(id);
      if (!query) die(`Query ${id} not found`);
      // Rerun via the run handler
      options.query = query.query;
      options.source = query.source;
      options['max-results'] = String(query.max_results);
      return handleQueries(db, 'run', options, positional);
    }

    case 'delete': {
      const id = positional[0];
      if (!id) die('Query ID required: queries delete <id>');
      const row = db.prepare('SELECT id, query FROM queries WHERE id = ?').get(id);
      if (!row) die(`Query ${id} not found`);
      db.prepare('DELETE FROM results WHERE query_id = ?').run(id);
      db.prepare('DELETE FROM queries WHERE id = ?').run(id);
      return out({ deleted: true, id: parseInt(id), query: row.query });
    }

    default:
      die(`Unknown queries action: ${action}\nAvailable: run, list, get, rerun, delete`);
  }
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

function handleResults(db, action, options, positional) {
  switch (action) {
    case 'list': {
      const queryId = requireOpt(options['query-id'], 'query-id');
      return out(db.prepare('SELECT * FROM results WHERE query_id = ? ORDER BY position').all(queryId));
    }

    case 'get': {
      const id = positional[0];
      if (!id) die('Result ID required: results get <id>');
      const row = db.prepare('SELECT * FROM results WHERE id = ?').get(id);
      if (!row) die(`Result ${id} not found`);
      return out(row);
    }

    case 'find': {
      const url = requireOpt(options.url, 'url');
      const rows = db.prepare('SELECT * FROM results WHERE url LIKE ?').all(`%${url}%`);
      return out(rows);
    }

    default:
      die(`Unknown results action: ${action}\nAvailable: list, get, find`);
  }
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function handlePages(db, action, options, positional) {
  switch (action) {
    case 'crawl': {
      const url = requireOpt(options.url, 'url');
      const method = options.method || getSetting(db, 'default_crawl_method') || 'auto';
      const force = options.force === true;

      // Check cache
      if (!force) {
        const ttlDays = parseInt(getSetting(db, 'cache_ttl_days') || '7');
        const cached = db.prepare(`
          SELECT * FROM pages WHERE url = ? AND status = 'success'
          AND crawled_at > datetime('now', ?)
        `).get(url, `-${ttlDays} days`);
        if (cached) {
          return out({ ...cached, from_cache: true });
        }
      }

      // Call crawl.py
      const crawlResult = runPython('crawl.py', ['--url', url, '--method', method], { noDie: true });

      if (crawlResult.error) {
        // Store failed crawl
        const existing = db.prepare('SELECT id FROM pages WHERE url = ?').get(url);
        if (existing) {
          db.prepare(`
            UPDATE pages SET status = 'failed', error = ?, crawled_at = ? WHERE id = ?
          `).run(crawlResult.error, now(), existing.id);
        } else {
          db.prepare(`
            INSERT INTO pages (url, status, error, crawled_at) VALUES (?, 'failed', ?, ?)
          `).run(url, crawlResult.error, now());
        }
        die(`Crawl failed: ${crawlResult.error}`);
      }

      // Upsert page
      const existing = db.prepare('SELECT id FROM pages WHERE url = ?').get(url);
      let pageId;
      if (existing) {
        pageId = existing.id;
        db.prepare(`
          UPDATE pages SET title = ?, content_md = ?, method_used = ?,
          content_length = ?, status = 'success', error = NULL, crawled_at = ?
          WHERE id = ?
        `).run(crawlResult.title, crawlResult.content_md, crawlResult.method_used,
               crawlResult.content_length, now(), pageId);
      } else {
        const info = db.prepare(`
          INSERT INTO pages (url, title, content_md, method_used, content_length, status, crawled_at)
          VALUES (?, ?, ?, ?, ?, 'success', ?)
        `).run(url, crawlResult.title, crawlResult.content_md, crawlResult.method_used,
               crawlResult.content_length, now());
        pageId = Number(info.lastInsertRowid);
      }

      const page = db.prepare('SELECT * FROM pages WHERE id = ?').get(pageId);
      return out({ ...page, from_cache: false });
    }

    case 'get': {
      const id = positional[0];
      if (!id) die('Page ID required: pages get <id>');
      const row = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
      if (!row) die(`Page ${id} not found`);
      if (options.summary) {
        // Return truncated content
        const summary = row.content_md ? row.content_md.slice(0, 2000) : '';
        return out({ ...row, content_md: summary, truncated: row.content_md && row.content_md.length > 2000 });
      }
      return out(row);
    }

    case 'list': {
      const status = options.status;
      let sql = 'SELECT id, url, title, method_used, content_length, status, error, crawled_at FROM pages';
      const params = [];
      if (status) {
        sql += ' WHERE status = ?';
        params.push(status);
      }
      sql += ' ORDER BY crawled_at DESC LIMIT 50';
      return out(db.prepare(sql).all(...params));
    }

    case 'stale': {
      const ttlDays = parseInt(getSetting(db, 'cache_ttl_days') || '7');
      const rows = db.prepare(`
        SELECT id, url, title, crawled_at FROM pages
        WHERE status = 'success' AND crawled_at <= datetime('now', ?)
        ORDER BY crawled_at ASC
      `).all(`-${ttlDays} days`);
      return out(rows);
    }

    case 'find': {
      const url = requireOpt(options.url, 'url');
      const row = db.prepare('SELECT * FROM pages WHERE url LIKE ?').get(`%${url}%`);
      if (!row) die(`Page not found for url: ${url}`);
      return out(row);
    }

    case 'delete': {
      const id = positional[0];
      if (!id) die('Page ID required: pages delete <id>');
      const row = db.prepare('SELECT id, url FROM pages WHERE id = ?').get(id);
      if (!row) die(`Page ${id} not found`);
      db.prepare('DELETE FROM pages WHERE id = ?').run(id);
      return out({ deleted: true, id: parseInt(id), url: row.url });
    }

    default:
      die(`Unknown pages action: ${action}\nAvailable: crawl, get, list, stale, find, delete`);
  }
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

function handleEntities(db, action, options, positional) {
  switch (action) {
    case 'list': {
      let sql = 'SELECT * FROM entities WHERE 1=1';
      const params = [];
      if (options.type) { sql += ' AND type = ?'; params.push(options.type); }
      if (options['page-id']) { sql += ' AND page_id = ?'; params.push(options['page-id']); }
      if (options['linkedin-prospect-id']) { sql += ' AND linkedin_prospect_id = ?'; params.push(options['linkedin-prospect-id']); }
      sql += ' ORDER BY created_at DESC LIMIT 100';
      return out(db.prepare(sql).all(...params));
    }

    case 'add': {
      const pageId = requireOpt(options['page-id'], 'page-id');
      const type = requireOpt(options.type, 'type');
      const name = requireOpt(options.name, 'name');
      const value = options.value || null;
      const context = options.context || null;
      const confidence = options.confidence || 'medium';

      // Verify page exists
      const page = db.prepare('SELECT id FROM pages WHERE id = ?').get(pageId);
      if (!page) die(`Page ${pageId} not found`);

      const info = db.prepare(`
        INSERT INTO entities (page_id, type, name, value, context, confidence) VALUES (?, ?, ?, ?, ?, ?)
      `).run(pageId, type, name, value, context, confidence);
      const entity = db.prepare('SELECT * FROM entities WHERE id = ?').get(Number(info.lastInsertRowid));
      return out(entity);
    }

    case 'find': {
      const name = requireOpt(options.name, 'name');
      const rows = db.prepare('SELECT * FROM entities WHERE name LIKE ?').all(`%${name}%`);
      return out(rows);
    }

    case 'link': {
      const id = positional[0];
      if (!id) die('Entity ID required: entities link <id> --linkedin-prospect-id <pid>');
      const prospectId = requireOpt(options['linkedin-prospect-id'], 'linkedin-prospect-id');
      const row = db.prepare('SELECT id FROM entities WHERE id = ?').get(id);
      if (!row) die(`Entity ${id} not found`);
      db.prepare('UPDATE entities SET linkedin_prospect_id = ? WHERE id = ?').run(prospectId, id);
      const entity = db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
      return out(entity);
    }

    case 'delete': {
      const id = positional[0];
      if (!id) die('Entity ID required: entities delete <id>');
      const row = db.prepare('SELECT id, name, type FROM entities WHERE id = ?').get(id);
      if (!row) die(`Entity ${id} not found`);
      db.prepare('DELETE FROM entities WHERE id = ?').run(id);
      return out({ deleted: true, id: parseInt(id), name: row.name, type: row.type });
    }

    default:
      die(`Unknown entities action: ${action}\nAvailable: list, add, find, link, delete`);
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function handleSettings(db, action, options, positional) {
  switch (action) {
    case 'list': {
      return out(db.prepare('SELECT * FROM settings ORDER BY key').all());
    }

    case 'set': {
      const key = positional[0];
      if (!key) die('Key required: settings set <key> --value <val>');
      const value = requireOpt(options.value, 'value');
      db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, value, now());
      return out({ key, value });
    }

    default:
      die(`Unknown settings action: ${action}\nAvailable: list, set`);
  }
}

// ---------------------------------------------------------------------------
// Quick
// ---------------------------------------------------------------------------

function handleQuick(db, action, options, positional) {
  switch (action) {
    case 'dashboard': {
      const totalQueries = db.prepare('SELECT COUNT(*) as cnt FROM queries').get().cnt;
      const recentQueries = db.prepare('SELECT id, query, source, result_count, last_run_at FROM queries ORDER BY updated_at DESC LIMIT 5').all();
      const totalPages = db.prepare('SELECT COUNT(*) as cnt FROM pages').get().cnt;
      const successPages = db.prepare("SELECT COUNT(*) as cnt FROM pages WHERE status = 'success'").get().cnt;
      const failedPages = db.prepare("SELECT COUNT(*) as cnt FROM pages WHERE status = 'failed'").get().cnt;
      const ttlDays = parseInt(getSetting(db, 'cache_ttl_days') || '7');
      const stalePages = db.prepare(`
        SELECT COUNT(*) as cnt FROM pages WHERE status = 'success' AND crawled_at <= datetime('now', ?)
      `).get(`-${ttlDays} days`).cnt;
      const totalEntities = db.prepare('SELECT COUNT(*) as cnt FROM entities').get().cnt;
      const entityTypes = db.prepare('SELECT type, COUNT(*) as count FROM entities GROUP BY type ORDER BY count DESC').all();
      const linkedEntities = db.prepare('SELECT COUNT(*) as cnt FROM entities WHERE linkedin_prospect_id IS NOT NULL').get().cnt;

      return out({
        queries: { total: totalQueries, recent: recentQueries },
        pages: { total: totalPages, success: successPages, failed: failedPages, stale: stalePages },
        entities: { total: totalEntities, linked_to_linkedin: linkedEntities, by_type: entityTypes },
      });
    }

    case 'research': {
      const query = requireOpt(options.query, 'query');
      const doCrawl = options.crawl === true;
      const doExtract = options.extract === true;

      // Step 1: Search
      const searchResult = handleQueriesRun(db, query, options);

      // Step 2: Crawl top results in parallel (if --crawl)
      const crawledPages = [];
      if (doCrawl && searchResult.results) {
        const topResults = searchResult.results.slice(0, 3);
        const urlsToCrawl = topResults.map(r => r.url).filter(Boolean);
        const method = options.method || getSetting(db, 'default_crawl_method') || 'auto';
        const batchResults = crawlBatch(urlsToCrawl, method);

        for (const crawlResult of batchResults) {
          const url = crawlResult.url;
          if (crawlResult.error) {
            crawledPages.push({ url, error: crawlResult.error });
            continue;
          }
          // Upsert page
          const existing = db.prepare('SELECT id FROM pages WHERE url = ?').get(url);
          let pageId;
          if (existing) {
            pageId = existing.id;
            db.prepare(`
              UPDATE pages SET title = ?, content_md = ?, method_used = ?,
              content_length = ?, status = 'success', error = NULL, crawled_at = ? WHERE id = ?
            `).run(crawlResult.title, crawlResult.content_md, crawlResult.method_used,
                   crawlResult.content_length, now(), pageId);
          } else {
            const info = db.prepare(`
              INSERT INTO pages (url, title, content_md, method_used, content_length, status, crawled_at)
              VALUES (?, ?, ?, ?, ?, 'success', ?)
            `).run(url, crawlResult.title, crawlResult.content_md, crawlResult.method_used,
                   crawlResult.content_length, now());
            pageId = Number(info.lastInsertRowid);
          }
          crawledPages.push({ page_id: pageId, url, title: crawlResult.title,
                              content_length: crawlResult.content_length, method: crawlResult.method_used });
        }
      }

      return out({
        query: searchResult.query,
        query_id: searchResult.query_id,
        results: searchResult.results,
        crawled_pages: crawledPages,
        hint: doExtract ? 'Use entities add to extract data from crawled pages' : undefined,
      });
    }

    case 'prospect-research': {
      // All-in-one: search + parallel crawl + generate LinkedIn search queries
      const query = requireOpt(options.query, 'query');
      const roles = options.roles || 'HR,Sales';
      const region = options.region || getSetting(db, 'default_region') || 'wt-wt';

      // Step 1: Search for companies/context
      options.source = options.source || 'text';
      const searchResult = handleQueriesRun(db, query, options);

      // Step 2: Parallel crawl top 3 results
      const topResults = (searchResult.results || []).slice(0, 3);
      const urlsToCrawl = topResults.map(r => r.url).filter(Boolean);
      const method = options.method || getSetting(db, 'default_crawl_method') || 'auto';
      const batchResults = urlsToCrawl.length ? crawlBatch(urlsToCrawl, method) : [];

      const crawledPages = [];
      for (const crawlResult of batchResults) {
        const url = crawlResult.url;
        if (crawlResult.error) {
          crawledPages.push({ url, error: crawlResult.error });
          continue;
        }
        const existing = db.prepare('SELECT id FROM pages WHERE url = ?').get(url);
        let pageId;
        if (existing) {
          pageId = existing.id;
          db.prepare(`
            UPDATE pages SET title = ?, content_md = ?, method_used = ?,
            content_length = ?, status = 'success', error = NULL, crawled_at = ? WHERE id = ?
          `).run(crawlResult.title, crawlResult.content_md, crawlResult.method_used,
                 crawlResult.content_length, now(), pageId);
        } else {
          const info = db.prepare(`
            INSERT INTO pages (url, title, content_md, method_used, content_length, status, crawled_at)
            VALUES (?, ?, ?, ?, ?, 'success', ?)
          `).run(url, crawlResult.title, crawlResult.content_md, crawlResult.method_used,
                 crawlResult.content_length, now());
          pageId = Number(info.lastInsertRowid);
        }
        crawledPages.push({ page_id: pageId, url, title: crawlResult.title,
                            content_length: crawlResult.content_length, method: crawlResult.method_used });
      }

      // Step 3: Extract company names from crawled pages and search results
      const companies = [];
      const seenCompanies = new Set();
      // Common non-company words to filter out
      const stopWords = new Set(['top', 'best', 'list', 'guide', 'review', 'how', 'what', 'why',
        'the', 'office', 'space', 'coworking', 'rent', 'lease', 'for', 'in', 'at', 'and',
        'company', 'companies', 'provider', 'providers', 'philippines', 'manila', 'bgc']);

      function addCompany(name) {
        const clean = name.trim().replace(/[.,;:!?]+$/, '');
        if (!clean || clean.length <= 2 || clean.length >= 50) return;
        // Normalize for dedup: remove spaces, dots, hyphens
        const normalized = clean.toLowerCase().replace(/[\s.\-_]/g, '');
        if (seenCompanies.has(normalized)) return;
        if (stopWords.has(clean.toLowerCase())) return;
        // Skip entries that look like descriptions (contain commas, ampersands with spaces, or 4+ words)
        if (clean.includes(',') || (clean.includes('&') && clean.split(/\s+/).length > 3)) return;
        if (clean.split(/\s+/).length > 4) return;
        // Skip entries that are just numbers or start with common article words
        if (/^\d+/.test(clean) || /^(top|best|list|the|a|an|see|all)\s/i.test(clean)) return;
        // Skip entries ending in .com/.ph etc (aggregator names)
        if (/\.(com|ph|org|net|io|co)$/i.test(clean)) return;
        seenCompanies.add(normalized);
        // Capitalize domain-extracted names
        const formatted = clean.charAt(0).toUpperCase() + clean.slice(1);
        companies.push(formatted);
      }

      // Extract from crawled page titles (often contain company names)
      for (const page of crawledPages) {
        if (page.error || !page.title) continue;
        // Company name is usually the last part after " - " or " | "
        const parts = page.title.split(/\s*[|\-–—]\s*/);
        if (parts.length > 1) {
          addCompany(parts[parts.length - 1]); // e.g. "About Us - KMC Solutions" → "KMC Solutions"
        }
      }

      // Aggregator/directory domains to skip
      const skipDomains = new Set(['wikipedia', 'youtube', 'facebook', 'linkedin', 'yelp',
        'reddit', 'tripadvisor', 'coworker', 'thedigitalnomad', 'spot', 'workin',
        'cowork', 'lamudi', 'carousell', 'loopnet', 'craigslist', 'bing', 'google']);

      // Extract from search result titles (company name after | or -)
      for (const r of searchResult.results || []) {
        const title = r.title || '';
        const parts = title.split(/\s*[|\-–—]\s*/);
        if (parts.length > 1) {
          const lastPart = parts[parts.length - 1].trim();
          addCompany(lastPart);
        }
      }

      // Extract from URLs (only if we need more companies)
      if (companies.length < 5) {
        for (const r of searchResult.results || []) {
          try {
            const hostname = new URL(r.url).hostname.replace(/^www\./, '');
            const domainBase = hostname.split('.')[0];
            if (domainBase.length > 3 && !skipDomains.has(domainBase.toLowerCase())
                && !hostname.match(/\.(gov|edu|org)$/)) {
              addCompany(domainBase);
            }
          } catch {}
        }
      }

      // Step 4: Generate LinkedIn search queries for each role
      const roleList = roles.split(',').map(r => r.trim()).filter(Boolean);
      const linkedinSearches = [];
      for (const company of companies.slice(0, 5)) {
        for (const role of roleList) {
          linkedinSearches.push({
            company,
            role,
            linkedin_search_query: `${company} ${role}`,
          });
        }
      }

      return out({
        query: searchResult.query,
        query_id: searchResult.query_id,
        result_count: searchResult.result_count,
        results: searchResult.results,
        crawled_pages: crawledPages,
        companies_found: companies.slice(0, 5),
        linkedin_searches: linkedinSearches,
        hint: 'Use linkedin skill: node $LI searches run --query "<linkedin_search_query>" to find prospects',
      });
    }

    default:
      die(`Unknown quick action: ${action}\nAvailable: dashboard, research, prospect-research`);
  }
}

/** Helper for quick research — runs search and stores results */
function handleQueriesRun(db, query, options) {
  const source = options.source || 'text';
  const maxResults = parseInt(options['max-results'] || getSetting(db, 'default_max_results') || '10');

  const searchArgs = ['--query', query, '--source', source, '--max-results', String(maxResults)];
  const region = options.region || getSetting(db, 'default_region') || 'wt-wt';
  searchArgs.push('--region', region);
  if (options.timelimit) searchArgs.push('--timelimit', options.timelimit);
  const searchResults = runPython('search.py', searchArgs);

  const existing = db.prepare('SELECT id FROM queries WHERE query = ? AND source = ?').get(query, source);
  let queryId;
  if (existing) {
    queryId = existing.id;
    db.prepare(`
      UPDATE queries SET max_results = ?, result_count = ?, last_run_at = ?, updated_at = ? WHERE id = ?
    `).run(maxResults, searchResults.length, now(), now(), queryId);
    db.prepare('DELETE FROM results WHERE query_id = ?').run(queryId);
  } else {
    const info = db.prepare(`
      INSERT INTO queries (query, source, max_results, result_count, last_run_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(query, source, maxResults, searchResults.length, now(), now());
    queryId = Number(info.lastInsertRowid);
  }

  const insertResult = db.prepare('INSERT INTO results (query_id, title, url, snippet, position) VALUES (?, ?, ?, ?, ?)');
  searchResults.forEach((r, i) => {
    insertResult.run(queryId, r.title || '', r.url || r.href || '', r.snippet || r.body || '', i + 1);
  });

  const rows = db.prepare('SELECT * FROM results WHERE query_id = ? ORDER BY position').all(queryId);
  return { query_id: queryId, query, source, result_count: rows.length, results: rows };
}

// ---------------------------------------------------------------------------
// Main router
// ---------------------------------------------------------------------------

function main() {
  const { resource, action, options, positional } = parseArgs();

  if (!resource) {
    console.log(`Research Skill CLI
Usage: node db.js <resource> <action> [options]

Resources:
  queries     Search the web via DuckDuckGo
  results     Browse search results
  pages       Crawl and cache web pages
  entities    Extract and manage structured data
  settings    Configuration
  quick       Dashboard and all-in-one research`);
    process.exit(0);
  }

  const db = getDb();
  initDb(db);

  try {
    switch (resource) {
      case 'queries':  return handleQueries(db, action, options, positional);
      case 'results':  return handleResults(db, action, options, positional);
      case 'pages':    return handlePages(db, action, options, positional);
      case 'entities': return handleEntities(db, action, options, positional);
      case 'settings': return handleSettings(db, action, options, positional);
      case 'quick':    return handleQuick(db, action, options, positional);
      default:         die(`Unknown resource: ${resource}`);
    }
  } finally {
    db.close();
  }
}

main();
