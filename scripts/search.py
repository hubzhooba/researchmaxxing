#!/usr/bin/env python3
"""DuckDuckGo search wrapper. Returns JSON array to stdout."""

import argparse
import json

try:
    from ddgs import DDGS
except ImportError:
    from duckduckgo_search import DDGS

parser = argparse.ArgumentParser()
parser.add_argument('--query', required=True)
parser.add_argument('--source', default='text', choices=['text', 'news'])
parser.add_argument('--max-results', type=int, default=10)
parser.add_argument('--region', default='wt-wt', help='Region code (wt-wt=global, us-en, uk-en, etc.)')
parser.add_argument('--timelimit', default=None, choices=['d', 'w', 'm', 'y'],
                    help='Time filter: d=day, w=week, m=month, y=year')
args = parser.parse_args()

with DDGS() as ddgs:
    if args.source == 'text':
        raw = list(ddgs.text(
            args.query,
            max_results=args.max_results,
            region=args.region,
            timelimit=args.timelimit,
        ))
        # Normalize: ddgs text returns {title, href, body}
        results = [
            {'title': r.get('title', ''), 'url': r.get('href', ''), 'snippet': r.get('body', '')}
            for r in raw
        ]
    elif args.source == 'news':
        raw = list(ddgs.news(
            args.query,
            max_results=args.max_results,
            region=args.region,
            timelimit=args.timelimit,
        ))
        # Normalize: ddgs news returns {date, title, body, url, image, source}
        results = [
            {
                'title': r.get('title', ''),
                'url': r.get('url', ''),
                'snippet': r.get('body', ''),
                'date': r.get('date', ''),
                'source': r.get('source', ''),
            }
            for r in raw
        ]

print(json.dumps(results))
