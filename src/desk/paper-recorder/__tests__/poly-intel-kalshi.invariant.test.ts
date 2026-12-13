/**
 * poly-intel-kalshi.invariant.test.ts — Invariant & Property Tests for the
 * Kalshi open-markets intel loader / matcher / L2-quote adapter (poly-intel-kalshi.ts).
 *
 * EVERGREEN-INVARIANT-POLY-INTEL-KALSHI: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-intel-kalshi.ts, line refs pre-docblock):
 *  I1  parseDollar (L37-42): string/number only — everything else (null, undefined,
 *      bool, object, array) → null. Empty / whitespace-only strings → null.
 *      Accepts string numerics incl. exponent form ('1e-2' → 0.01) and padded
 *      strings (' 0.5 ' → 0.5); REJECTS '$0.5', '50c', '1,234' (Number() → NaN).
 *      Range gate is INCLUSIVE [0, 1] PRE-rounding: 0.99999 → 1 (kept),
 *      1.00005 → null. 4-decimal rounding: 0.12345 → 0.1235. -0 passes (>= 0).
 *      NOTE: '1e-2' parses to 0.01 BUT the mid gate requires yesMid > 0 AFTER
 *      parsing — 0.01 > 0 holds, so a last_price of '1e-2' DOES become the mid.
 *      The I1 test uses last_price only (no bid/ask) so mid === parseDollar(last).
 *  I2  Cache freshness gate (L64-67): fresh cache (age < ttl AND mtime not > 60s in
 *      the future) → returned WITHOUT any fetch; observedAtMs backfilled from
 *      mtimeMs only when absent (existing observedAtMs preserved). Stale cache
 *      (age >= ttl) or future-dated cache (mtime > now + 60s) → refetch.
 *  I3  Fetch pagination & filtering (L82-138): maxPages caps fetch count;
 *      cursor='' stops after first page; non-ok response breaks the loop;
 *      category==='sports' (case-insensitive, trimmed) and event_ticker
 *      /^(KXESOCCER|KXMVE)/i are EXCLUDED; blank market tickers skipped;
 *      missing close_time → null; observedAtMs === nowMs on every collected row.
 *  I4  Mid derivation (L117-122): mid = round((bid+ask)/2, 4) ONLY when both
 *      sides present AND BOTH > 0 (bid=0 or ask=0 → NOT a valid mid → last
 *      fallback). Implicit invariant: a CROSSED book (ask < bid) still yields a
 *      mid — (0.99, 0.01) → 0.5, (0.9, 0.05) → 0.475. Zero/negative sides fall
 *      back to last (only when last > 0), else null.
 *  I5  matchKalshiMarket (L178-201): empty/stopword-only question → null WITHOUT
 *      scanning. Numeric tokens in the question must ALL appear in the market
 *      token set (hard gate). Jaccard score >= minScore is INCLUSIVE and uses
 *      the UNROUNDED score (0.3996 fails a 0.4 gate even though it rounds to
 *      0.4); reported score is rounded to 3 decimals. Ties → FIRST market wins
 *      (strict >). Markets with non-number yesMid or non-string title skipped.
 *  I6  toKalshiVenueL2Quote (L204-239): mid must be finite in (0,1) EXCLUSIVE
 *      (0, 1, NaN, Infinity → null). Missing bid/ask are SYNTHESIZED as
 *      mid ∓ 0.005 (4dp) clamped to [0.01, 0.99]. Counterexample: mids in
 *      (0.995, 1) clamp ask to 0.99 BELOW bid → crossed → null; mids in
 *      (0, 0.005) clamp bid to 0.01 ABOVE ask → crossed → null. Also rejects
 *      ask >= 1, bid <= 0, ask < bid (crossed). Unparseable closeTime →
 *      closeTimeMs null; non-finite observedAtMs → fallbackObservedAtMs.
 *      Shape: venue='kalshi', oracleClass='CFTC_REGULATED', reliability=0.95.
 *  I7  tokenizeForMatch (L166-176): thousands commas stripped ONLY before
 *      exactly 3 digits + word boundary ('1,234' → '1234'; '1,2345' keeps the
 *      comma → token '1'). Trailing '.0+' stripped ('5.0%' → '5'; '1.05' kept).
 *      Tokens kept when length >= 3 OR pure digits; stopword set removed.
 *      Non-ASCII chars are replaced by spaces (CJK/Cyrillic titles tokenize
 *      empty → matchKalshiMarket skips them).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadKalshiOpenMarkets,
  tokenizeForMatch,
  matchKalshiMarket,
  toKalshiVenueL2Quote,
  type KalshiMarketLite,
} from '../poly-intel-kalshi';

/** Fixed clock: 2026-12-13T00:00:00Z. */
const NOW = Date.UTC(2026, 11, 13, 0, 0, 0);

