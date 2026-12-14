/**
 * Invariant / property suite for the WS/REST data-plane module
 * (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-WS).
 *
 * Units under test (src/desk/paper-recorder/poly-realtime-streamer-ws.ts):
 *   WS1-WS14  parseWsPayload: ping/pong + non-JSON tolerance, malformed-JSON
 *             fail-open to [], price_changes branch (asset_id trim gate,
 *             all-null-price skip, (0,1) open-interval price bounds, 4-dp
 *             rounding, market->conditionId passthrough), book branch (bids/asks
 *             defaulting, asset_id required), top-level price_change fallback,
 *             array batching, null/scalar packet skip
 *   BB1-BB8   fetchBatchClobBooks: empty/whitespace-only input never fetches,
 *             dedupe + token_id body shape, !ok / non-array body / thrown
 *             fetch all fail-open to empty Map, asset_id-less items skipped,
 *             bids/asks defaulting to []
 *   SG1-SG11  fetchBinance1mSigma: finite positive sigma on valid klines,
 *             HTTP !ok throws, <30 rows throws, non-array body throws,
 *             <2 valid adjacent pairs THROWS (wave-206 degenerate-sigma fix,
 *             reviewer M-1 — previously silently returned 0 for 0 pairs AND
 *             for exactly 1 pair), non-finite close ('1e999' => Infinity)
 *             EXCLUDED by the finite-only gate instead of leaking NaN sigma
 *             (reviewer M-2), genuine
 *             zero-variance klines (>=2 pairs, constant price) return exactly
 *             0, URL carries symbol+interval+limit, determinism
 *   CM1-CM4   fetchClobMarketMeta: ok -> parsed JSON, !ok -> null, thrown
 *             fetch -> null, conditionId URL-encoded
 *   K1-K2     exported endpoint constants locked (POLY_WS_URL, BINANCE_WS_URL)
 *
 * Assumptions locked by this suite (documented, not enforced by the module):
 *   - parseWsPayload treats '' / 'PONG' / 'pong' / non-JSON-leading frames as
 *     keepalives and returns [] (fail-open); only JSON arrays/objects are parsed.
 *   - toFinitePrice gates the OPEN interval (0,1) on the RAW value (0 and 1
 *     rejected — Polymarket binary prices are strictly interior), THEN rounds
 *     to 4 dp; rounding can therefore emit exactly 1 (0.99999) or 0 (0.00004)
 *     despite the raw gate — documented, locked by WS9. Booleans/objects/
 *     NaN/Infinity coerce-reject to null.
 *   - fetchBinance1mSigma contract: finite sigma >= 0 OR throw. The universe
 *     engine (poly-realtime-streamer-engine-universe.ts) wraps the call in
 *     try/catch and keeps the prior sigma fallback on throw, so throwing is the
 *     fail-closed path; returning a degenerate 0 (0 valid pairs) or NaN (1
 *     valid pair, or an Infinity close) would silently overwrite it.
 *   - fetchBatchClobBooks / fetchClobMarketMeta are fail-open (empty Map / null)
 *     on transport, HTTP, and body-shape errors — callers treat absence as
 *     "no data yet", never as a priced signal.
 *   - Book levels (bids/asks RawBookLevel[]) are passed through UNVALIDATED by
 *     this module (no per-level price/size/cross checks — reviewer LOW-4,
 *     pre-existing); level sanity is the consumer's responsibility
 *     (computeBestBid/VWAP in poly-desk-inspector), locked here as an
 *     assumption, not enforced.
 *   - All network access is stubbed via vi.stubGlobal('fetch', ...); no test
 *     touches the live CLOB/Binance endpoints or data/paper-trades.db.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  BINANCE_WS_URL,
  POLY_WS_URL,
  fetchBinance1mSigma,
  fetchBatchClobBooks,
  fetchClobMarketMeta,
  parseWsPayload,
} from '../poly-realtime-streamer-ws';

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal Response stub: ok flag, status, and a json() resolver. */
function resp(ok: boolean, body: unknown, status = ok ? 200 : 500): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

