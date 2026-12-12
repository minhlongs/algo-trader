/**
 * multi-asset-live-feed.ts — Public Read-Only Multi-Venue Market Feed Fetcher (< 185 LOC).
 *
 * Fetches strictly public, unauthenticated market data (zero API keys, zero order placement):
 *  - Hyperliquid 1h perpetual funding + mark price (`POST https://api.hyperliquid.xyz/info`)
 *  - Binance 8h perpetual funding + mark price (`GET https://fapi.binance.com/fapi/v1/premiumIndex`)
 *  - Binance 24h hourly closes for BTCUSDT & ETHUSDT (Hamilton regime returns + ETH/BTC Kalman pair)
 *
 * Fail-closed: never fabricates prices on network failure; returns structured `{ ok, warnings }`.
 */

import type { VenueFundingQuoteInput } from './tradebot-quantlib-adapter';

export interface LiveMultiAssetFeedResult {
  readonly ok: boolean;
  readonly fetchedAtIso: string;
  readonly venuesLoaded: readonly string[];
  readonly warnings: readonly string[];
  readonly fundingQuotes: readonly VenueFundingQuoteInput[];
  readonly recentMarketReturns: readonly number[];
  readonly pairLabel: string;
  readonly pairSeries: readonly { priceY: number; priceX: number }[];
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const HL_TAKER_FEE = 0.00035;
const BINANCE_TAKER_FEE = 0.0004;
const DEFAULT_TIMEOUT_MS = 6000;

async function fetchHyperliquidFunding(
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<VenueFundingQuoteInput[]> {
  const res = await fetchImpl('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  const payload = (await res.json()) as unknown;
  if (!Array.isArray(payload) || payload.length < 2) return [];
  const meta = payload[0] as { universe?: Array<{ name?: string }> };
  const ctxs = payload[1] as Array<{ funding?: string; markPx?: string }>;
  const universe = Array.isArray(meta?.universe) ? meta.universe : [];
  const wanted = new Set(['BTC', 'ETH', 'SOL']);
  const out: VenueFundingQuoteInput[] = [];
  for (let i = 0; i < Math.min(universe.length, ctxs.length); i++) {
    const coin = String(universe[i]?.name || '').toUpperCase();
    if (!wanted.has(coin)) continue;
    const fundingRate = Number(ctxs[i]?.funding);
    const markPrice = Number(ctxs[i]?.markPx);
    if (!Number.isFinite(fundingRate) || !Number.isFinite(markPrice) || markPrice <= 0) continue;
    out.push({
      venueId: 'hyperliquid',
      symbol: `${coin}-PERP`,
      fundingRate,
      fundingIntervalHours: 1,
      markPrice,
      takerFeeRate: HL_TAKER_FEE,
    });
  }
  return out;
}

async function fetchBinanceFunding(
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<VenueFundingQuoteInput[]> {
  const res = await fetchImpl('https://fapi.binance.com/fapi/v1/premiumIndex', {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`binance-fapi HTTP ${res.status}`);
  const rows = (await res.json()) as Array<{ symbol?: string; lastFundingRate?: string; markPrice?: string }>;
  if (!Array.isArray(rows)) return [];
  const map: Record<string, string> = { BTCUSDT: 'BTC-PERP', ETHUSDT: 'ETH-PERP', SOLUSDT: 'SOL-PERP' };
  const out: VenueFundingQuoteInput[] = [];
  for (const r of rows) {
    const sym = map[String(r.symbol || '').toUpperCase()];
    if (!sym) continue;
    const fundingRate = Number(r.lastFundingRate);
    const markPrice = Number(r.markPrice);
    if (!Number.isFinite(fundingRate) || !Number.isFinite(markPrice) || markPrice <= 0) continue;
    out.push({
      venueId: 'binance',
      symbol: sym,
      fundingRate,
      fundingIntervalHours: 8,
      markPrice,
      takerFeeRate: BINANCE_TAKER_FEE,
    });
  }
  return out;
}

async function fetchBinanceCloses(
  fetchImpl: FetchLike,
  symbol: string,
  limit: number,
  timeoutMs: number,
): Promise<number[]> {
  const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=${limit}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`binance-spot ${symbol} HTTP ${res.status}`);
  const rows = (await res.json()) as Array<Array<unknown>>;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => Number(r[4]))
    .filter((v) => Number.isFinite(v) && v > 0);
}

export async function fetchLiveMultiAssetFeed(opts?: {
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}): Promise<LiveMultiAssetFeedResult> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const venuesLoaded: string[] = [];
  const warnings: string[] = [];
  const fundingQuotes: VenueFundingQuoteInput[] = [];

  const [hlRes, bnRes, btcRes, ethRes] = await Promise.allSettled([
    fetchHyperliquidFunding(fetchImpl, timeoutMs),
    fetchBinanceFunding(fetchImpl, timeoutMs),
    fetchBinanceCloses(fetchImpl, 'BTCUSDT', 24, timeoutMs),
    fetchBinanceCloses(fetchImpl, 'ETHUSDT', 24, timeoutMs),
  ]);

  if (hlRes.status === 'fulfilled' && hlRes.value.length > 0) {
    fundingQuotes.push(...hlRes.value);
    venuesLoaded.push('hyperliquid');
  } else {
    warnings.push(`hyperliquid: ${hlRes.status === 'rejected' ? String(hlRes.reason) : 'empty'}`);
  }

  if (bnRes.status === 'fulfilled' && bnRes.value.length > 0) {
    fundingQuotes.push(...bnRes.value);
    venuesLoaded.push('binance-fapi');
  } else {
    warnings.push(`binance-fapi: ${bnRes.status === 'rejected' ? String(bnRes.reason) : 'empty'}`);
  }

  const btcCloses = btcRes.status === 'fulfilled' ? btcRes.value : [];
  const ethCloses = ethRes.status === 'fulfilled' ? ethRes.value : [];
  if (btcCloses.length > 0 && ethCloses.length > 0) {
    venuesLoaded.push('binance-spot');
  } else {
    if (btcRes.status === 'rejected') warnings.push(`binance-spot-btc: ${String(btcRes.reason)}`);
    if (ethRes.status === 'rejected') warnings.push(`binance-spot-eth: ${String(ethRes.reason)}`);
  }

  const recentMarketReturns: number[] = [];
  for (let i = 1; i < btcCloses.length; i++) {
    recentMarketReturns.push(Number(Math.log(btcCloses[i]! / btcCloses[i - 1]!).toFixed(6)));
  }

  const pairLen = Math.min(btcCloses.length, ethCloses.length);
  const pairSeries: Array<{ priceY: number; priceX: number }> = [];
  for (let i = 0; i < pairLen; i++) {
    pairSeries.push({ priceY: ethCloses[i]!, priceX: btcCloses[i]! });
  }

  return {
    ok: venuesLoaded.length > 0,
    fetchedAtIso: new Date().toISOString(),
    venuesLoaded,
    warnings,
    fundingQuotes,
    recentMarketReturns,
    pairLabel: 'ETH/BTC',
    pairSeries,
  };
}