/** Build a KalshiMarketLite with sane defaults; override per test. */
const mkMarket = (o: Partial<KalshiMarketLite> = {}): KalshiMarketLite => ({
  ticker: o.ticker ?? 'KXTEST',
  eventTicker: o.eventTicker ?? 'KXTEST-EV',
  title: o.title ?? 'Test market',
  yesBid: o.yesBid ?? null,
  yesAsk: o.yesAsk ?? null,
  yesMid: o.yesMid ?? null,
  closeTime: o.closeTime ?? null,
  observedAtMs: o.observedAtMs,
});

/** Minimal fetch stub producing one events page; records call count. */
const stubFetch = (pages: Array<{ events?: unknown[]; cursor?: string | null }>, ok = true) => {
  let calls = 0;
  const impl = (async () => {
    const i = calls;
    calls += 1;
    const page = pages[Math.min(i, pages.length - 1)];
    return {
      ok,
      json: async () => page,
    };
  }) as unknown as typeof fetch;
  return { impl, callCount: () => calls };
};

describe('I1 parseDollar via loadKalshiOpenMarkets price parsing', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-inv-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Run one fetch page with a single market carrying the given raw price fields.
   *  Each call gets a FRESH sub-dir so the written cache cannot bleed across
   *  loop iterations (loadKalshiOpenMarkets persists collected markets to disk). */
  const loadWith = async (m: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'case-'));
    const { impl } = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'KXM1', ...m }] }] }]);
    return loadKalshiOpenMarkets({
      fetchImpl: impl,
      cacheDir: dir,
      nowMs: NOW,
      deadlineMs: 30_000,
      ...opts,
    });
  };

  it('accepts numeric strings (incl. exponent + padded) and numbers; rejects everything else', async () => {
    const cases: Array<[unknown, number | null]> = [
      ['0.5', 0.5],
      [' 0.5 ', 0.5],
      ['1e-2', 0.01],
      ['0.12345', 0.1235], // 4-decimal rounding
      ['0.99999', 1], // range gate is PRE-rounding: 0.99999 <= 1 → kept, rounds to 1
      ['1.00005', null], // > 1 pre-rounding → rejected
      ['$0.5', null], // Number('$0.5') → NaN
      ['50c', null],
      ['1,234', null], // comma string → NaN
      ['', null],
      ['   ', null], // whitespace-only short-circuit
      // NOTE: parseDollar(0) === 0 and parseDollar(1) === 1, but the MID gate
      // requires last > 0 (strict) → a zero last never becomes the mid, and a
      // one-valued last DOES (1 > 0). Zero is tested in I4, not here.
      [1, 1],
      [-0.0, null], // -0 >= 0 passes parseDollar, but mid gate needs last > 0 → null
      [-0.5, null],
      [true, null],
      [null, null],
      [undefined, null],
      [[], null],
      [{}, null],
    ];
    for (const [raw, expected] of cases) {
      const markets = await loadWith({ yes_bid_dollars: raw, last_price_dollars: raw });
      expect(markets, `raw=${String(raw)}`).toHaveLength(1);
      // last fallback mirrors the same parseDollar → same expected value
      expect(markets[0].yesMid, `raw=${String(raw)}`).toBe(expected);
    }
  });

  it('rejects non-string non-number price types (bool/array/object) → null', async () => {
    for (const raw of [true, false, [], {}, () => 0]) {
      const markets = await loadWith({ yes_bid_dollars: raw, yes_ask_dollars: raw, last_price_dollars: raw });
      expect(markets[0].yesBid).toBeNull();
      expect(markets[0].yesAsk).toBeNull();
      expect(markets[0].yesMid).toBeNull();
    }
  });
});

