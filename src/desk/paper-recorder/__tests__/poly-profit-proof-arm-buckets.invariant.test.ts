/**
 * poly-profit-proof-arm-buckets.invariant.test.ts — Invariant & Property Tests
 * for the single-pass profit-proof aggregation
 * (poly-profit-proof-arm-buckets.ts → aggregateProofTrades).
 *
 * EVERGREEN-INVARIANT-POLY-PROFIT-PROOF-ARM-BUCKET: Hunt implicit invariants &
 * counterexamples around the low-entry (<0.30) early-stop-loss diagnostic and
 * the arm-bucket statistics.
 *
 * Locks down (code loci in poly-profit-proof-arm-buckets.ts):
 *  I1  BUG-5 regression — closeEarly rows ARE counted: `closeEarly()` stamps
 *      resolution_source='clob-early-exit' on EVERY early exit (stop-loss,
 *      thesis-broken, auto-tp-95c, capital-rotation, manual-early-exit). The
 *      old truthy check treated that stamp as proof of on-chain resolution, so
 *      genuine low-entry early stop-outs exiting through the dominant live
 *      closeEarly path were silently excluded. They must now be counted.
 *  I2  On-chain resolution exclusion: exit_reason='clob-resolved' (the
 *      markResolved marker) OR any non-empty resolution_source other than
 *      'clob-early-exit' (e.g. the resolution-tracker default 'clob-api')
 *      proves on-chain resolution and excludes the row from the diagnostic.
 *  I3  Entry-price threshold is exclusive at 0.3: entry_price=0.3 is NOT
 *      counted; 0.2999... and 0.25 are.
 *  I4  PnL sign gate: only pnl < 0 counts; pnl = 0 and pnl > 0 never count;
 *      non-finite/null pnl closed rows are unpriced-closed and skipped
 *      entirely (never counted, never NaN-poison the sum).
 *  I5  Population scoping: legacy trades (source='legacy' or LEGACY_STRATEGIES
 *      member) never count; mode='shadow' and any other non-active mode never
 *      count; open rows never count.
 *  I6  resolution_source normalization tolerance: case ('CLOB-EARLY-EXIT') and
 *      surrounding whitespace (' clob-early-exit ') normalize to the early-exit
 *      tag and stay counted (I1); non-string values (null/undefined/number)
 *      and whitespace-only strings count as UNTAGGED and stay counted.
 *  I7  Determinism & purity: aggregateProofTrades is a pure function — same
 *      input rows produce deep-equal output, the input array and its rows are
 *      never mutated, and no I/O occurs. Aggregation identities hold:
 *      wins+losses+breakevens = allActiveClosed, per-arm totals sum to the
 *      active trade count, and lowEntryEarlyStopLossCount ≤ modernLosses.
 */

import { describe, it, expect } from 'vitest';
import { aggregateProofTrades } from '../poly-profit-proof-arm-buckets';
import type { PaperTradeRow } from '../sqlite-paper-store';

/** Fixed epoch so created_at ordering is deterministic across runs. */
const T0 = 1_796_900_000_000;

/** Deterministic row factory — no Math.random, so assertions are reproducible. */
function makeTrade(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return {
    id: 't-0',
    market_id: '0xabc',
    side: 'YES',
    size_usd: 25,
    entry_price: 0.4,
    exit_price: null,
    pnl: null,
    strategy: 'barrier-vol-quant',
    source: 'qwen',
    confidence: 0.72,
    status: 'open',
    created_at: T0,
    closed_at: null,
    resolution_source: null,
    resolved_outcome: null,
    est_prob: 0.55,
    thesis: 'Test trade',
    theme: 'btc',
    taker_fee: null,
    slippage_bps: null,
    venue: 'polymarket',
    mode: 'active',
    mtm_price: null,
    mtm_pnl: null,
    clv_bps: null,
    mtm_updated_at: null,
    exit_reason: null,
    ...overrides,
  };
}

/** Closed trade with the fields the aggregator actually reads. */
function makeClosed(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return makeTrade({ status: 'closed', exit_reason: 'clob-resolved', ...overrides });
}

/** A genuine low-entry early stop-out via closeEarly (BUG-5 population). */
function makeEarlyStopOut(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return makeClosed({
    entry_price: 0.25,
    pnl: -8,
    exit_reason: 'stop-loss',
    resolution_source: 'clob-early-exit',
    ...overrides,
  });
}

