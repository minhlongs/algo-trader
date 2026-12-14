/**
 * WebSocket/REST data-plane for the PolyKit real-time streamer family: endpoint
 * URL constants, CLOB WS payload normalization, batch L2 orderbook fetch, Binance
 * 1-minute realized-vol fetch, and CLOB market metadata fetch. Extracted verbatim
 * from poly-realtime-streamer.ts (EVERGREEN-MOD-POLY-REALTIME-STREAMER).
 */
import type { ClobMarketMeta, RawBookLevel } from './poly-desk-inspector';
import type { BookSnapshot, WsBookUpdate } from './poly-realtime-streamer-types';

export const POLY_WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
export const BINANCE_WS_URL =
  'wss://data-stream.binance.vision/stream?streams=btcusdt@bookTicker/ethusdt@bookTicker/solusdt@bookTicker';
const CLOB_BOOKS_URL = 'https://clob.polymarket.com/books';
const CLOB_MARKET_URL = 'https://clob.polymarket.com/markets';
const BINANCE_KLINES_URL = 'https://data-api.binance.vision/api/v3/klines';

function toFinitePrice(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 1 ? Number(n.toFixed(4)) : null;
}

/**
 * Parse raw Polymarket CLOB WebSocket JSON payloads into normalized book snapshots
 * or price_change deltas. Tolerates ping/pong plain-text frames cleanly.
 */
export function parseWsPayload(raw: string): WsBookUpdate[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'PONG' || trimmed === 'pong' || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const packets = Array.isArray(parsed) ? parsed : [parsed];
  const out: WsBookUpdate[] = [];

  for (const pkt of packets) {
    if (!pkt || typeof pkt !== 'object') continue;
    const obj = pkt as Record<string, unknown>;

    const priceChanges = obj['price_changes'];
    if (Array.isArray(priceChanges)) {
      const cid = typeof obj['market'] === 'string' ? obj['market'] : undefined;
      for (const ch of priceChanges) {
        if (!ch || typeof ch !== 'object') continue;
        const rec = ch as Record<string, unknown>;
        const assetId = typeof rec['asset_id'] === 'string' ? rec['asset_id'].trim() : '';
        if (!assetId) continue;
        const bestBid = toFinitePrice(rec['best_bid']);
        const bestAsk = toFinitePrice(rec['best_ask']);
        const lastPrice = toFinitePrice(rec['price']);
        if (bestBid !== null || bestAsk !== null || lastPrice !== null) {
          out.push({ kind: 'price_change', assetId, conditionId: cid, bestBid, bestAsk, lastPrice });
        }
      }
      continue;
    }

    const assetId = typeof obj['asset_id'] === 'string' ? obj['asset_id'].trim() : '';
    const bids = Array.isArray(obj['bids']) ? (obj['bids'] as RawBookLevel[]) : null;
    const asks = Array.isArray(obj['asks']) ? (obj['asks'] as RawBookLevel[]) : null;
    if (assetId && (bids || asks)) {
      out.push({
        kind: 'book',
        assetId,
        conditionId: typeof obj['market'] === 'string' ? obj['market'] : undefined,
        bids: bids ?? [],
        asks: asks ?? [],
      });
      continue;
    }

    const bestBid = toFinitePrice(obj['best_bid']);
    const bestAsk = toFinitePrice(obj['best_ask']);
    const lastPrice = toFinitePrice(obj['price']);
    if (assetId && (bestBid !== null || bestAsk !== null || lastPrice !== null)) {
      out.push({
        kind: 'price_change',
        assetId,
        conditionId: typeof obj['market'] === 'string' ? obj['market'] : undefined,
        bestBid,
        bestAsk,
        lastPrice,
      });
    }
  }

  return out;
}

/** Fetch live L2 orderbooks for up to dozens of token IDs in one batch POST call. */
export async function fetchBatchClobBooks(
  tokenIds: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, BookSnapshot>> {
  const out = new Map<string, BookSnapshot>();
  const uniq = Array.from(new Set(tokenIds.filter((t) => typeof t === 'string' && t.trim().length > 0)));
  if (uniq.length === 0) return out;

  try {
    const resp = await fetchImpl(CLOB_BOOKS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'algo-trader/3.1' },
      body: JSON.stringify(uniq.map((id) => ({ token_id: id }))),
      signal: AbortSignal.timeout(8_000),
    });
    if (!resp.ok) return out;
    const body = (await resp.json()) as unknown;
    if (!Array.isArray(body)) return out;
    for (const item of body) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const assetId = typeof rec['asset_id'] === 'string' ? rec['asset_id'] : '';
      if (!assetId) continue;
      out.set(assetId, {
        bids: Array.isArray(rec['bids']) ? (rec['bids'] as RawBookLevel[]) : [],
        asks: Array.isArray(rec['asks']) ? (rec['asks'] as RawBookLevel[]) : [],
      });
    }
  } catch {
    return out;
  }
  return out;
}

export async function fetchBinance1mSigma(symbol: 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT'): Promise<number> {
  const resp = await fetch(`${BINANCE_KLINES_URL}?symbol=${symbol}&interval=1m&limit=180`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) throw new Error(`Binance klines HTTP ${resp.status} for ${symbol}`);
  const rows = (await resp.json()) as Array<[number, string, string, string, string]>;
  if (!Array.isArray(rows) || rows.length < 30) {
    throw new Error(`Insufficient Binance klines for ${symbol}`);
  }
  const logReturns: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = Number(rows[i - 1][4]);
    const cur = Number(rows[i][4]);
    // Finite-only gate: `prev > 0 && cur > 0` alone admits Infinity (e.g. a
    // '1e999' close string), which would leak NaN sigma out of the function.
    if (Number.isFinite(prev) && Number.isFinite(cur) && prev > 0 && cur > 0) {
      logReturns.push(Math.log(cur / prev));
    }
  }
  // Fail-closed (wave-206 NaN/degenerate-sigma guard, reviewer M-1/M-2):
  //   - <2 valid adjacent pairs: with zero pairs the mean is NaN and
  //     0/Math.max(1, -1) silently yields sigma=0; with exactly one pair the
  //     sample variance is 0/max(1, 0) = 0 — also a degenerate sigma=0. Either
  //     way the universe engine would store it over the prior sigma fallback
  //     and degenerate barrier pricing (sigma=0 => pYes collapses to 0/1).
  //     Throw so the caller's catch keeps the prior sigma, mirroring the
  //     insufficient-klines guard. (A genuine constant-price feed with >=2
  //     pairs legitimately yields sigma=0 — SG7 locks that.)
  //   - Non-finite sigma (corrupted feed artifact): throw, never return NaN.
  if (logReturns.length < 2) {
    throw new Error(`No valid adjacent Binance kline close pairs for ${symbol}`);
  }
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance =
    logReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / Math.max(1, logReturns.length - 1);
  const sigma = Math.sqrt(variance);
  if (!Number.isFinite(sigma)) {
    throw new Error(`Non-finite Binance sigma for ${symbol}`);
  }
  return sigma;
}

export async function fetchClobMarketMeta(conditionId: string): Promise<ClobMarketMeta | null> {
  try {
    const resp = await fetch(`${CLOB_MARKET_URL}/${encodeURIComponent(conditionId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    return resp.ok ? ((await resp.json()) as ClobMarketMeta) : null;
  } catch {
    return null;
  }
}