describe('I2 cache freshness gate', () => {
  let tmpDir: string;
  let cachePath: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-cache-'));
    cachePath = path.join(tmpDir, 'kalshi-open-markets.json');
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeCache = (markets: unknown[], mtimeMs: number) => {
    fs.writeFileSync(cachePath, JSON.stringify(markets));
    const stamp = new Date(mtimeMs);
    fs.utimesSync(cachePath, stamp, stamp);
  };

  it('fresh cache returns WITHOUT fetching; observedAtMs backfilled from mtime only when absent', async () => {
    const mtime = NOW - 1000;
    writeCache(
      [
        mkMarket({ ticker: 'A', observedAtMs: 12345 }),
        mkMarket({ ticker: 'B' }), // no observedAtMs → backfilled
      ],
      mtime,
    );
    const { impl, callCount } = stubFetch([]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW, ttlMs: 60_000 });
    expect(callCount()).toBe(0);
    expect(res).toHaveLength(2);
    expect(res[0].observedAtMs).toBe(12345); // existing preserved
    expect(res[1].observedAtMs).toBe(mtime); // backfilled
  });

  it('stale cache (age >= ttl) triggers refetch', async () => {
    writeCache([mkMarket({ ticker: 'OLD' })], NOW - 120_000);
    const { impl, callCount } = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'NEW', yes_bid_dollars: '0.5', yes_ask_dollars: '0.6' }] }] }]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW, ttlMs: 60_000 });
    expect(callCount()).toBe(1);
    expect(res.map((m) => m.ticker)).toEqual(['NEW']);
  });

  it('future-dated cache (mtime > now + 60s) triggers refetch even within ttl', async () => {
    writeCache([mkMarket({ ticker: 'FUTURE' })], NOW + 120_000);
    const { impl, callCount } = stubFetch([{ events: [] }]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW, ttlMs: 3_600_000 });
    expect(callCount()).toBe(1);
    expect(res).toHaveLength(0);
  });

  it('corrupt / non-array cache JSON → treated as no cache (refetch, no throw)', async () => {
    fs.writeFileSync(cachePath, '{not json');
    const { impl, callCount } = stubFetch([{ events: [] }]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW });
    expect(callCount()).toBe(1);
    expect(res).toHaveLength(0);
  });
});