/** Deterministic klines rows: `closes` are close prices (index 4), rest inert. */
function klines(closes: Array<string | number>): Array<[number, string, string, string, string]> {
  return closes.map((c, i) => [i, 'o', 'h', 'l', String(c)] as [number, string, string, string, string]);
}

/** Geometric-ish rising closes so log returns are finite and non-zero. */
function risingCloses(n: number, start = 100, step = 1.01): Array<string> {
  const out: string[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    out.push(p.toFixed(6));
    p *= step;
  }
  return out;
}

// ===========================================================================
// WS1-WS14: parseWsPayload
// ===========================================================================

describe('parseWsPayload (WS1-WS14)', () => {
  it('WS1: empty and whitespace-only frames return []', () => {
    expect(parseWsPayload('')).toEqual([]);
    expect(parseWsPayload('   \n\t ')).toEqual([]);
  });

  it('WS2: PING/PONG keepalive frames (any case of pong) return []', () => {
    expect(parseWsPayload('PONG')).toEqual([]);
    expect(parseWsPayload('pong')).toEqual([]);
    expect(parseWsPayload('  PONG  ')).toEqual([]);
    // 'PING' is not a JSON-leading frame => fail-open []
    expect(parseWsPayload('PING')).toEqual([]);
  });

  it('WS3: malformed JSON returns [] (fail-open, never throws)', () => {
    expect(parseWsPayload('{not valid json')).toEqual([]);
    expect(parseWsPayload('{"asset_id": "a",')).toEqual([]);
  });

  it('WS4: null / scalar / array-of-scalars packets are skipped', () => {
    expect(parseWsPayload('null')).toEqual([]);
    expect(parseWsPayload('42')).toEqual([]); // JSON scalar, not object
    expect(parseWsPayload('[1, "x", null, true]')).toEqual([]);
  });

  it('WS5: price_changes branch emits price_change with trimmed asset_id and market->conditionId', () => {
    const raw = JSON.stringify({
      market: '0xcond1',
      price_changes: [
        { asset_id: '  tokA  ', best_bid: '0.42', best_ask: 0.58, price: '0.5' },
      ],
    });
    expect(parseWsPayload(raw)).toEqual([
      { kind: 'price_change', assetId: 'tokA', conditionId: '0xcond1', bestBid: 0.42, bestAsk: 0.58, lastPrice: 0.5 },
    ]);
  });

  it('WS6: price_changes entries with blank/non-string asset_id are skipped', () => {
    const raw = JSON.stringify({
      price_changes: [
        { asset_id: '   ', best_bid: 0.4 },
        { asset_id: 123, best_bid: 0.4 },
        { best_bid: 0.4 },
        null,
        'scalar',
        { asset_id: 'ok', best_bid: 0.4 },
      ],
    });
    const out = parseWsPayload(raw);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'price_change', assetId: 'ok', conditionId: undefined });
  });

  it('WS7: price_changes entry with ALL prices null/invalid is skipped (no all-null update)', () => {
    const raw = JSON.stringify({
      price_changes: [
        { asset_id: 'tokA', best_bid: 'abc', best_ask: null, price: '' },
        { asset_id: 'tokB', best_bid: 0, best_ask: 1, price: -0.5 },
      ],
    });
    expect(parseWsPayload(raw)).toEqual([]);
  });

  it('WS8: prices are rejected outside the OPEN interval (0,1) — 0 and 1 fail closed', () => {
    const raw = JSON.stringify({
      asset_id: 'tokA',
      best_bid: 0, // rejected
      best_ask: 1, // rejected
      price: 0.5, // accepted
    });
    expect(parseWsPayload(raw)).toEqual([
      { kind: 'price_change', assetId: 'tokA', conditionId: undefined, bestBid: null, bestAsk: null, lastPrice: 0.5 },
    ]);
  });

  it('WS9: prices round to exactly 4 decimal places', () => {
    const raw = JSON.stringify({ asset_id: 'tokA', best_bid: 0.123456789, price: 0.99999 });
    const out = parseWsPayload(raw);
    // Boundary: 0.99999 passes the raw (0,1) gate but toFixed(4) rounds it to
    // exactly 1 — documented rounding behavior, not a bounds violation.
    expect(out[0]).toMatchObject({ kind: 'price_change', bestBid: 0.1235, lastPrice: 1 });
  });

  it('WS10: book branch defaults missing bids/asks to [] and requires asset_id', () => {
    const raw = JSON.stringify({
      market: '0xc2',
      asset_id: 'tokB',
      bids: [{ price: '0.4', size: '10' }],
    });
    expect(parseWsPayload(raw)).toEqual([
      { kind: 'book', assetId: 'tokB', conditionId: '0xc2', bids: [{ price: '0.4', size: '10' }], asks: [] },
    ]);
    // no asset_id => skipped even with bids present
    expect(parseWsPayload(JSON.stringify({ bids: [{}] }))).toEqual([]);
    // bids present but not an array => treated as absent => skipped
    expect(parseWsPayload(JSON.stringify({ asset_id: 't', bids: 'nope' }))).toEqual([]);
  });

  it('WS11: top-level single-packet price_change fallback (no price_changes array)', () => {
    const raw = JSON.stringify({ asset_id: 'tokC', market: '0xc3', best_ask: '0.7' });
    expect(parseWsPayload(raw)).toEqual([
      { kind: 'price_change', assetId: 'tokC', conditionId: '0xc3', bestBid: null, bestAsk: 0.7, lastPrice: null },
    ]);
  });

  it('WS12: top-level price_change with no valid price is skipped', () => {
    expect(parseWsPayload(JSON.stringify({ asset_id: 'tokD', best_bid: 'x' }))).toEqual([]);
    expect(parseWsPayload(JSON.stringify({ asset_id: 'tokD' }))).toEqual([]);
  });

  it('WS13: JSON array batches preserve order across mixed packet kinds', () => {
    const raw = JSON.stringify([
      { asset_id: 't1', price: 0.4 },
      { price_changes: [{ asset_id: 't2', best_bid: 0.3 }] },
      { asset_id: 't3', bids: [{ price: 0.2, size: 5 }], asks: [] },
      null,
    ]);
    const out = parseWsPayload(raw);
    expect(out.map((u) => u.assetId)).toEqual(['t1', 't2', 't3']);
    expect(out.map((u) => u.kind)).toEqual(['price_change', 'price_change', 'book']);
  });

  it('WS14: boolean/object price values coerce-reject to null (never leak NaN)', () => {
    const raw = JSON.stringify({ asset_id: 'tokE', best_bid: true, best_ask: {}, price: [0.5] });
    const out = parseWsPayload(raw);
    // Number(true)=1 rejected by (0,1) gate; Number({})=NaN rejected; Number([0.5])=0.5 accepted
    expect(out).toEqual([
      { kind: 'price_change', assetId: 'tokE', conditionId: undefined, bestBid: null, bestAsk: null, lastPrice: 0.5 },
    ]);
  });
});

