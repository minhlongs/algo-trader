/**
 * PolyKit Desk Inspector — default HTTP fetchers and XML news digest parser.
 *
 * Cohesive companion to `poly-desk-inspector.ts`: keeps the I/O boundary
 * (Polymarket CLOB, Gamma, Data API v2, Google News RSS) out of the pure
 * analysis core so the main module stays focused on math and classification.
 * All fetchers are deterministic, timeout-bounded, and return empty/null on
 * failure so an interactive 1-slot Colab L4 agent never blocks on the network.
 */

import type { NewsHeadline } from './qwen-batch-runner';
import type {
  ClobMarketMeta,
  RawBookLevel,
  RawDataApiTrade,
} from './poly-desk-inspector-types';

/** Fetch CLOB market metadata (question, description, tokens) by condition ID. */
export const defaultClobMarketFetcher = async (conditionId: string): Promise<ClobMarketMeta | null> => {
  try {
    const resp = await fetch(`https://clob.polymarket.com/markets/${encodeURIComponent(conditionId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as ClobMarketMeta;
  } catch {
    return null;
  }
};

/** Fetch Gamma market description (question, description, endDate) by condition ID. */
export const defaultGammaDescFetcher = async (conditionId: string) => {
  try {
    const resp = await fetch(
      `https://gamma-api.polymarket.com/markets?condition_ids=${encodeURIComponent(conditionId)}`,
      { headers: { 'User-Agent': 'algo-trader/3.1' }, signal: AbortSignal.timeout(8_000) },
    );
    if (!resp.ok) return null;
    const arr = (await resp.json()) as Array<Record<string, unknown>>;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    return {
      question: typeof arr[0]['question'] === 'string' ? arr[0]['question'] : undefined,
      description: typeof arr[0]['description'] === 'string' ? arr[0]['description'] : undefined,
      endDate: typeof arr[0]['endDate'] === 'string' ? arr[0]['endDate'] : undefined,
    };
  } catch {
    return null;
  }
};

/** Fetch CLOB orderbook (bids, asks) by token ID. */
export const defaultClobBookFetcher = async (tokenId: string) => {
  try {
    const resp = await fetch(`https://clob.polymarket.com/book?token_id=${encodeURIComponent(tokenId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as { bids?: RawBookLevel[]; asks?: RawBookLevel[] };
  } catch {
    return null;
  }
};

/** Fetch recent Data API v2 trades for a market condition (last 40 trades). */
export const defaultTapeFetcher = async (conditionId: string): Promise<RawDataApiTrade[]> => {
  try {
    const resp = await fetch(
      `https://data-api.polymarket.com/v2/trades?condition=${encodeURIComponent(conditionId)}&limit=40`,
      { headers: { 'User-Agent': 'algo-trader/4.0' }, signal: AbortSignal.timeout(5_000) },
    );
    if (!resp.ok) return [];
    const body = (await resp.json()) as { data?: RawDataApiTrade[] } | RawDataApiTrade[];
    const list = Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : [];
    const norm = conditionId.trim().toLowerCase();
    // Entry hygiene: drop null/non-object entries and any entry whose
    // condition_id is present but NOT a string. An explicit null condition_id
    // is corruption (String(null)='null' must never masquerade as a match) and
    // is DROPPED; only a truly ABSENT (undefined) condition_id survives as the
    // legacy tape shape. Keep trades whose condition_id matches the requested
    // market (trim + case-insensitive).
    return list.filter(
      (t): t is RawDataApiTrade =>
        typeof t === 'object' &&
        t !== null &&
        (t.condition_id === undefined ||
          (typeof t.condition_id === 'string' && t.condition_id.trim().toLowerCase() === norm)),
    );
  } catch {
    return [];
  }
};

/** Decode XML CDATA and escape sequences for clean text extraction. */
function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

/**
 * Clean XML-free Google News RSS digest (<1KB) for an arbitrary search query.
 * Extracts title, pubDate, and source from each <item>, deduplicates by title,
 * and respects maxItems cap. Returns empty array on fetch failure or empty query.
 */
export async function fetchCleanNewsDigest(
  query: string,
  opts: { maxItems?: number; rssFetcher?: (url: string) => Promise<string | null> } = {},
): Promise<NewsHeadline[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  // Cap hygiene: sanitize non-finite/NaN to the default 8, floor fractional
  // values (2.5 => 2), then clamp to [1, 20]. `len >= NaN` is always false, so
  // an unsanitized NaN cap would emit an unbounded result.
  const rawCap = opts.maxItems;
  const safeCap = typeof rawCap === 'number' && Number.isFinite(rawCap) ? rawCap : 8;
  const maxItems = Math.max(1, Math.min(20, Math.floor(safeCap)));
  const q = /\bwhen:\d+[hdmy]\b/i.test(trimmed) ? trimmed : `${trimmed} when:3d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

  const fetchXml =
    opts.rssFetcher ??
    (async (u: string) => {
      try {
        const resp = await fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(5_000),
        });
        return resp.ok ? await resp.text() : null;
      } catch {
        return null;
      }
    });

  const xml = await fetchXml(url);
  if (!xml) return [];

  const blocks = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
  const seen = new Set<string>();
  const out: NewsHeadline[] = [];
  for (const b of blocks) {
    const tMatch = b.match(/<title>([\s\S]*?)<\/title>/i);
    const pMatch = b.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const sMatch = b.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    const title = tMatch ? decodeXml(tMatch[1]) : '';
    if (!title) continue;
    const norm = title.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      title,
      pubDate: pMatch ? decodeXml(pMatch[1]) : '',
      source: sMatch ? decodeXml(sMatch[1]) : 'Google News',
    });
    if (out.length >= maxItems) break;
  }
  return out;
}