describe('I3 fetch pagination & filtering', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-pages-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('excludes sports category (case-insensitive, trimmed) and KXESOCCER/KXMVE event tickers', async () => {
    const { impl } = stubFetch([
      {
        events: [
          { title: 'Sports', category: 'Sports ', event_ticker: 'KXBASE', markets: [{ ticker: 'SPORT1' }] },
          { title: 'Soccer', category: 'politics', event_ticker: 'KXESOCCER-X', markets: [{ ticker: 'SOCCER1' }] },
          { title: 'MV', category: 'politics', event_ticker: 'KXMVE-2026', markets: [{ ticker: 'MVE1' }] },
          { title: 'Kept', category: 'politics', event_ticker: 'KXPOL', markets: [{ ticker: 'KEEP1' }] },
        ],
      },
    ]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW });
    expect(res.map((m) => m.ticker)).toEqual(['KEEP1']);
  });

  it('skips markets with blank tickers; missing close_time → null; observedAtMs === nowMs', async () => {
    const { impl } = stubFetch([
      {
        events: [
          {
            title: 'T',
            event_ticker: 'KXT',
            markets: [
              { ticker: '  ', title: 'blank' },
              { ticker: 'OK1', title: 'ok', close_time: '2026-12-31T00:00:00Z' },
              { ticker: 'OK2', title: 'no close' },
            ],
          },
        ],
      },
    ]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW });
    expect(res.map((m) => m.ticker)).toEqual(['OK1', 'OK2']);
    expect(res[0].closeTime).toBe('2026-12-31T00:00:00Z');
    expect(res[1].closeTime).toBeNull();
    for (const m of res) expect(m.observedAtMs).toBe(NOW);
  });

  it('maxPages caps fetch count; empty cursor stops after first page', async () => {
    const pages = [
      { events: [{ title: 'A', event_ticker: 'KXA', markets: [{ ticker: 'A1' }] }], cursor: 'c1' },
      { events: [{ title: 'B', event_ticker: 'KXB', markets: [{ ticker: 'B1' }] }], cursor: 'c2' },
      { events: [{ title: 'C', event_ticker: 'KXC', markets: [{ ticker: 'C1' }] }], cursor: null },
    ];
    const { impl, callCount } = stubFetch(pages);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW, maxPages: 2 });
    expect(callCount()).toBe(2);
    expect(res.map((m) => m.ticker)).toEqual(['A1', 'B1']);
  });

  it('non-ok response breaks the loop; all-failed fetch falls back to stale cache', async () => {
    // Hand-write a STALE cache entry (mtime = NOW - 120s, ttl = 60s) so the
    // refetch trigger is unambiguously the stale gate, not the future-dated gate.
    fs.writeFileSync(path.join(tmpDir, 'kalshi-open-markets.json'), JSON.stringify([mkMarket({ ticker: 'CACHED1' })]));
    const stale = NOW - 120_000;
    const stamp = new Date(stale);
    fs.utimesSync(path.join(tmpDir, 'kalshi-open-markets.json'), stamp, stamp);
    const failFetch = stubFetch([], false);
    const res = await loadKalshiOpenMarkets({ fetchImpl: failFetch.impl, cacheDir: tmpDir, nowMs: NOW, ttlMs: 60_000 });
    expect(failFetch.callCount()).toBe(1);
    expect(res.map((m) => m.ticker)).toEqual(['CACHED1']);
  });

  it('partial failure: page 0 ok, page 1 non-ok → returns page-0 data (no cache fallback)', async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      if (calls === 1) return { ok: true, json: async () => ({ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'P0' }] }], cursor: 'c1' }) };
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW });
    expect(calls).toBe(2);
    expect(res.map((m) => m.ticker)).toEqual(['P0']);
  });
});

