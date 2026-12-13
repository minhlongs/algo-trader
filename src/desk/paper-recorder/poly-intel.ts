import type { fetchCleanNewsDigest } from './poly-desk-inspector';
import { fetchNewsVelocity, type NewsVelocity } from './poly-intel-news';
import {
  loadKalshiOpenMarkets,
  matchKalshiMarket,
  tokenizeForMatch,
} from './poly-intel-kalshi';

export interface CrossVenueIntel {
  kalshi: {
    ticker: string;
    title: string;
    score: number;
    yesBid: number | null;
    yesAsk: number | null;
    yesMid: number;
    closeTime: string | null;
    observedAtMs?: number;
  } | null;
  news: NewsVelocity | null;
}

export interface FetchIntelOpts {
  fetchImpl?: typeof fetch;
  cacheDir?: string;
  nowMs?: number;
  ttlMs?: number;
  deadlineMs?: number;
  maxPages?: number;
  newsFn?: typeof fetchCleanNewsDigest;
  minMatchScore?: number;
}

export async function fetchCrossVenueIntel(
  question: string,
  opts: FetchIntelOpts = {},
): Promise<CrossVenueIntel> {
  const newsQuery = Array.from(tokenizeForMatch(question)).slice(0, 4).join(' ');
  const [kalshiRes, newsRes] = await Promise.allSettled([
    loadKalshiOpenMarkets({
      fetchImpl: opts.fetchImpl,
      cacheDir: opts.cacheDir,
      nowMs: opts.nowMs,
      ttlMs: opts.ttlMs,
      deadlineMs: opts.deadlineMs,
      maxPages: opts.maxPages,
    }),
    newsQuery
      ? fetchNewsVelocity(newsQuery, { nowMs: opts.nowMs, newsFn: opts.newsFn })
      : Promise.resolve(null),
  ]);

  let kalshi: CrossVenueIntel['kalshi'] = null;
  if (kalshiRes.status === 'fulfilled') {
    const matched = matchKalshiMarket(question, kalshiRes.value, opts.minMatchScore ?? 0.4);
    if (matched && matched.market.yesMid !== null) {
      kalshi = {
        ticker: matched.market.ticker,
        title: matched.market.title,
        score: matched.score,
        yesBid: matched.market.yesBid,
        yesAsk: matched.market.yesAsk,
        yesMid: matched.market.yesMid,
        closeTime: matched.market.closeTime,
        observedAtMs: matched.market.observedAtMs,
      };
    }
  }
  const news = newsRes.status === 'fulfilled' ? newsRes.value : null;
  return { kalshi, news };
}

export function alignedGapBps(
  intel: CrossVenueIntel,
  polyYesMid: number | null,
  side: 'YES' | 'NO',
): number | null {
  if (!intel.kalshi || polyYesMid === null || !Number.isFinite(polyYesMid)) return null;
  if (!Number.isFinite(intel.kalshi.yesMid)) return null; // H1 fix: guard NaN kalshi.yesMid
  const rawBps = (intel.kalshi.yesMid - polyYesMid) * 10_000;
  return Math.round(side === 'YES' ? rawBps : -rawBps);
}

export function formatIntelLine(
  intel: CrossVenueIntel,
  polyYesMid: number | null,
  side: 'YES' | 'NO',
): string {
  const gap = alignedGapBps(intel, polyYesMid, side);
  const gapStr = gap !== null ? `${gap >= 0 ? '+' : ''}${gap}bps` : 'na';
  const kStr = intel.kalshi
    ? `Kalshi ${intel.kalshi.ticker} mid=${intel.kalshi.yesMid.toFixed(3)} gap=${gapStr}(match=${intel.kalshi.score.toFixed(2)})`
    : 'Kalshi=no-match';
  const nStr = intel.news
    ? `News 6h=${intel.news.count6h}/24h=${intel.news.count24h}${intel.news.capped ? '+' : ''}`
    : 'News=unavailable';
  return `Intel: ${kStr} | ${nStr}`.slice(0, 300);
}
