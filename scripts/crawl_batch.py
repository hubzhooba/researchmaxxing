#!/usr/bin/env python3
"""Parallel URL fetcher. Crawls multiple URLs concurrently. Returns JSON array to stdout."""

import argparse
import asyncio
import json
import sys

# Import crawl functions from crawl.py (same directory)
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from crawl import light_crawl

parser = argparse.ArgumentParser()
parser.add_argument('--urls', required=True, help='JSON array of URLs')
parser.add_argument('--method', default='auto', choices=['light', 'heavy', 'auto'])
parser.add_argument('--concurrency', type=int, default=3)
args = parser.parse_args()

urls = json.loads(args.urls)


async def crawl_one(url, method):
    """Run a single crawl in a thread pool (requests is blocking)."""
    loop = asyncio.get_event_loop()
    try:
        if method == 'heavy':
            from crawl import heavy_crawl
            result = await loop.run_in_executor(None, heavy_crawl, url)
        elif method == 'light':
            result = await loop.run_in_executor(None, light_crawl, url)
        else:  # auto
            result = await loop.run_in_executor(None, light_crawl, url)
            if result['content_length'] < 200:
                try:
                    from crawl import heavy_crawl
                    result = await loop.run_in_executor(None, heavy_crawl, url)
                except Exception:
                    pass
        return result
    except Exception as e:
        return {'url': url, 'error': str(e)}


async def crawl_all():
    sem = asyncio.Semaphore(args.concurrency)

    async def limited(url):
        async with sem:
            return await crawl_one(url, args.method)

    tasks = [limited(url) for url in urls]
    return await asyncio.gather(*tasks)


results = asyncio.run(crawl_all())
print(json.dumps(list(results)))