describe('I4 mid derivation (crossed books, zero sides, last fallback)', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-mid-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const loadOne = async (m: Record<string, unknown>) => {
    const { impl } = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'M1', ...m }] }] }]);
    const res = await loadKalshiOpenMarkets({ fetchImpl: impl, cacheDir: tmpDir, nowMs: NOW });
    return res[0];
  };

  it('normal book → rounded midpoint', async () => {
    const m = await loadOne({ yes_bid_dollars: '0.4', yes_ask_dollars: '0.6' });
    expect(m.yesMid).toBe(0.5);
  });

  it('CROSSED book (ask < bid) still yields a mid — implicit invariant', async () => {
    const dir1 = fs.mkdtempSync(path.join(tmpDir, 'cross-'));
    const dir2 = fs.mkdtempSync(path.join(tmpDir, 'cross-'));
    const f1 = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'M1', yes_bid_dollars: '0.99', yes_ask_dollars: '0.01' }] }] }]);
    const extreme = await loadKalshiOpenMarkets({ fetchImpl: f1.impl, cacheDir: dir1, nowMs: NOW });
    expect(extreme[0].yesMid).toBe(0.5);
    const f2 = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'M1', yes_bid_dollars: '0.9', yes_ask_dollars: '0.05' }] }] }]);
    const mild = await loadKalshiOpenMarkets({ fetchImpl: f2.impl, cacheDir: dir2, nowMs: NOW });
    expect(mild[0].yesMid).toBe(0.475);
  });

  it('zero side is NOT a valid mid → last fallback (only when last > 0)', async () => {
    const zeroBid = await loadOne({ yes_bid_dollars: '0', yes_ask_dollars: '0.6', last_price_dollars: '0.55' });
    expect(zeroBid.yesMid).toBe(0.55);
    const zeroAsk = await loadOne({ yes_bid_dollars: '0.4', yes_ask_dollars: '0', last_price_dollars: '0.55' });
    expect(zeroAsk.yesMid).toBe(0.55);
  });

  it('zero last with valid book sides still uses mid; zero everything → null', async () => {
    const dir1 = fs.mkdtempSync(path.join(tmpDir, 'zero-'));
    const dir2 = fs.mkdtempSync(path.join(tmpDir, 'zero-'));
    const f1 = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'M1', yes_bid_dollars: '0.4', yes_ask_dollars: '0.6', last_price_dollars: '0' }] }] }]);
    const zeroLast = await loadKalshiOpenMarkets({ fetchImpl: f1.impl, cacheDir: dir1, nowMs: NOW });
    expect(zeroLast[0].yesMid).toBe(0.5);
    const f2 = stubFetch([{ events: [{ title: 'T', event_ticker: 'KXT', markets: [{ ticker: 'M1', yes_bid_dollars: '0', yes_ask_dollars: '0', last_price_dollars: '0' }] }] }]);
    const allZero = await loadKalshiOpenMarkets({ fetchImpl: f2.impl, cacheDir: dir2, nowMs: NOW });
    expect(allZero[0].yesMid).toBeNull();
  });

  it('no sides, no last → null mid', async () => {
    const m = await loadOne({});
    expect(m.yesMid).toBeNull();
  });
});

describe('I5 matchKalshiMarket gates & tie-breaking', () => {
  it('empty / stopword-only question → null without scanning', () => {
    const markets = [mkMarket({ title: 'fed rate decision', yesMid: 0.5 })];
    expect(matchKalshiMarket('', markets)).toBeNull();
    expect(matchKalshiMarket('the and for', markets)).toBeNull();
    expect(matchKalshiMarket('!!! ???', markets)).toBeNull();
  });

  it('numeric tokens in question must ALL appear in the market (hard gate)', () => {
    const markets = [mkMarket({ title: 'fed rate decision 2026', yesMid: 0.5 })];
    expect(matchKalshiMarket('fed rate 2026', markets)?.market.ticker).toBe('KXTEST');
    expect(matchKalshiMarket('fed rate 2027', markets)).toBeNull(); // 2027 missing
  });

  it('minScore gate is INCLUSIVE on the UNROUNDED score; reported score is 3dp-rounded', () => {
    // q={alpha,beta,gamma,delta} (4), m={alpha,beta,zulu} (3) → inter=2, union=5 → 0.4 exact.
    const m = mkMarket({ title: 'alpha beta zulu', yesMid: 0.5 });
    const hit = matchKalshiMarket('alpha beta gamma delta', [m], 0.4);
    expect(hit).not.toBeNull();
    expect(hit!.score).toBe(0.4);
    // Raise minScore just above the exact ratio → null (gate uses unrounded score).
    expect(matchKalshiMarket('alpha beta gamma delta', [m], 0.4001)).toBeNull();
  });

  it('ties → FIRST market wins (strict >)', () => {
    const a = mkMarket({ ticker: 'FIRST', title: 'fed rate decision', yesMid: 0.5 });
    const b = mkMarket({ ticker: 'SECOND', title: 'fed rate decision', yesMid: 0.6 });
    const hit = matchKalshiMarket('fed rate decision', [a, b]);
    expect(hit?.market.ticker).toBe('FIRST');
  });

  it('skips markets with non-number yesMid or non-string title; NaN mid PASSES the typeof gate', () => {
    const markets = [
      mkMarket({ ticker: 'NANMID', title: 'fed rate decision', yesMid: NaN }),
      mkMarket({ ticker: 'NULLMID', title: 'fed rate decision', yesMid: null }),
      mkMarket({ ticker: 'NOTITLE', title: 42 as unknown as string, yesMid: 0.5 }),
      mkMarket({ ticker: 'GOOD', title: 'fed rate decision', yesMid: 0.5 }),
    ];
    // NaN mid: typeof NaN === 'number' passes the typeof gate → NANMID is
    // matchable and, with identical scores, wins the strict-> tie (first).
    // This locks the CURRENT behavior (NaN mid is NOT filtered by typeof).
    const hit = matchKalshiMarket('fed rate decision', markets);
    expect(hit).not.toBeNull();
    expect(hit!.market.ticker).toBe('NANMID');
  });
});

