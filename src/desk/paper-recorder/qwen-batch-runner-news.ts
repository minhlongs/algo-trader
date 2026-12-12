/**
 * Qwen Batch Runner — live breaking-news (Google News RSS) enrichment companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import type { GammaBinaryMarket, NewsHeadline } from './qwen-batch-runner-types';

const NEWS_CACHE_TTL_MS = 15 * 60_000;
const newsCache = new Map<string, { headlines: NewsHeadline[]; expiresAt: number }>();

const STOP_WORDS = new Set([
  'will', 'the', 'be', 'is', 'are', 'to', 'in', 'on', 'at', 'by', 'before',
  'after', 'of', 'for', 'a', 'an', 'or', 'and', 'there', 'any', 'win', 'again',
]);

/** Extract up to 7 meaningful search keywords from a Polymarket question. */
export function extractSearchKeywords(question: string): string {
  const cleaned = question
    .replace(/[^a-zA-Z0-9\s$%-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w.toLowerCase()));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of cleaned) {
    const lower = token.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    unique.push(token);
    if (unique.length >= 7) break;
  }
  return unique.join(' ');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

export async function fetchMarketNewsHeadlines(
  market: GammaBinaryMarket,
  now = Date.now(),
): Promise<NewsHeadline[]> {
  const keywords = extractSearchKeywords(market.question);
  if (!keywords) return [];

  const cached = newsCache.get(keywords);
  if (cached && cached.expiresAt > now) {
    return cached.headlines;
  }

  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
    `${keywords} when:3d`,
  )}&hl=en-US&gl=US&ceid=US:en`;

  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(4_500),
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
    const headlines: NewsHeadline[] = [];
    for (const block of itemBlocks.slice(0, 4)) {
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      const srcMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
      const title = titleMatch ? decodeXmlEntities(titleMatch[1]) : '';
      if (!title) continue;
      headlines.push({
        title,
        pubDate: pubMatch ? decodeXmlEntities(pubMatch[1]) : '',
        source: srcMatch ? decodeXmlEntities(srcMatch[1]) : 'Google News',
      });
    }
    newsCache.set(keywords, { headlines, expiresAt: now + NEWS_CACHE_TTL_MS });
    return headlines;
  } catch {
    return [];
  }
}

export async function enrichMarketsWithNews(
  markets: GammaBinaryMarket[],
  fetcher: (m: GammaBinaryMarket) => Promise<NewsHeadline[]>,
  concurrency = 6,
): Promise<number> {
  if (markets.length === 0) return 0;
  let idx = 0;
  let enriched = 0;
  const worker = async () => {
    while (idx < markets.length) {
      const current = markets[idx++];
      try {
        const headlines = await fetcher(current);
        current.headlines = headlines;
        if (headlines.length > 0) enriched++;
      } catch {
        current.headlines = [];
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, markets.length) }, () => worker()),
  );
  return enriched;
}