/**
 * EVERGREEN-INVARIANT-RESOLUTION-TRACKER
 *
 * Invariant / counterexample lock for `resolution-tracker.ts`:
 *   - computeResolution
 *   - clobResolutionFetcher
 *   - backfillClosedTradeResolutions
 *   - resolveOpenPaperTrades
 *   - isResolvedRow
 *   - module export contract
 *
 * Strictly offline: every test uses either an injected MarketResolutionFetcher
 * or a stubbed global `fetch` (restored via `vi.unstubAllGlobals()`), and an
 * isolated temp SQLite database via `fs.mkdtempSync` cleaned up in `afterEach`.
 *
 * Invariant catalog:
 *   RT1  computeResolution: binary payout symmetry, zero-fee algebraic identity,
 *        complementary YES+NO conservation, exact 4-key shape, extreme (0,1) bounds.
 *   RT2  computeResolution: strict invalid-input throws (side, entryPrice 0/1/neg/NaN/±Inf,
 *        sizeUsd 0/-0/neg/NaN/-Inf).
 *   RT3  clobResolutionFetcher: URL encodeURIComponent, AbortSignal.timeout wiring,
 *        tokens[] winner === true strict boolean check, case-insensitive YES/NO,
 *        non-binary rejection, end_date_iso vs Date.now() settledAt fallback.
 *   RT4  clobResolutionFetcher: fail-closed on non-ok HTTP, closed !== true,
 *        network/abort rejection, malformed JSON, null JSON payload.
 *   RT5  backfillClosedTradeResolutions: active-first ahead of shadow +
 *        created_at DESC tie-break; maxMarkets [1..200] & maxRows [1..5000]
 *        clamping, flooring, and non-finite fallback to defaults.
 *   RT6  backfillClosedTradeResolutions: realized-field immutability (pnl, exit_price,
 *        closed_at, exit_reason, status, mtm/clv), provenance preservation vs fill,
 *        market deduplication, empty market_id skip, idempotency, partial failure
 *        isolation & stillUnresolved scoping to queriedSet only.
 *   RT7  resolveOpenPaperTrades: multi-page pagination (>1000 open trades) and
 *        mode='all' coverage (both active and shadow open trades settle).
 *   RT8  resolveOpenPaperTrades: partial fetcher failure isolation, corrupted
 *        ledger row skip (raw SQL bypass), settledAt || now fallback, default vs
 *        custom resolutionSource.
 *   RT9  resolveOpenPaperTrades: backfillClosed toggle (default true / explicit false
 *        for both open=0 and open>0) and backfillMaxMarkets forwarding.
 *   RT10 isResolvedRow: exact status === 'closed' predicate.
 *   RT11 Export contract: exact 5 named runtime exports, no default export.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import {
  SqlitePaperStore,
  type PaperTradeRecordInput,
  type PaperTradeRow,
} from '../sqlite-paper-store';
import {
  computeResolution,
  clobResolutionFetcher,
  backfillClosedTradeResolutions,
  resolveOpenPaperTrades,
  isResolvedRow,
  type MarketResolution,
  type MarketResolutionFetcher,
} from '../resolution-tracker';
import * as resolutionTrackerModule from '../resolution-tracker';

let tmpDir: string;
let dbPath: string;
let store: SqlitePaperStore;
let seq = 0;

function makeTrade(overrides: Partial<PaperTradeRecordInput> = {}): PaperTradeRecordInput {
  seq += 1;
  return {
    id: `inv-trade-${seq}`,
    marketId: '0xmarket-alpha',
    side: 'YES',
    sizeUsd: 100,
    entryPrice: 0.4,
    strategy: 'endgame-v2',
    source: 'qwen',
    confidence: 0.8,
    ...overrides,
  };
}

beforeEach(() => {
  seq = 0;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolution-tracker-inv-'));
  dbPath = path.join(tmpDir, 'paper-trades.db');
  store = new SqlitePaperStore(dbPath);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── RT1: computeResolution — symmetry & algebraic invariants ────────────────

describe('RT1: computeResolution binary payout symmetry & algebraic invariants', () => {
  it('RT1a: YES-win and NO-win are identical for same (entryPrice, sizeUsd); YES-loss and NO-loss are identical', () => {
    const prices = [0.01, 0.15, 0.35, 0.5, 0.65, 0.85, 0.99];
    const sizes = [1, 10, 75.5, 1000];

    for (const p of prices) {
      for (const s of sizes) {
        const yesWin = computeResolution('YES', p, s, 'YES');
        const noWin = computeResolution('NO', p, s, 'NO');
        expect(yesWin).toEqual(noWin);
        expect(yesWin.won).toBe(true);
        expect(yesWin.exitPrice).toBe(1.0);
        expect(yesWin.shares).toBeCloseTo(s / p, 12);
        // Zero-fee binary payout conservation: pnl + cost === shares * $1
        expect(yesWin.pnl + s).toBeCloseTo(yesWin.shares, 10);

        const yesLoss = computeResolution('YES', p, s, 'NO');
        const noLoss = computeResolution('NO', p, s, 'YES');
        expect(yesLoss).toEqual(noLoss);
        expect(yesLoss.won).toBe(false);
        expect(yesLoss.exitPrice).toBe(0.0);
        expect(yesLoss.shares).toBeCloseTo(s / p, 12);
        expect(yesLoss.pnl).toBe(-s);
      }
    }
  });

  it('RT1b: complementary YES@p + NO@(1-p) hedged portfolio has exact zero net PnL under both outcomes', () => {
    const pairs = [0.1, 0.27, 0.5, 0.73, 0.92];
    const targetShares = 200;

    for (const p of pairs) {
      const yesCost = p * targetShares;
      const noCost = (1 - p) * targetShares;
      for (const outcome of ['YES', 'NO'] as const) {
        const yRes = computeResolution('YES', p, yesCost, outcome);
        const nRes = computeResolution('NO', 1 - p, noCost, outcome);
        expect(yRes.pnl + nRes.pnl).toBeCloseTo(0, 10);
        expect(yRes.won !== nRes.won).toBe(true);
      }
    }
  });

  it('RT1c: exact 4-key return shape and extreme valid (0, 1) bounds remain finite', () => {
    const res = computeResolution('YES', 0.25, 50, 'YES');
    expect(Object.keys(res).sort()).toEqual(['exitPrice', 'pnl', 'shares', 'won']);

    const lowEdge = computeResolution('YES', 1e-6, 10, 'YES');
    expect(Number.isFinite(lowEdge.shares)).toBe(true);
    expect(Number.isFinite(lowEdge.pnl)).toBe(true);
    expect(lowEdge.pnl).toBeGreaterThan(0);

    const highEdge = computeResolution('NO', 1 - 1e-6, 10, 'NO');
    expect(Number.isFinite(highEdge.shares)).toBe(true);
    expect(Number.isFinite(highEdge.pnl)).toBe(true);
    expect(highEdge.pnl).toBeGreaterThan(0);
    expect(highEdge.pnl).toBeLessThan(1e-4);
  });
});

// ─── RT2: computeResolution — invalid input throws ───────────────────────────

describe('RT2: computeResolution invalid input throws', () => {
  it('RT2a: rejects invalid side values', () => {
    const badSides = ['yes', 'no', '', 'MAYBE', 'BOTH', undefined, null, 1];
    for (const bad of badSides) {
      expect(() =>
        computeResolution(bad as unknown as 'YES', 0.5, 100, 'YES'),
      ).toThrow(/Invalid side/);
    }
  });

  it('RT2b: rejects entryPrice at or outside (0, 1) exclusive including NaN and ±Infinity', () => {
    const badPrices = [0, -0, 1, -0.0001, -1, 1.0001, 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const p of badPrices) {
      expect(() => computeResolution('YES', p, 100, 'YES')).toThrow(/Invalid entry price/);
    }
  });

  it('RT2c: rejects sizeUsd <= 0, NaN, and -Infinity', () => {
    const badSizes = [0, -0, -1e-9, -100, Number.NaN, Number.NEGATIVE_INFINITY];
    for (const s of badSizes) {
      expect(() => computeResolution('NO', 0.5, s, 'NO')).toThrow(/Invalid size/);
    }
  });
});

// ─── RT3: clobResolutionFetcher — URL, signal, and tokens[] parsing ──────────

describe('RT3: clobResolutionFetcher URL encoding, signal, and tokens[] parsing', () => {
  it('RT3a: encodes conditionId in CLOB URL and passes an AbortSignal', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return {
        ok: true,
        json: async () => ({
          condition_id: '0xabc/def?x=1&y=2',
          closed: true,
          end_date_iso: '2026-11-15T00:00:00Z',
          tokens: [
            { outcome: 'Yes', winner: true },
            { outcome: 'No', winner: false },
          ],
        }),
      };
    });

    const res = await clobResolutionFetcher('0xabc/def?x=1&y=2');
    expect(capturedUrl).toBe(
      `https://clob.polymarket.com/markets/${encodeURIComponent('0xabc/def?x=1&y=2')}`,
    );
    expect(capturedInit?.signal).toBeInstanceOf(AbortSignal);
    expect(res).toEqual({
      outcome: 'YES',
      settledAt: new Date('2026-11-15T00:00:00Z').getTime(),
    });
  });

  it('RT3b: normalizes outcome case-insensitively and requires strict winner === true', async () => {
    const cases: Array<{ outcome: string; winner: unknown; expected: 'YES' | 'NO' | null }> = [
      { outcome: 'yes', winner: true, expected: 'YES' },
      { outcome: 'YES', winner: true, expected: 'YES' },
      { outcome: 'no', winner: true, expected: 'NO' },
      { outcome: 'No', winner: true, expected: 'NO' },
      { outcome: 'Yes', winner: 1, expected: null },
      { outcome: 'Yes', winner: 'true', expected: null },
      { outcome: 'Draw', winner: true, expected: null },
      { outcome: '', winner: true, expected: null },
    ];

    for (const c of cases) {
      vi.stubGlobal('fetch', async () => ({
        ok: true,
        json: async () => ({
          condition_id: '0xm',
          closed: true,
          end_date_iso: '2026-10-01T00:00:00Z',
          tokens: [{ outcome: c.outcome, winner: c.winner }],
        }),
      }));
      const res = await clobResolutionFetcher('0xm');
      if (c.expected === null) {
        expect(res).toBeNull();
      } else {
        expect(res?.outcome).toBe(c.expected);
      }
    }
  });

  it('RT3c: returns null when tokens is missing or empty, and falls back to Date.now() when end_date_iso is absent', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ condition_id: '0xm', closed: true }),
    }));
    expect(await clobResolutionFetcher('0xm')).toBeNull();

    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ condition_id: '0xm', closed: true, tokens: [] }),
    }));
    expect(await clobResolutionFetcher('0xm')).toBeNull();

    vi.useFakeTimers();
    const fixedNow = 1_765_000_000_000;
    vi.setSystemTime(fixedNow);
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({
        condition_id: '0xm',
        closed: true,
        tokens: [{ outcome: 'No', winner: true }],
      }),
    }));
    expect(await clobResolutionFetcher('0xm')).toEqual({
      outcome: 'NO',
      settledAt: fixedNow,
    });
  });
});

// ─── RT4: clobResolutionFetcher — fail-closed guards ─────────────────────────

describe('RT4: clobResolutionFetcher fail-closed guards', () => {
  it('RT4a: returns null on non-ok HTTP status without parsing body', async () => {
    let jsonCalled = false;
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 503,
      json: async () => {
        jsonCalled = true;
        return { closed: true, tokens: [{ outcome: 'Yes', winner: true }] };
      },
    }));
    expect(await clobResolutionFetcher('0xerr')).toBeNull();
    expect(jsonCalled).toBe(false);
  });

  it('RT4b: returns null when closed is false or missing, even with winner: true', async () => {
    for (const payload of [
      { condition_id: '0xm', closed: false, tokens: [{ outcome: 'Yes', winner: true }] },
      { condition_id: '0xm', tokens: [{ outcome: 'Yes', winner: true }] },
    ]) {
      vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => payload }));
      expect(await clobResolutionFetcher('0xm')).toBeNull();
    }
  });

  it('RT4c: returns null on network rejection, AbortError timeout, invalid JSON, or null payload', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    });
    expect(await clobResolutionFetcher('0xtimeout')).toBeNull();

    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    expect(await clobResolutionFetcher('0xnet')).toBeNull();

    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    }));
    expect(await clobResolutionFetcher('0xbadjson')).toBeNull();

    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => null,
    }));
    expect(await clobResolutionFetcher('0xnullbody')).toBeNull();
  });
});

// ─── RT5: backfillClosedTradeResolutions — ordering & bounds clamping ────────

describe('RT5: backfillClosedTradeResolutions active-first ordering & maxMarkets/maxRows clamping', () => {
  it('RT5a: orders active ahead of shadow regardless of created_at, and created_at DESC within each mode', async () => {
    // Older active
    store.record(makeTrade({ id: 'act-1', marketId: '0xact-old', mode: 'active', createdAt: 1000 }));
    store.closeEarly('act-1', { exitPrice: 0.45, pnl: 5, reason: 'take-profit', closedAt: 1500 });
    // Middle active
    store.record(makeTrade({ id: 'act-2', marketId: '0xact-mid', mode: 'active', createdAt: 1500 }));
    store.closeEarly('act-2', { exitPrice: 0.45, pnl: 5, reason: 'take-profit', closedAt: 1600 });
    // Newer active
    store.record(makeTrade({ id: 'act-3', marketId: '0xact-new', mode: 'active', createdAt: 2000 }));
    store.closeEarly('act-3', { exitPrice: 0.45, pnl: 5, reason: 'take-profit', closedAt: 2500 });
    // Brand-new shadow (must sort AFTER all active rows despite higher created_at)
    store.record(makeTrade({ id: 'shd-1', marketId: '0xshd-newest', mode: 'shadow', createdAt: 999999 }));
    store.closeEarly('shd-1', { exitPrice: 0.45, pnl: 5, reason: 'stop-loss', closedAt: 1000000 });

    const queried: string[] = [];
    const rep = await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => {
        queried.push(m);
        return { outcome: 'YES', settledAt: 2000000 };
      },
      maxMarkets: 3,
    });

    expect(queried).toEqual(['0xact-new', '0xact-mid', '0xact-old']);
    expect(rep).toEqual({ checked: 4, marketsQueried: 3, backfilled: 3, stillUnresolved: 0 });
    expect(store.get('shd-1')?.resolved_outcome).toBeNull();
  });

  it('RT5b: clamps maxMarkets to [1, 200] with floor, and falls back to 25 on non-finite values', async () => {
    for (let i = 1; i <= 5; i++) {
      store.record(makeTrade({ id: `c-${i}`, marketId: `0xm-${i}`, createdAt: 1000 + i }));
      store.closeEarly(`c-${i}`, { exitPrice: 0.5, pnl: 0, reason: 'capital-rotation', closedAt: 2000 + i });
    }

    // maxMarkets <= 0 clamps to 1
    const qZero: string[] = [];
    const rZero = await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => { qZero.push(m); return null; },
      maxMarkets: 0,
    });
    expect(qZero).toHaveLength(1);
    expect(rZero.marketsQueried).toBe(1);

    // Negative maxMarkets clamps to 1
    const qNeg: string[] = [];
    await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => { qNeg.push(m); return null; },
      maxMarkets: -10,
    });
    expect(qNeg).toHaveLength(1);

    // Fractional maxMarkets floors (2.9 -> 2)
    const qFrac: string[] = [];
    await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => { qFrac.push(m); return null; },
      maxMarkets: 2.9,
    });
    expect(qFrac).toHaveLength(2);

    // NaN / Infinity fall back to default 25 (all 5 markets queried)
    const qNaN: string[] = [];
    await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => { qNaN.push(m); return null; },
      maxMarkets: Number.NaN,
    });
    expect(qNaN).toHaveLength(5);

    const qInf: string[] = [];
    await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => { qInf.push(m); return null; },
      maxMarkets: Number.POSITIVE_INFINITY,
    });
    expect(qInf).toHaveLength(5);
  });

  it('RT5c: caps maxMarkets at 200 even when caller requests 500', async () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec('BEGIN');
    const stmt = raw.prepare(
      `INSERT INTO paper_trades_v3
       (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, exit_price, pnl, created_at, closed_at, venue, mode)
       VALUES (?, ?, 'YES', 10, 0.5, 'endgame-v2', 'qwen', 0.8, 'closed', 0.5, 0, ?, ?, 'polymarket', 'active')`,
    );
    for (let i = 1; i <= 205; i++) {
      stmt.run(`cap-${i}`, `0xcap-${i}`, 1000 + i, 2000 + i);
    }
    raw.exec('COMMIT');
    raw.close();

    const queried: string[] = [];
    const rep = await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => {
        queried.push(m);
        return null;
      },
      maxMarkets: 500,
    });
    expect(queried).toHaveLength(200);
    expect(rep.checked).toBe(205);
    expect(rep.marketsQueried).toBe(200);
    // Only rows in queriedSet count toward stillUnresolved (200, not 205)
    expect(rep.stillUnresolved).toBe(200);
  });

  it('RT5d: clamps maxRows to [1, 5000] with floor and non-finite fallback to 500', async () => {
    for (let i = 1; i <= 4; i++) {
      store.record(makeTrade({ id: `r-${i}`, marketId: `0xr-${i}`, createdAt: 1000 + i }));
      store.closeEarly(`r-${i}`, { exitPrice: 0.5, pnl: 0, reason: 'stop-loss', closedAt: 2000 + i });
    }

    const rZero = await backfillClosedTradeResolutions(store, {
      fetcher: async () => null,
      maxRows: 0,
    });
    expect(rZero.checked).toBe(1);
    expect(rZero.marketsQueried).toBe(1);

    const rFrac = await backfillClosedTradeResolutions(store, {
      fetcher: async () => null,
      maxRows: 2.8,
    });
    expect(rFrac.checked).toBe(2);
    expect(rFrac.marketsQueried).toBe(2);

    const rNaN = await backfillClosedTradeResolutions(store, {
      fetcher: async () => null,
      maxRows: Number.NaN,
    });
    expect(rNaN.checked).toBe(4);
  });
});

// ─── RT6: backfillClosedTradeResolutions — immutability, dedupe, idempotency ─

describe('RT6: backfillClosedTradeResolutions immutability, deduplication & idempotency', () => {
  it('RT6a: never mutates pnl, exit_price, closed_at, exit_reason, status, mtm, or clv fields', async () => {
    store.record(makeTrade({ id: 'imm-1', marketId: '0ximm', side: 'YES', entryPrice: 0.42, sizeUsd: 80 }));
    store.closeEarly('imm-1', {
      exitPrice: 0.31,
      pnl: -20.95238,
      reason: 'stop-loss',
      closedAt: 1700500000000,
      mid: 0.32,
    });
    const before = store.get('imm-1')!;

    const rep = await backfillClosedTradeResolutions(store, {
      fetcher: async () => ({ outcome: 'YES', settledAt: 1700999999999 }),
      resolutionSource: 'clob-backfill',
    });
    expect(rep).toEqual({ checked: 1, marketsQueried: 1, backfilled: 1, stillUnresolved: 0 });

    const after = store.get('imm-1')!;
    expect(after.resolved_outcome).toBe('YES');
    // Preserves existing non-empty resolution_source ('clob-early-exit')
    expect(after.resolution_source).toBe(before.resolution_source);
    // Strict immutability of realized & trade fields
    expect(after.pnl).toBe(before.pnl);
    expect(after.exit_price).toBe(before.exit_price);
    expect(after.closed_at).toBe(before.closed_at);
    expect(after.exit_reason).toBe(before.exit_reason);
    expect(after.status).toBe(before.status);
    expect(after.mtm_price).toBe(before.mtm_price);
    expect(after.mtm_pnl).toBe(before.mtm_pnl);
    expect(after.clv_bps).toBe(before.clv_bps);
    expect(after.entry_price).toBe(before.entry_price);
    expect(after.size_usd).toBe(before.size_usd);
    expect(after.side).toBe(before.side);
  });

  it('RT6b: fills resolution_source when NULL or empty, deduplicates lookups, and is idempotent', async () => {
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      `INSERT INTO paper_trades_v3
       (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, exit_price, pnl, created_at, closed_at, resolution_source, venue, mode)
       VALUES
       ('dup-1', '0xshared', 'YES', 50, 0.5, 'endgame-v2', 'qwen', 0.8, 'closed', 0.6, 10, 1000, 1500, NULL, 'polymarket', 'active'),
       ('dup-2', '0xshared', 'NO', 50, 0.5, 'endgame-v2', 'qwen', 0.8, 'closed', 0.4, -10, 1001, 1501, '', 'polymarket', 'active'),
       ('empty-mkt', '', 'YES', 50, 0.5, 'endgame-v2', 'qwen', 0.8, 'closed', 0.5, 0, 1002, 1502, NULL, 'polymarket', 'active')`,
    );
    raw.close();

    const queried: string[] = [];
    const first = await backfillClosedTradeResolutions(store, {
      fetcher: async (m) => {
        queried.push(m);
        return { outcome: 'NO', settledAt: 2000 };
      },
      resolutionSource: 'custom-src',
    });

    expect(queried).toEqual(['0xshared']);
    expect(first).toEqual({ checked: 3, marketsQueried: 1, backfilled: 2, stillUnresolved: 0 });
    expect(store.get('dup-1')?.resolved_outcome).toBe('NO');
    expect(store.get('dup-1')?.resolution_source).toBe('custom-src');
    expect(store.get('dup-2')?.resolved_outcome).toBe('NO');
    expect(store.get('dup-2')?.resolution_source).toBe('custom-src');
    expect(store.get('empty-mkt')?.resolved_outcome).toBeNull();

    // Second pass: dup-1 & dup-2 are already backfilled; only empty-mkt remains and is skipped
    let secondCalls = 0;
    const second = await backfillClosedTradeResolutions(store, {
      fetcher: async () => {
        secondCalls += 1;
        return { outcome: 'YES', settledAt: 3000 };
      },
    });
    expect(secondCalls).toBe(0);
    expect(second).toEqual({ checked: 1, marketsQueried: 0, backfilled: 0, stillUnresolved: 0 });
  });

  it('RT6c: isolates partial fetcher failures and rejects invalid outcome strings from custom fetchers', async () => {
    store.record(makeTrade({ id: 'bf-ok', marketId: '0xok' }));
    store.closeEarly('bf-ok', { exitPrice: 0.5, pnl: 0, reason: 'stop-loss', closedAt: 1000 });
    store.record(makeTrade({ id: 'bf-err', marketId: '0xerr' }));
    store.closeEarly('bf-err', { exitPrice: 0.5, pnl: 0, reason: 'stop-loss', closedAt: 1001 });
    store.record(makeTrade({ id: 'bf-bad', marketId: '0xbad' }));
    store.closeEarly('bf-bad', { exitPrice: 0.5, pnl: 0, reason: 'stop-loss', closedAt: 1002 });

    const fetcher: MarketResolutionFetcher = async (m) => {
      if (m === '0xok') return { outcome: 'YES', settledAt: 2000 };
      if (m === '0xerr') throw new Error('boom');
      return { outcome: 'MAYBE' as unknown as 'YES', settledAt: 2000 };
    };

    const rep = await backfillClosedTradeResolutions(store, { fetcher });
    expect(rep).toEqual({ checked: 3, marketsQueried: 3, backfilled: 1, stillUnresolved: 2 });
    expect(store.get('bf-ok')?.resolved_outcome).toBe('YES');
    expect(store.get('bf-err')?.resolved_outcome).toBeNull();
    expect(store.get('bf-bad')?.resolved_outcome).toBeNull();
  });
});

// ─── RT7: resolveOpenPaperTrades — pagination & mode='all' ───────────────────

describe('RT7: resolveOpenPaperTrades pagination (>1000 trades) & shadow coverage', () => {
  it('RT7a: paginates past PAGE_SIZE=1000 and resolves both active and shadow open trades', async () => {
    const TOTAL = 1005;
    const raw = new DatabaseSync(dbPath);
    raw.exec('BEGIN');
    const stmt = raw.prepare(
      `INSERT INTO paper_trades_v3
       (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at, venue, mode)
       VALUES (?, ?, ?, 10, 0.5, 'endgame-v2', 'qwen', 0.8, 'open', ?, 'polymarket', ?)`,
    );
    for (let i = 1; i <= TOTAL; i++) {
      const mode = i % 5 === 0 ? 'shadow' : 'active';
      const marketId = i % 2 === 0 ? '0xpage-a' : '0xpage-b';
      const side = i % 3 === 0 ? 'NO' : 'YES';
      stmt.run(`pg-${i}`, marketId, side, 1000 + i, mode);
    }
    raw.exec('COMMIT');
    raw.close();

    const queried: string[] = [];
    const report = await resolveOpenPaperTrades(store, {
      fetcher: async (m) => {
        queried.push(m);
        return { outcome: m === '0xpage-a' ? 'YES' : 'NO', settledAt: 1700800000000 };
      },
      backfillClosed: false,
    });

    expect(queried.sort()).toEqual(['0xpage-a', '0xpage-b']);
    expect(report.checked).toBe(TOTAL);
    expect(report.resolved).toBe(TOTAL);
    expect(report.stillOpen).toBe(0);
    expect(report.details).toHaveLength(TOTAL);
    expect(store.list({ status: 'open', mode: 'all', limit: 10 })).toHaveLength(0);
    // Spot-check shadow trade settled properly
    const shadowRow = store.get('pg-5')!;
    expect(shadowRow.status).toBe('closed');
    expect(shadowRow.mode).toBe('shadow');
    expect(shadowRow.resolved_outcome).toBe('NO');
  });
});

// ─── RT8: resolveOpenPaperTrades — partial failure, invalid rows, resolvedAt ─

describe('RT8: resolveOpenPaperTrades partial failure, invalid ledger rows, and resolvedAt fallback', () => {
  it('RT8a: isolates per-market fetcher failures and keeps unresolved/failed markets open', async () => {
    store.record(makeTrade({ id: 't-ok', marketId: '0xok', side: 'YES', entryPrice: 0.5, sizeUsd: 50 }));
    store.record(makeTrade({ id: 't-throw', marketId: '0xthrow', side: 'YES', entryPrice: 0.5, sizeUsd: 50 }));
    store.record(makeTrade({ id: 't-open', marketId: '0xopen', side: 'NO', entryPrice: 0.5, sizeUsd: 50 }));

    const fetcher: MarketResolutionFetcher = async (m) => {
      if (m === '0xok') return { outcome: 'YES', settledAt: 1700111000000 };
      if (m === '0xthrow') throw new Error('upstream 502');
      return null;
    };

    const report = await resolveOpenPaperTrades(store, {
      fetcher,
      backfillClosed: false,
    });

    expect(report.checked).toBe(3);
    expect(report.resolved).toBe(1);
    expect(report.stillOpen).toBe(2);
    expect(store.get('t-ok')?.status).toBe('closed');
    expect(store.get('t-ok')?.resolution_source).toBe('clob-api');
    expect(store.get('t-throw')?.status).toBe('open');
    expect(store.get('t-open')?.status).toBe('open');

    const byId = new Map(report.details.map((d) => [d.id, d]));
    expect(byId.get('t-ok')).toEqual({ id: 't-ok', marketId: '0xok', outcome: 'YES', pnl: 50 });
    expect(byId.get('t-throw')).toEqual({ id: 't-throw', marketId: '0xthrow', outcome: null, pnl: null });
    expect(byId.get('t-open')).toEqual({ id: 't-open', marketId: '0xopen', outcome: null, pnl: null });
  });

  it('RT8b: skips corrupted ledger rows (bad price, bad size, bad side) without blocking valid rows', async () => {
    store.record(makeTrade({ id: 'valid-1', marketId: '0xm', side: 'YES', entryPrice: 0.25, sizeUsd: 25 }));
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      `INSERT INTO paper_trades_v3
       (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at, venue, mode)
       VALUES
       ('bad-price-0', '0xm', 'YES', 100, 0, 's', 'qwen', 0.8, 'open', 1000, 'polymarket', 'active'),
       ('bad-price-1', '0xm', 'YES', 100, 1, 's', 'qwen', 0.8, 'open', 1001, 'polymarket', 'active'),
       ('bad-size', '0xm', 'YES', -5, 0.5, 's', 'qwen', 0.8, 'open', 1002, 'polymarket', 'active'),
       ('bad-side', '0xm', 'BUY', 100, 0.5, 's', 'qwen', 0.8, 'open', 1003, 'polymarket', 'active')`,
    );
    raw.close();

    const report = await resolveOpenPaperTrades(store, {
      fetcher: async () => ({ outcome: 'YES', settledAt: 1700333000000 }),
      backfillClosed: false,
    });

    expect(report.checked).toBe(5);
    expect(report.resolved).toBe(1);
    expect(report.stillOpen).toBe(4);
    expect(store.get('valid-1')?.status).toBe('closed');
    for (const badId of ['bad-price-0', 'bad-price-1', 'bad-size', 'bad-side']) {
      expect(store.get(badId)?.status).toBe('open');
      const detail = report.details.find((d) => d.id === badId);
      expect(detail).toEqual({ id: badId, marketId: '0xm', outcome: null, pnl: null });
    }
  });

  it('RT8c: falls back to opts.now when res.settledAt is 0 or NaN', async () => {
    store.record(makeTrade({ id: 'zero-ts', marketId: '0xzero', side: 'YES', entryPrice: 0.5, sizeUsd: 20 }));
    store.record(makeTrade({ id: 'nan-ts', marketId: '0xnan', side: 'NO', entryPrice: 0.5, sizeUsd: 20 }));

    const fallbackNow = 1700999888777;
    const fetcher: MarketResolutionFetcher = async (m): Promise<MarketResolution | null> => {
      if (m === '0xzero') return { outcome: 'YES', settledAt: 0 };
      if (m === '0xnan') return { outcome: 'NO', settledAt: Number.NaN };
      return null;
    };

    const report = await resolveOpenPaperTrades(store, {
      fetcher,
      now: fallbackNow,
      backfillClosed: false,
    });
    expect(report.resolved).toBe(2);
    expect(store.get('zero-ts')?.closed_at).toBe(fallbackNow);
    expect(store.get('nan-ts')?.closed_at).toBe(fallbackNow);
  });
});

// ─── RT9: resolveOpenPaperTrades — backfillClosed toggle & maxMarkets ────────

describe('RT9: resolveOpenPaperTrades backfillClosed toggle & backfillMaxMarkets forwarding', () => {
  it('RT9a: backfillClosed: false disables backfill when open=0 and when open>0', async () => {
    store.record(makeTrade({ id: 'closed-only', marketId: '0xbf-1' }));
    store.closeEarly('closed-only', { exitPrice: 0.5, pnl: 0, reason: 'stop-loss', closedAt: 1000 });

    let calls = 0;
    const repEmpty = await resolveOpenPaperTrades(store, {
      fetcher: async () => { calls += 1; return { outcome: 'YES', settledAt: 2000 }; },
      backfillClosed: false,
    });
    expect(calls).toBe(0);
    expect(repEmpty.backfilledClosed).toBeUndefined();
    expect(store.get('closed-only')?.resolved_outcome).toBeNull();

    // Now add an open trade and run again with backfillClosed: false
    store.record(makeTrade({ id: 'open-1', marketId: '0xopen-only' }));
    const queried: string[] = [];
    const repWithOpen = await resolveOpenPaperTrades(store, {
      fetcher: async (m) => { queried.push(m); return { outcome: 'YES', settledAt: 2000 }; },
      backfillClosed: false,
    });
    expect(queried).toEqual(['0xopen-only']);
    expect(repWithOpen.resolved).toBe(1);
    expect(repWithOpen.backfilledClosed).toBeUndefined();
    expect(store.get('closed-only')?.resolved_outcome).toBeNull();
  });

  it('RT9b: forwards backfillMaxMarkets when backfillClosed is enabled (default)', async () => {
    for (let i = 1; i <= 3; i++) {
      store.record(makeTrade({ id: `bf-${i}`, marketId: `0xbf-${i}`, createdAt: 1000 + i }));
      store.closeEarly(`bf-${i}`, { exitPrice: 0.5, pnl: 0, reason: 'take-profit', closedAt: 2000 + i });
    }
    store.record(makeTrade({ id: 'op-1', marketId: '0xop-1' }));

    const bfQueried: string[] = [];
    const rep = await resolveOpenPaperTrades(store, {
      fetcher: async (m) => {
        if (m.startsWith('0xbf-')) bfQueried.push(m);
        return { outcome: 'NO', settledAt: 3000 };
      },
      backfillMaxMarkets: 1,
    });

    expect(rep.resolved).toBe(1);
    expect(rep.backfilledClosed).toBe(1);
    expect(bfQueried).toHaveLength(1);
  });
});

// ─── RT10: isResolvedRow ─────────────────────────────────────────────────────

describe('RT10: isResolvedRow predicate', () => {
  it('RT10a: returns true strictly for status === "closed" and false for open or non-canonical statuses', () => {
    store.record(makeTrade({ id: 'row-open', marketId: '0xm' }));
    const openRow = store.get('row-open')!;
    expect(isResolvedRow(openRow)).toBe(false);

    store.markResolved('row-open', {
      exitPrice: 1,
      pnl: 150,
      outcome: 'YES',
      resolutionSource: 'clob-api',
      resolvedAt: 1700000000000,
    });
    const closedRow = store.get('row-open')!;
    expect(isResolvedRow(closedRow)).toBe(true);

    const syntheticNonClosed: PaperTradeRow[] = [
      { ...closedRow, status: 'CLOSED' as unknown as 'closed' },
      { ...closedRow, status: '' as unknown as 'closed' },
      { ...closedRow, status: 'pending' as unknown as 'closed' },
    ];
    for (const row of syntheticNonClosed) {
      expect(isResolvedRow(row)).toBe(false);
    }
  });
});

// ─── RT11: Export contract ───────────────────────────────────────────────────

describe('RT11: module export contract', () => {
  it('RT11a: exports exact 5 named functions with no default export', () => {
    const keys = Object.keys(resolutionTrackerModule).sort();
    expect(keys).toEqual([
      'backfillClosedTradeResolutions',
      'clobResolutionFetcher',
      'computeResolution',
      'isResolvedRow',
      'resolveOpenPaperTrades',
    ]);
    expect('default' in resolutionTrackerModule).toBe(false);
    expect(typeof resolutionTrackerModule.computeResolution).toBe('function');
    expect(typeof resolutionTrackerModule.clobResolutionFetcher).toBe('function');
    expect(typeof resolutionTrackerModule.backfillClosedTradeResolutions).toBe('function');
    expect(typeof resolutionTrackerModule.resolveOpenPaperTrades).toBe('function');
    expect(typeof resolutionTrackerModule.isResolvedRow).toBe('function');
  });
});
