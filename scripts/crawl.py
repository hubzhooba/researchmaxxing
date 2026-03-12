#!/usr/bin/env python3
"""Two-tier URL fetcher. Light (requests+BS4) or heavy (crawl4ai). Returns JSON to stdout."""

import json
import re
import sys

MAX_CONTENT = 100_000  # 100KB truncation

# Browser-like headers to reduce 403s
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate',
    'DNT': '1',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'max-age=0',
}

# Elements to remove — navigation, chrome, ads, non-content
STRIP_TAGS = [
    'script', 'style', 'nav', 'footer', 'header', 'aside', 'noscript',
    'svg', 'iframe', 'form', 'button', 'input', 'select', 'textarea',
]

# CSS class/id patterns that indicate non-content boilerplate
BOILERPLATE_PATTERNS = re.compile(
    r'(cookie|consent|banner|popup|modal|overlay|sidebar|widget|social|share|'
    r'related|recommended|newsletter|subscribe|signup|sign-up|advertisement|'
    r'ad-|ads-|advert|promo|comment|comments|disqus|footer|nav|menu|breadcrumb|'
    r'toolbar|topbar|bottom-bar|masthead)',
    re.IGNORECASE
)

# Patterns for lines that are likely boilerplate text
BOILERPLATE_LINES = re.compile(
    r'^(share|tweet|pin|email|print|copy link|follow us|subscribe|'
    r'sign up|log in|sign in|register|advertisement|sponsored|'
    r'read more|see also|related articles|you may also like|'
    r'table of contents|skip to content|jump to|'
    r'accept cookies|cookie policy|privacy policy|terms of service|'
    r'all rights reserved|©|\d+ min read|mins? read|'
    r'close menu|open menu|toggle|search|menu|×)$',
    re.IGNORECASE
)


def clean_content(lines):
    """Remove boilerplate lines from extracted text."""
    cleaned = []
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        # Skip very short lines that look like UI elements
        if len(stripped) <= 3 and not stripped[0].isalpha():
            continue
        # Skip lines matching boilerplate patterns
        if BOILERPLATE_LINES.match(stripped):
            continue
        cleaned.append(stripped)
    return cleaned


def extract_article(soup):
    """Try to find the main article content, falling back to full body."""
    from bs4 import BeautifulSoup

    # Try article-specific selectors (most specific first)
    for selector in [
        'article',
        '[role="main"]',
        'main',
        '.post-content', '.article-content', '.entry-content',
        '.post-body', '.article-body', '.story-body',
        '#content', '.content',
    ]:
        found = soup.select_one(selector)
        if found:
            text = found.get_text(separator='\n', strip=True)
            if len(text) > 200:
                return found, text
    # Fallback: full body
    return soup.body or soup, (soup.body or soup).get_text(separator='\n', strip=True)


def strip_boilerplate_elements(root):
    """Remove boilerplate elements within a subtree."""
    # Remove standard non-content tags
    for tag in root(STRIP_TAGS):
        tag.decompose()

    # Remove elements with boilerplate class/id names, but only if they're
    # small (< 500 chars of text). This avoids killing content wrappers that
    # happen to have a boilerplate-ish class like "has-share-float".
    to_remove = []
    for el in root.find_all(True):
        if el.attrs is None:
            continue
        matched = False
        classes = el.get('class')
        if classes and BOILERPLATE_PATTERNS.search(' '.join(classes)):
            matched = True
        if not matched:
            el_id = el.get('id', '')
            if el_id and BOILERPLATE_PATTERNS.search(el_id):
                matched = True
        if matched and len(el.get_text(strip=True)) < 500:
            to_remove.append(el)

    for el in to_remove:
        el.decompose()


def light_crawl(url):
    import requests
    from bs4 import BeautifulSoup

    session = requests.Session()
    session.headers.update(HEADERS)
    resp = session.get(url, timeout=20, allow_redirects=True)
    resp.raise_for_status()

    soup = BeautifulSoup(resp.text, 'html.parser')
    title = soup.title.string.strip() if soup.title and soup.title.string else ''

    # Extract article FIRST (before any stripping can destroy it)
    article_el, _ = extract_article(soup)

    # Then strip boilerplate WITHIN the article subtree only
    strip_boilerplate_elements(article_el)

    text = article_el.get_text(separator='\n', strip=True)
    lines = clean_content(text.splitlines())
    content = '\n'.join(lines)[:MAX_CONTENT]

    return {
        'url': resp.url,  # Use final URL after redirects
        'title': title,
        'content_md': content,
        'method_used': 'light',
        'content_length': len(content),
    }


def heavy_crawl(url):
    try:
        import asyncio
        from crawl4ai import AsyncWebCrawler
    except ImportError:
        raise RuntimeError('crawl4ai not installed. Install with: pip install crawl4ai && playwright install')

    async def _crawl():
        async with AsyncWebCrawler() as crawler:
            result = await crawler.arun(url=url)
            content = (result.markdown or '')[:MAX_CONTENT]
            return {
                'url': url,
                'title': result.metadata.get('title', '') if result.metadata else '',
                'content_md': content,
                'method_used': 'heavy',
                'content_length': len(content),
            }

    return asyncio.run(_crawl())


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--url', required=True)
    parser.add_argument('--method', default='auto', choices=['light', 'heavy', 'auto'])
    args = parser.parse_args()

    try:
        if args.method == 'heavy':
            result = heavy_crawl(args.url)
        elif args.method == 'light':
            result = light_crawl(args.url)
        else:  # auto
            result = light_crawl(args.url)
            if result['content_length'] < 200:
                try:
                    result = heavy_crawl(args.url)
                except Exception:
                    pass  # stick with light result
    except Exception as e:
        print(json.dumps({'error': str(e)}), file=sys.stderr)
        sys.exit(1)

    print(json.dumps(result))