describe('I6 toKalshiVenueL2Quote bounds & synthesis', () => {
  it('mid must be finite in (0,1) EXCLUSIVE — 0, 1, NaN, Infinity, -0.5 → null', () => {
    for (const mid of [0, 1, NaN, Infinity, -Infinity, -0.5]) {
      expect(toKalshiVenueL2Quote(mkMarket({ yesMid: mid, title: 'T', ticker: 'X' }))).toBeNull();
    }
  });

  it('synthesizes bid/ask as mid ∓ 0.005 (4dp) when sides missing', () => {
    const q = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, title: 'T', ticker: 'X' }));
    expect(q).not.toBeNull();
    expect(q!.yesBid).toBe(0.495);
    expect(q!.yesAsk).toBe(0.505);
  });

  it('clamps synthesized sides to [0.01, 0.99]; mids in (0.995,1) and (0,0.005) produce CROSSED books → null', () => {
    // mid=0.9975: ask = min(0.99, round(1.0025,4)) = 0.99; bid = round(0.9925,4) = 0.9925
    // ask(0.99) < bid(0.9925) → CROSSED → null! This is a real counterexample:
    // a mid in (0.995, 1) produces a crossed synthesized book → REJECTED.
    const hi = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.9975, title: 'T', ticker: 'X' }));
    expect(hi).toBeNull(); // ask clamped to 0.99 < bid 0.9925 → crossed → null
    // mid=0.99: ask = min(0.99, round(0.995,4)) = 0.99; bid = round(0.985,4) = 0.985 → valid
    const ok = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.99, title: 'T', ticker: 'X' }));
    expect(ok).not.toBeNull();
    expect(ok!.yesAsk).toBe(0.99);
    expect(ok!.yesBid).toBe(0.985);
    // mid=0.0025: bid = max(0.01, round(-0.0025,4)) = 0.01; ask = round(0.0075,4) = 0.0075
    // bid(0.01) > ask(0.0075) → CROSSED → null!
    const lo = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.0025, title: 'T', ticker: 'X' }));
    expect(lo).toBeNull(); // bid floored to 0.01 > ask 0.0075 → crossed → null
    // mid=0.01: bid = max(0.01, round(0.005,4)) = 0.01; ask = round(0.015,4) = 0.015 → valid
    const loOk = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.01, title: 'T', ticker: 'X' }));
    expect(loOk).not.toBeNull();
    expect(loOk!.yesBid).toBe(0.01);
    expect(loOk!.yesAsk).toBe(0.015);
  });

  it('rejects crossed / degenerate explicit books', () => {
    // ask < bid → null
    expect(toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, yesBid: 0.6, yesAsk: 0.4, title: 'T', ticker: 'X' }))).toBeNull();
    // bid=0 (not > 0) → synthesized from mid; mid null → bid null → null
    expect(toKalshiVenueL2Quote(mkMarket({ yesMid: null, yesBid: 0, yesAsk: 0.5, title: 'T', ticker: 'X' }))).toBeNull();
    // ask=1 (not < 1) → synthesized from mid=0.5 → ask=0.505; bid=0.5 explicit → valid
    // (ask=1 is rejected by the < 1 gate, but mid synthesis rescues it)
    const rescued = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, yesBid: 0.5, yesAsk: 1, title: 'T', ticker: 'X' }));
    expect(rescued).not.toBeNull();
    expect(rescued!.yesAsk).toBe(0.505);
  });

  it('unparseable closeTime → closeTimeMs null; valid ISO → epoch ms', () => {
    const bad = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, closeTime: 'garbage', title: 'T', ticker: 'X' }));
    expect(bad!.closeTimeMs).toBeNull();
    const good = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, closeTime: '2026-12-31T00:00:00Z', title: 'T', ticker: 'X' }));
    expect(good!.closeTimeMs).toBe(Date.parse('2026-12-31T00:00:00Z'));
  });

  it('non-finite observedAtMs → fallbackObservedAtMs; finite → echoed', () => {
    const fb = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, observedAtMs: NaN, title: 'T', ticker: 'X' }), 999);
    expect(fb!.observedAtMs).toBe(999);
    const echo = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, observedAtMs: 1234, title: 'T', ticker: 'X' }), 999);
    expect(echo!.observedAtMs).toBe(1234);
  });

  it('shape: venue=kalshi, oracleClass=CFTC_REGULATED, reliability=0.95', () => {
    const q = toKalshiVenueL2Quote(mkMarket({ yesMid: 0.5, ticker: 'TICK', title: 'Title', closeTime: null }));
    expect(q!.venue).toBe('kalshi');
    expect(q!.contractId).toBe('TICK');
    expect(q!.title).toBe('Title');
    expect(q!.oracleClass).toBe('CFTC_REGULATED');
    expect(q!.reliability).toBe(0.95);
  });
});

