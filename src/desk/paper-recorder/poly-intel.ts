import { fetchGdeltNewsVelocity, type GdeltVelocity } from './poly-intel-gdelt';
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
    closeTime: string | null;
  } | null;
  gdelt: GdeltVelocity | null;
}

export interface FetchIntelOpts {
  fetchImpl?: typeof fetch;
  cacheDir?: string;
  nowMs?: number;
  ttlMs?: number;
  deadlineMs?: number;
  maxPages?: number;
  gdeltTimeoutMs?: number;
  minMatchScore?: number;
}

export async function fetchCrossVenueIntel(
  question: string,
  opts: FetchIntelOpts = {},
): Promise<CrossVenueIntel> {
  const gdeltQuery = Array.from(tokenizeForMatch(question)).slice(0, 4).join(' ');
  const [kalshiRes, gdeltRes] = await Promise.allSettled([
    loadKalshiOpenMarkets({
      fetchImpl: opts.fetchImpl,
      cacheDir: opts.cacheDir,
      nowMs: opts.nowMs,
      ttlMs: opts.ttlMs,
      deadlineMs: opts.deadlineMs,
      maxPages: opts.maxPages,
    }),
    gdeltQuery
      ? fetchGdeltNewsVelocity(gdeltQuery, {
          fetchImpl: opts.fetchImpl,
          timeoutMs: opts.gdeltTimeoutMs,
          nowMs: opts.nowMs,
        })
      : Promise.resolve(null),
  ]);

  let kalshi: CrossVenueIntel['kalshi'] = null;
  if (kalshiRes.status === 'fulfilled') {
    const matched = matchKalshiMarket(question, kalshiRes.value, opts.minMatchScore ?? 0.5);
    if (matched && matched.market.yesMid !== null) {
      kalshi = {
        ticker: matched.market.ticker,
        title: matched.market.title,
        score: matched.score,
        yesMid: matched.market.yesMid,
        closeTime: matched.market.closeTime,
      };
    }
  }
  const gdelt = gdeltRes.status === 'fulfilled' ? gdeltRes.value : null;
  return { kalshi, gdelt };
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
  const gStr = intel.gdelt
    ? `GDELT 6h=${intel.gdelt.count6h}/24h=${intel.gdelt.count24h}`
    : 'GDELT=unavailable';
  return `Intel: ${kStr} | ${gStr}`.slice(0, 300);
}
