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
    yesMid: number;
    /** Top-of-book YES bid (null when the public REST payload omits it). */
    yesBid: number | null;
    /** Top-of-book YES ask (null when the public REST payload omits it). */
    yesAsk: number | null;
    closeTime: string | null;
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
        yesMid: matched.market.yesMid,
        yesBid: matched.market.yesBid ?? null,
        yesAsk: matched.market.yesAsk ?? null,
        closeTime: matched.market.closeTime,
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