describe('I1 — BUG-5 regression: closeEarly rows are counted', () => {
  it('counts a low-entry stop-loss stamped resolution_source=clob-early-exit', () => {
    const agg = aggregateProofTrades([makeEarlyStopOut()]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(-8);
  });

  it('counts every closeEarly reason variant for the low-entry loss population', () => {
    const reasons = [
      'stop-loss',
      'thesis-broken',
      'auto-tp-95c',
      'capital-rotation',
      'manual-early-exit',
      'take-profit',
    ];
    const trades = reasons.map((reason, i) =>
      makeEarlyStopOut({ id: `early-${i}`, pnl: -2 - i, exit_reason: reason }),
    );
    const agg = aggregateProofTrades(trades);
    expect(agg.lowEntryEarlyStopLossCount).toBe(reasons.length);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(reasons.reduce((a, _r, i) => a + (-2 - i), 0));
  });

  it('counts a closeEarly row with no exit_reason at all (untagged reason)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ exit_reason: null, resolution_source: 'clob-early-exit' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
  });
});

describe('I2 — on-chain resolution exclusion', () => {
  it('excludes rows marked exit_reason=clob-resolved (markResolved marker)', () => {
    const agg = aggregateProofTrades([
      makeClosed({ id: 'resolved', entry_price: 0.25, pnl: -8, exit_reason: 'clob-resolved' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(0);
  });

  it('excludes rows stamped with the resolution-tracker default clob-api', () => {
    const agg = aggregateProofTrades([
      makeClosed({
        id: 'res-src',
        entry_price: 0.2,
        pnl: -8,
        exit_reason: 'stop-loss',
        resolution_source: 'clob-api',
      }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
  });

  it('excludes rows with any other non-early resolution_source tag', () => {
    const agg = aggregateProofTrades([
      makeClosed({
        id: 'other-tag',
        entry_price: 0.15,
        pnl: -5,
        exit_reason: 'stop-loss',
        resolution_source: 'manual-settlement',
      }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
  });

  it('clob-resolved wins even when resolution_source is also stamped', () => {
    const agg = aggregateProofTrades([
      makeClosed({
        id: 'both',
        entry_price: 0.25,
        pnl: -8,
        exit_reason: 'clob-resolved',
        resolution_source: 'clob-early-exit',
      }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
  });
});

describe('I3 — entry-price threshold is exclusive at 0.3', () => {
  it('does not count entry_price exactly 0.3', () => {
    const agg = aggregateProofTrades([makeEarlyStopOut({ entry_price: 0.3 })]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
  });

  it('counts entry_price just below 0.3', () => {
    const agg = aggregateProofTrades([makeEarlyStopOut({ entry_price: 0.29999 })]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
  });

  it('counts deep low entries (0.01) and never high entries (0.35)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'deep', entry_price: 0.01 }),
      makeEarlyStopOut({ id: 'high', entry_price: 0.35 }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
  });
});

describe('I4 — PnL sign gate and unpriced rows', () => {
  it('never counts pnl = 0 (breakeven) or pnl > 0 (winner)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'be', pnl: 0 }),
      makeEarlyStopOut({ id: 'win', pnl: 6 }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(0);
  });

  it('skips closed rows with null/NaN pnl as unpriced (no NaN poisoning)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'null-pnl', pnl: null }),
      makeEarlyStopOut({ id: 'nan-pnl', pnl: Number.NaN }),
      makeEarlyStopOut({ id: 'inf-pnl', pnl: Number.POSITIVE_INFINITY }),
    ]);
    expect(agg.allActiveUnpricedClosed).toBe(3);
    expect(agg.modernUnpricedClosedCount).toBe(3);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(0);
    expect(Number.isFinite(agg.lowEntryEarlyStopLossPnl)).toBe(true);
  });

  it('sums pnl exactly across counted rows (no drift)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'a', pnl: -0.1 }),
      makeEarlyStopOut({ id: 'b', pnl: -0.2 }),
      makeEarlyStopOut({ id: 'c', pnl: -7.7 }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(3);
    expect(agg.lowEntryEarlyStopLossPnl).toBeCloseTo(-8, 10);
  });
});

describe('I5 — population scoping (legacy / shadow / other mode / open)', () => {
  it('never counts legacy trades (source=legacy)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'legacy', source: 'legacy' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.legacyClosedCount).toBe(1);
  });

  it('never counts shadow-mode or other-mode rows', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'shadow', mode: 'shadow' }),
      makeEarlyStopOut({ id: 'backtest', mode: 'backtest' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.shadowCount).toBe(1);
    expect(agg.otherModeCount).toBe(1);
    expect(agg.activeTrades).toHaveLength(0);
  });

  it('treats a missing mode as active (counts it)', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'nomode', mode: undefined as unknown as 'active' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
  });

  it('never counts open rows even when they carry low-entry MTM losses', () => {
    const agg = aggregateProofTrades([
      makeTrade({ id: 'open', entry_price: 0.2, mtm_pnl: -9, clv_bps: -1300 }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.allActiveOpen).toBe(1);
    expect(agg.allActiveOpenMtm).toBe(-9);
  });
});

describe('I6 — resolution_source normalization tolerance', () => {
  it('normalizes case and whitespace: CLOB-EARLY-EXIT stays counted', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'upper', resolution_source: 'CLOB-EARLY-EXIT' }),
      makeEarlyStopOut({ id: 'padded', resolution_source: '  clob-early-exit  ' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(2);
  });

  it('treats non-string resolution_source (null/undefined/number) as untagged → counted', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'null-src', resolution_source: null }),
      makeEarlyStopOut({ id: 'undef-src', resolution_source: undefined as unknown as null }),
      makeEarlyStopOut({ id: 'num-src', resolution_source: 42 as unknown as null }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(3);
  });

  it('treats whitespace-only resolution_source as untagged → counted', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'blank-src', resolution_source: '   ' }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
  });

  it('normalizes a padded clob-api tag and still excludes it', () => {
    const agg = aggregateProofTrades([
      makeClosed({
        id: 'padded-api',
        entry_price: 0.2,
        pnl: -8,
        exit_reason: 'stop-loss',
        resolution_source: ' CLOB-API ',
      }),
    ]);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
  });
});

describe('I7 — determinism, purity, and aggregation identities', () => {
  const mixedRows = (): PaperTradeRow[] => [
    makeEarlyStopOut({ id: 'a', pnl: -8 }),
    makeClosed({ id: 'b', entry_price: 0.25, pnl: -8, exit_reason: 'clob-resolved' }),
    makeClosed({
      id: 'c',
      entry_price: 0.2,
      pnl: -8,
      exit_reason: 'stop-loss',
      resolution_source: 'clob-api',
    }),
    makeEarlyStopOut({ id: 'd', pnl: 6, exit_reason: 'take-profit' }),
    makeEarlyStopOut({ id: 'legacy', source: 'legacy', pnl: -9 }),
    makeEarlyStopOut({ id: 'shadow', mode: 'shadow', pnl: -4 }),
    makeTrade({ id: 'open', entry_price: 0.2, mtm_pnl: -3, clv_bps: 50 }),
  ];

  it('is deterministic: same input rows => deep-equal output', () => {
    const first = aggregateProofTrades(mixedRows());
    const second = aggregateProofTrades(mixedRows());
    expect(second).toEqual(first);
  });

  it('is pure: does not mutate the input array or its rows', () => {
    const rows = mixedRows();
    const snapshot = JSON.parse(JSON.stringify(rows));
    aggregateProofTrades(rows);
    expect(rows).toHaveLength(snapshot.length);
    expect(JSON.parse(JSON.stringify(rows))).toEqual(snapshot);
  });

  it('aggregation identities hold on a mixed population', () => {
    const agg = aggregateProofTrades(mixedRows());
    // wins + losses + breakevens = all closed priced rows
    expect(agg.allActiveWins + agg.allActiveLosses + agg.allActiveBreakevens).toBe(
      agg.allActiveClosed,
    );
    // modern + legacy closed = all active closed
    expect(agg.modernClosedPnls.length + agg.legacyClosedCount).toBe(agg.allActiveClosed);
    // per-arm totals sum to the active trade count
    const armTotal = agg.byStrategy.reduce((a, s) => a + s.total, 0);
    expect(armTotal).toBe(agg.activeTrades.length);
    // the diagnostic can never exceed the modern loss population
    expect(agg.lowEntryEarlyStopLossCount).toBeLessThanOrEqual(agg.modernLosses);
    // only row 'a' survives the diagnostic in this mixed population
    expect(agg.lowEntryEarlyStopLossCount).toBe(1);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(-8);
  });

  it('empty input yields a zeroed, well-formed aggregation', () => {
    const agg = aggregateProofTrades([]);
    expect(agg.activeTrades).toHaveLength(0);
    expect(agg.byStrategy).toHaveLength(0);
    expect(agg.lowEntryEarlyStopLossCount).toBe(0);
    expect(agg.lowEntryEarlyStopLossPnl).toBe(0);
    expect(agg.allActiveClosedPnl).toBe(0);
  });

  it('arm buckets normalize strategy keys and count exit reasons', () => {
    const agg = aggregateProofTrades([
      makeEarlyStopOut({ id: 'x1', strategy: 'Barrier-Vol-Quant', pnl: -3 }),
      makeEarlyStopOut({ id: 'x2', strategy: ' barrier-vol-quant ', pnl: -4 }),
      makeEarlyStopOut({ id: 'x3', strategy: '  ', pnl: -5 }),
    ]);
    expect(agg.byStrategy.length).toBe(2);
    const named = agg.byStrategy.find((s) => s.strategy === 'barrier-vol-quant');
    const unknown = agg.byStrategy.find((s) => s.strategy === 'unknown');
    expect(named?.total).toBe(2);
    expect(unknown?.total).toBe(1);
    expect(named?.exitReasons['stop-loss']).toBe(2);
  });
});