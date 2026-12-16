/**
 * poly-barrier-external-vol.ts — Fail-soft Binance 24h High/Low (Parkinson anchor)
 * and Deribit public ATM implied volatility loader for `barrier-vol-quant`.
 * Zero external dependencies; all network calls are bounded with short timeouts
 * and degrade gracefully to null on error so hot-path ticks never block.
 */

export type BarrierAsset = 'BTC' | 'ETH' | 'SOL';

export interface AssetExternalVolSnapshot {
  readonly high24h: number | null;
  readonly low24h: number | null;
  readonly hlUpdatedAtMs: number;
  readonly impliedVolAnnual: number | null;
  readonly ivUpdatedAtMs: number;
}

export type ExternalVolByAsset = Record<BarrierAsset, AssetExternalVolSnapshot>;

export interface FetchExternalVolOpts {
  readonly nowMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const BINANCE_24HR_URL =
  'https://api.binance.com/api/v3/ticker/24hr?symbols=%5B%22BTCUSDT%22,%22ETHUSDT%22,%22SOLUSDT%22%5D';

function emptySnapshot(nowMs: number): AssetExternalVolSnapshot {
  return {
    high24h: null,
    low24h: null,
    hlUpdatedAtMs: nowMs,
    impliedVolAnnual: null,
    ivUpdatedAtMs: nowMs,
  };
}

export function createEmptyExternalVolMap(nowMs = 0): ExternalVolByAsset {
  return {
    BTC: emptySnapshot(nowMs),
    ETH: emptySnapshot(nowMs),
    SOL: emptySnapshot(nowMs),
  };
}

/**
 * Merge a freshly fetched snapshot over the previous cache per source so a transient
 * failure on Binance or Deribit preserves previously valid values with their original
 * timestamps (allowing natural 15m TTL expiry if an endpoint stays down).
 */
export function mergeBarrierExternalVol(
  prev: ExternalVolByAsset,
  next: ExternalVolByAsset,
): ExternalVolByAsset {
  const mergeOne = (p: AssetExternalVolSnapshot, n: AssetExternalVolSnapshot): AssetExternalVolSnapshot => {
    const hasFreshHl = n.high24h !== null && n.low24h !== null;
    const hasFreshIv = n.impliedVolAnnual !== null;
    return {
      high24h: hasFreshHl ? n.high24h : p.high24h,
      low24h: hasFreshHl ? n.low24h : p.low24h,
      hlUpdatedAtMs: hasFreshHl ? n.hlUpdatedAtMs : p.hlUpdatedAtMs,
      impliedVolAnnual: hasFreshIv ? n.impliedVolAnnual : p.impliedVolAnnual,
      ivUpdatedAtMs: hasFreshIv ? n.ivUpdatedAtMs : p.ivUpdatedAtMs,
    };
  };
  return {
    BTC: mergeOne(prev.BTC, next.BTC),
    ETH: mergeOne(prev.ETH, next.ETH),
    SOL: mergeOne(prev.SOL, next.SOL),
  };
}

/** Parse Deribit option instrument name e.g. `BTC-25DEC26-90000-C` -> strike `90000`. */
export function parseDeribitOptionStrike(instrumentName: string): number | null {
  const parts = instrumentName.split('-');
  if (parts.length < 4) return null;
  const strike = Number(parts[2]);
  return Number.isFinite(strike) && strike > 0 ? strike : null;
}

/** Extract median near-ATM (within +/-5% of underlying) annualized IV from Deribit book summary rows. */
export function extractDeribitAtmIvAnnual(rows: readonly Record<string, unknown>[]): number | null {
  const ivs: number[] = [];
  for (const row of rows) {
    const name = typeof row.instrument_name === 'string' ? row.instrument_name : '';
    const strike = parseDeribitOptionStrike(name);
    const underlying = Number(row.underlying_price);
    const markIvPct = Number(row.mark_iv);
    const oi = Number(row.open_interest ?? 0);
    if (
      strike === null ||
      !Number.isFinite(underlying) ||
      underlying <= 0 ||
      !Number.isFinite(markIvPct) ||
      markIvPct <= 5 ||
      markIvPct >= 300 ||
      !(oi > 0)
    ) {
      continue;
    }
    const moneyness = strike / underlying;
    if (moneyness >= 0.95 && moneyness <= 1.05) {
      ivs.push(markIvPct / 100);
    }
  }
  if (ivs.length === 0) return null;
  ivs.sort((a, b) => a - b);
  const mid = Math.floor(ivs.length / 2);
  const median = ivs.length % 2 === 1 ? ivs[mid]! : (ivs[mid - 1]! + ivs[mid]!) / 2;
  return Number(median.toFixed(4));
}

async function fetchJsonBounded(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<unknown | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch 24h High/Low from Binance public ticker + ATM IV from Deribit public option summary
 * (BTC & ETH; SOL uses Binance Parkinson anchor). Fail-soft: partial failures preserve other fields.
 */
export async function fetchBarrierExternalVolSnapshot(
  opts: FetchExternalVolOpts = {},
): Promise<ExternalVolByAsset> {
  const nowMs = opts.nowMs ?? Date.now();
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const [binanceRaw, btcDeribitRaw, ethDeribitRaw] = await Promise.all([
    fetchJsonBounded(BINANCE_24HR_URL, timeoutMs, fetchImpl),
    fetchJsonBounded(
      'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option',
      timeoutMs,
      fetchImpl,
    ),
    fetchJsonBounded(
      'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=ETH&kind=option',
      timeoutMs,
      fetchImpl,
    ),
  ]);

  const hlByAsset: Record<BarrierAsset, { high24h: number | null; low24h: number | null }> = {
    BTC: { high24h: null, low24h: null },
    ETH: { high24h: null, low24h: null },
    SOL: { high24h: null, low24h: null },
  };
  if (Array.isArray(binanceRaw)) {
    const symbolMap: Record<string, BarrierAsset> = {
      BTCUSDT: 'BTC',
      ETHUSDT: 'ETH',
      SOLUSDT: 'SOL',
    };
    for (const item of binanceRaw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const asset = typeof rec.symbol === 'string' ? symbolMap[rec.symbol] : undefined;
      if (!asset) continue;
      const high = Number(rec.highPrice);
      const low = Number(rec.lowPrice);
      if (Number.isFinite(high) && Number.isFinite(low) && high > 0 && low > 0 && high >= low) {
        hlByAsset[asset] = { high24h: high, low24h: low };
      }
    }
  }

  const btcRows =
    btcDeribitRaw && typeof btcDeribitRaw === 'object' && Array.isArray((btcDeribitRaw as { result?: unknown }).result)
      ? ((btcDeribitRaw as { result: Record<string, unknown>[] }).result)
      : [];
  const ethRows =
    ethDeribitRaw && typeof ethDeribitRaw === 'object' && Array.isArray((ethDeribitRaw as { result?: unknown }).result)
      ? ((ethDeribitRaw as { result: Record<string, unknown>[] }).result)
      : [];

  const btcIv = extractDeribitAtmIvAnnual(btcRows);
  const ethIv = extractDeribitAtmIvAnnual(ethRows);
  return {
    BTC: {
      ...hlByAsset.BTC,
      hlUpdatedAtMs: hlByAsset.BTC.high24h !== null ? nowMs : 0,
      impliedVolAnnual: btcIv,
      ivUpdatedAtMs: btcIv !== null ? nowMs : 0,
    },
    ETH: {
      ...hlByAsset.ETH,
      hlUpdatedAtMs: hlByAsset.ETH.high24h !== null ? nowMs : 0,
      impliedVolAnnual: ethIv,
      ivUpdatedAtMs: ethIv !== null ? nowMs : 0,
    },
    SOL: {
      ...hlByAsset.SOL,
      hlUpdatedAtMs: hlByAsset.SOL.high24h !== null ? nowMs : 0,
      impliedVolAnnual: null,
      ivUpdatedAtMs: 0,
    },
  };
}