// ===========================================================================
// BB1-BB8: fetchBatchClobBooks
// ===========================================================================

describe('fetchBatchClobBooks (BB1-BB8)', () => {
  it('BB1: empty input returns empty Map WITHOUT calling fetch', async () => {
    const fetchMock = vi.fn(async () => resp(true, []));
    vi.stubGlobal('fetch', fetchMock);
    const out = await fetchBatchClobBooks([]);
    expect(out.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('BB2: whitespace-only / non-string ids are filtered; all-filtered never fetches', async () => {
    const fetchMock = vi.fn(async () => resp(true, []));
    vi.stubGlobal('fetch', fetchMock);
    const out = await fetchBatchClobBooks(['', '   ', 42 as unknown as string, null as unknown as string]);
    expect(out.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('BB3: duplicate ids are deduped and body carries {token_id} objects', async () => {
    let capturedBody = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = String(init?.body ?? '');
        return resp(true, []);
      }),
    );
    await fetchBatchClobBooks(['a', 'a', ' b ', 'b', 'c']);
    const parsed = JSON.parse(capturedBody) as Array<{ token_id: string }>;
    // Dedupe is on the RAW string (filter checks trimmed length, Set keys raw):
    // ' b ' and 'b' are distinct ids and both are sent as-is (no trimming).
    expect(parsed).toEqual([
      { token_id: 'a' },
      { token_id: ' b ' },
      { token_id: 'b' },
      { token_id: 'c' },
    ]);
  });

  it('BB4: HTTP !ok fails open to empty Map', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(false, [], 429)));
    const out = await fetchBatchClobBooks(['a']);
    expect(out.size).toBe(0);
  });

  it('BB5: non-array body fails open to empty Map', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, { error: 'nope' })));
    const out = await fetchBatchClobBooks(['a']);
    expect(out.size).toBe(0);
  });

  it('BB6: thrown fetch (network/timeout) fails open to empty Map', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));
    const out = await fetchBatchClobBooks(['a']);
    expect(out.size).toBe(0);
  });

  it('BB7: items without string asset_id are skipped; valid items map with bids/asks defaulting', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        resp(true, [
          { asset_id: 'ok1', bids: [{ price: 0.4, size: 3 }] },
          { asset_id: '', bids: [] },
          { bids: [] },
          null,
          'scalar',
          { asset_id: 'ok2', asks: [{ price: 0.6, size: 2 }] },
        ]),
      ),
    );
    const out = await fetchBatchClobBooks(['ok1', 'ok2']);
    expect(out.size).toBe(2);
    expect(out.get('ok1')).toEqual({ bids: [{ price: 0.4, size: 3 }], asks: [] });
    expect(out.get('ok2')).toEqual({ bids: [], asks: [{ price: 0.6, size: 2 }] });
  });

  it('BB8: duplicate asset_id in response — last write wins (Map.set semantics, documented)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        resp(true, [
          { asset_id: 'dup', bids: [{ price: 0.1, size: 1 }] },
          { asset_id: 'dup', bids: [{ price: 0.2, size: 2 }] },
        ]),
      ),
    );
    const out = await fetchBatchClobBooks(['dup']);
    expect(out.get('dup')).toEqual({ bids: [{ price: 0.2, size: 2 }], asks: [] });
  });
});