describe('I7 tokenizeForMatch normalization', () => {
  it('strips thousands commas only before exactly 3 digits + word boundary', () => {
    expect(Array.from(tokenizeForMatch('rate 1,234 above'))).toContain('1234');
    expect(Array.from(tokenizeForMatch('rate 1,2345 above'))).not.toContain('12345');
    // '1,2345' → comma NOT stripped (4 digits) → token '1' (single digit, kept as digit)
    expect(Array.from(tokenizeForMatch('1,2345'))).toContain('1');
  });

  it('strips trailing .0+ but splits meaningful decimals on the dot (punctuation → space)', () => {
    // '5.0%' → .0+ stripped → '5' (pure digit token, kept)
    expect(Array.from(tokenizeForMatch('rate 5.0%'))).toContain('5');
    expect(Array.from(tokenizeForMatch('rate 5.0%'))).not.toContain('5.0');
    // '1.05' → dot is punctuation → replaced by space → tokens '1' and '05'
    // ('1' kept as pure digit; '05' is 2 chars, not pure-digit? Actually /^\d+$/ matches '05' → kept)
    const toks = tokenizeForMatch('rate 1.05');
    expect(toks.has('1')).toBe(true);
    expect(toks.has('05')).toBe(true);
    expect(toks.has('1.05')).toBe(false); // dots never survive tokenization
  });

  it('keeps tokens length >= 3 OR pure digits; removes stopwords', () => {
    const toks = tokenizeForMatch('the Fed will rate and 42');
    expect(toks.has('fed')).toBe(true);
    expect(toks.has('rate')).toBe(true);
    expect(toks.has('42')).toBe(true);
    expect(toks.has('the')).toBe(false);
    expect(toks.has('will')).toBe(false);
    expect(toks.has('and')).toBe(false);
  });

  it('non-ASCII chars become spaces → CJK/Cyrillic titles tokenize empty', () => {
    expect(tokenizeForMatch('中文测试').size).toBe(0);
    expect(tokenizeForMatch('Привет').size).toBe(0);
  });

  it('returns a Set (dedup)', () => {
    const toks = tokenizeForMatch('fed fed fed rate');
    expect(toks).toBeInstanceOf(Set);
    expect(toks.size).toBe(2);
  });
});