// ===========================================================================
// SG1-SG9: fetchBinance1mSigma
// ===========================================================================

describe('fetchBinance1mSigma (SG1-SG9)', () => {
  it('SG1: valid klines yield a finite, non-negative sigma', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, klines(risingCloses(60)))));
    const sigma = await fetchBinance1mSigma('BTCUSDT');
    expect(Number.isFinite(sigma)).toBe(true);
    expect(sigma).toBeGreaterThan(0);
  });

  it('SG2: HTTP !ok throws with status in message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(false, [], 503)));
    await expect(fetchBinance1mSigma('ETHUSDT')).rejects.toThrow(/HTTP 503/);
  });

  it('SG3: fewer than 30 rows throws (insufficient klines)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, klines(risingCloses(29)))));
    await expect(fetchBinance1mSigma('SOLUSDT')).rejects.toThrow(/Insufficient/);
  });

  it('SG4: non-array body throws (insufficient klines)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, { error: 'rate limited' })));
    await expect(fetchBinance1mSigma('BTCUSDT')).rejects.toThrow(/Insufficient/);
  });

  it('SG5: 30+ rows but ZERO valid adjacent pairs THROWS — never a degenerate sigma=0 (wave-206 fix)', async () => {
    // Baseline (pre-fix): mean=NaN, variance=0/Math.max(1,-1)=0 => silent sigma=0,
    // which the universe engine would store over the prior-sigma fallback.
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, klines(Array.from({ length: 30 }, () => '')))));
    await expect(fetchBinance1mSigma('BTCUSDT')).rejects.toThrow(/No valid adjacent Binance kline close pairs/);
  });

  it('SG6: exactly ONE valid adjacent pair THROWS — sample variance would be a degenerate 0 (reviewer M-1)', async () => {
    // 1 pair => variance = 0/Math.max(1, 0) = 0 => sigma=0 stored over prior fallback.
    const closes = Array.from({ length: 30 }, () => '');
    closes[10] = '100';
    closes[11] = '101';
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, klines(closes))));
    await expect(fetchBinance1mSigma('BTCUSDT')).rejects.toThrow(/No valid adjacent Binance kline close pairs/);
  });

  it('SG6b: non-finite close (Infinity via 1e999) is EXCLUDED — never leaks NaN sigma (reviewer M-2)', async () => {
    // Pre-fix the `> 0` gate admitted Infinity => mean NaN => NaN sigma returned.
    // The finite-only gate now excludes the Infinity pair; the remaining 28
    // valid pairs yield a finite sigma (the trailing Number.isFinite guard is
    // defense-in-depth for any other non-finite artifact).
    const closes = risingCloses(30);
    closes[15] = '1e999'; // Number('1e999') === Infinity, passed the old `> 0` gate
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, klines(closes))));
    const sigma = await fetchBinance1mSigma('BTCUSDT');
    expect(Number.isFinite(sigma)).toBe(true);
    expect(Number.isNaN(sigma)).toBe(false);
  });

  it('SG7: genuine zero-variance klines (constant price, >=2 pairs) return exactly 0, not NaN', async () => {
    // Legitimate flat feed: 39 valid pairs, all log returns 0 => sigma exactly 0.
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, klines(Array.from({ length: 40 }, () => '100')))));
    const sigma = await fetchBinance1mSigma('ETHUSDT');
    expect(sigma).toBe(0);
  });

  it('SG8: request URL carries symbol, 1m interval, and limit=180', async () => {
    let capturedUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        capturedUrl = String(url);
        return resp(true, klines(risingCloses(30)));
      }),
    );
    await fetchBinance1mSigma('SOLUSDT');
    expect(capturedUrl).toContain('symbol=SOLUSDT');
    expect(capturedUrl).toContain('interval=1m');
    expect(capturedUrl).toContain('limit=180');
  });

  it('SG9: sigma is deterministic for identical klines (no wall-clock/random input)', async () => {
    const rows = klines(risingCloses(45, 250, 0.999));
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, rows)));
    const a = await fetchBinance1mSigma('BTCUSDT');
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, rows)));
    const b = await fetchBinance1mSigma('BTCUSDT');
    expect(a).toBe(b);
  });
});

// ===========================================================================
// CM1-CM4: fetchClobMarketMeta
// ===========================================================================

describe('fetchClobMarketMeta (CM1-CM4)', () => {
  it('CM1: ok response returns parsed JSON verbatim', async () => {
    const meta = { condition_id: '0xabc', question: 'Q?' };
    vi.stubGlobal('fetch', vi.fn(async () => resp(true, meta)));
    await expect(fetchClobMarketMeta('0xabc')).resolves.toEqual(meta);
  });

  it('CM2: HTTP !ok returns null (fail-open)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resp(false, {}, 404)));
    await expect(fetchClobMarketMeta('0xabc')).resolves.toBeNull();
  });

  it('CM3: thrown fetch returns null (fail-open)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('timeout');
    }));
    await expect(fetchClobMarketMeta('0xabc')).resolves.toBeNull();
  });

  it('CM4: conditionId is URL-encoded into the markets path', async () => {
    let capturedUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        capturedUrl = String(url);
        return resp(true, {});
      }),
    );
    await fetchClobMarketMeta('0x a/b?c');
    expect(capturedUrl).toContain('/markets/');
    expect(capturedUrl).toContain(encodeURIComponent('0x a/b?c'));
    expect(capturedUrl).not.toContain('0x a/b?c');
  });
});

// ===========================================================================
// K1-K2: exported endpoint constants
// ===========================================================================

describe('endpoint constants (K1-K2)', () => {
  it('K1: POLY_WS_URL is the Polymarket CLOB market WS endpoint', () => {
    expect(POLY_WS_URL).toBe('wss://ws-subscriptions-clob.polymarket.com/ws/market');
  });

  it('K2: BINANCE_WS_URL streams btc/usdt, eth/usdt, sol/usdt bookTickers', () => {
    expect(BINANCE_WS_URL).toContain('btcusdt@bookTicker');
    expect(BINANCE_WS_URL).toContain('ethusdt@bookTicker');
    expect(BINANCE_WS_URL).toContain('solusdt@bookTicker');
  });
});