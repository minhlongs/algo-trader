/**
 * poly-profit-proof.invariant.test.ts — Invariant & Property Tests
 * for the profit-proof auditor ORCHESTRATOR
 * (poly-profit-proof.ts → evaluatePolyProfitProof).
 *
 * EVERGREEN-INVARIANT-POLY-PROFIT-PROOF: Hunt implicit invariants &
 * counterexamples in the verdict + reasons + report-assembly layer. The I/O
 * (poly-profit-proof-io), aggregation (poly-profit-proof-arm-buckets) and
 * formatter (poly-profit-proof-format) layers each have their own invariant
 * suite; this file locks the ORCHESTRATOR contract that composes them.
 *
 * Locks down (code loci in poly-profit-proof.ts):
 *  I1  Verdict totality & the PROVEN_PROFITABLE conjunction: verdict is ALWAYS
 *      one of the four enum members (never undefined), and PROVEN_PROFITABLE
 *      holds iff the gates pass simultaneously — closed≥150, L2days≥30,
 *      closedPnl>0, combinedPnl>0, and a non-null 95% LB that is >0. NOTE
 *      (review M5/M8): the `closedPnl>0` conjunct is provably REDUNDANT — a
 *      positive rounded LB implies a positive mean implies a positive sum — so
 *      there are effectively FOUR independent gates; no input breaks closedPnl
 *      while keeping the others. Breaking any effective gate demotes the verdict.
 *  I2  Verdict CASE ANALYSIS / fall-through to default: the four branches are
 *      MUTUALLY EXCLUSIVE (review M4), so the `else if` chain is equivalent to
 *      independent `if`s — ordering is NOT load-bearing and no fixture can
 *      demonstrate "precedence". What IS locked: NET_NEGATIVE_STOP_AND_RECALIBRATE
 *      (closed≥30 & closedPnl≤0, OR closed≥150 & combinedPnl≤0), EARLY_POSITIVE_UNPROVEN
 *      (closed<150 & closedPnl>0 & combinedPnl>0), and the INSUFFICIENT_SAMPLE
 *      default partition the input space. A positive closed book dragged negative
 *      by open MTM (combined≤0, closed≥150) is NET_NEGATIVE, not EARLY_POSITIVE.
 *  I3  Statistical-field coupling: meanModernClosedPnlUsd is non-null for ANY
 *      closedCount ≥ 1 (it is the plain arithmetic mean), while
 *      modernClosedLower95Usd is gated at the N=30 statistical floor — null
 *      when closedCount < 30, non-null when ≥ 30. The LB is mean − 1.96·SE
 *      with SE=√(variance/n) and variance using the (n−1) Bessel denominator;
 *      for uniform trades (zero variance) LB === mean exactly.
 *  I4  Aggregation identities carried into the report:
 *      combined === closed + openMTM (all-active AND modern);
 *      wins + losses + breakevens === closed (all-active AND modern);
 *      modernClosed + legacyClosed + modernUnpriced ===
 *      allActiveClosed + allActiveUnpriced (every priced/unpriced active row
 *      lands in exactly one of the modern/legacy/unpriced buckets).
 *  I5  USD rendering contract: every `*Usd` field is finite, rounded to ≤2
 *      decimals, and never `-0` (round2 normalizes negative zero upstream).
 *  I6  Reasons consistency: a non-PROVEN_PROFITABLE verdict ALWAYS carries ≥1
 *      reason; PROVEN_PROFITABLE carries no blocking reason (only optional
 *      informational diagnostics); the closed-sample reason fires exactly when
 *      closed<150 and the L2 reason exactly when L2days<30.
 *  I7  The 95% LB gate reads the CENT-ROUNDED bound: `modernClosedLower95Usd`
 *      is `round2(mean − 1.96·SE)` (poly-profit-proof.ts:60) BEFORE the
 *      PROVEN_PROFITABLE gate (`> 0`, line 114) and the CI reason gate
 *      (`<= 0`, line 90) read it. A sub-cent positive bound (e.g. raw 0.001)
 *      rounds to `0`, fails `> 0`, and the book is NOT proven — an edge that
 *      is indistinguishable from zero at cent precision is treated as such.
 *      (Contrast: the closedPnl/combinedPnl gates read the RAW accumulator, so
 *      only the LB is rounded pre-comparison.)
 *  I8  Purity & coverage injection: evaluatePolyProfitProof never mutates the
 *      input trades array or its rows, performs no filesystem I/O when
 *      `l2Coverage` is supplied, and echoes the supplied coverage verbatim into
 *      l2FileCount/l2DistinctDays (the scan is fully overridable for tests).
 */

import { describe, it, expect } from 'vitest';
import {
  PROOF_MIN_DECIDED_TRADES,
  PROOF_MIN_L2_DAYS,
  PROOF_MIN_STATISTICAL_N,
  evaluatePolyProfitProof,
} from '../poly-profit-proof';
import type { PaperTradeRow } from '../sqlite-paper-store';

/** Fixed epoch so created_at ordering is deterministic across runs. */
const T0 = 1_796_900_000_000;

/** Deterministic row factory — no Math.random, no Date.now dependence. */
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

/** Closed modern trade with the fields the orchestrator actually reads. */
function makeClosed(overrides: Partial<PaperTradeRow> = {}): PaperTradeRow {
  return makeTrade({ status: 'closed', exit_reason: 'clob-resolved', ...overrides });
}

/** L2 coverage that clears the 30-day floor so verdicts isolate one axis. */
const FULL_L2 = { l2FileCount: PROOF_MIN_L2_DAYS, l2DistinctDays: PROOF_MIN_L2_DAYS };
/** L2 coverage that fails the 30-day floor. */
const THIN_L2 = { l2FileCount: 1, l2DistinctDays: 1 };

/** n uniform closed modern trades at the given per-trade PnL. */
function uniformClosed(n: number, pnl: number): PaperTradeRow[] {
  return Array.from({ length: n }, (_, i) =>
    makeClosed({ id: `c-${String(i).padStart(4, '0')}`, pnl, entry_price: 0.4 }),
  );
}

/** Evaluate with explicit coverage (no filesystem) and fixed paths. */
function evaluate(trades: readonly PaperTradeRow[], l2Coverage = FULL_L2) {
  return evaluatePolyProfitProof({ trades, dbPath: '/tmp/ledger.db', l2Dir: '/tmp/l2', l2Coverage });
}

/** Assert one USD value is finite, ≤2dp, and not -0. */
function assertUsd(key: string, value: unknown): void {
  if (value === null) return;
  const n = value as number;
  expect(Number.isFinite(n), `${key} must be finite, got ${n}`).toBe(true);
  expect(Object.is(n, -0), `${key} must not be -0`).toBe(false);
  expect(Math.round(n * 100) / 100, `${key}=${n} must be ≤2dp`).toBe(n);
}

/**
 * Every `*Usd` field on the report — top level AND nested in each `byStrategy`
 * arm row (closedPnlUsd / openMtmPnlUsd / combinedPnlUsd) — is finite, ≤2dp,
 * and not -0. (M2: the arm rows carry unrounded USD from the aggregator, so
 * walking them locks round2 on the per-arm summaries too.)
 */
function expectUsdContract(report: ReturnType<typeof evaluate>): void {
  const usdFields = Object.entries(report).filter(([k]) => k.endsWith('Usd'));
  expect(usdFields.length).toBeGreaterThan(0);
  for (const [key, value] of usdFields) assertUsd(key, value);
  // Walk the nested per-arm USD fields too (empty ledger → empty byStrategy).
  for (const arm of report.byStrategy) {
    assertUsd(`${arm.strategy}.closedPnlUsd`, arm.closedPnlUsd);
    assertUsd(`${arm.strategy}.openMtmPnlUsd`, arm.openMtmPnlUsd);
    assertUsd(`${arm.strategy}.combinedPnlUsd`, arm.combinedPnlUsd);
  }
}

const VALID_VERDICTS = new Set([
  'PROVEN_PROFITABLE',
  'EARLY_POSITIVE_UNPROVEN',
  'INSUFFICIENT_SAMPLE_NOT_YET_PROVEN',
  'NET_NEGATIVE_STOP_AND_RECALIBRATE',
]);

describe('evaluatePolyProfitProof — I1 verdict totality & PROVEN_PROFITABLE conjunction', () => {
  it('PROVEN_PROFITABLE when all gates pass (150 closed, +PnL, 30 L2 days, LB>0)', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 4));
    expect(report.verdict).toBe('PROVEN_PROFITABLE');
    expect(report.modernClosedCount).toBe(PROOF_MIN_DECIDED_TRADES);
    expect(report.modernClosedPnlUsd).toBeGreaterThan(0);
    expect(report.modernClosedLower95Usd).not.toBeNull();
    expect(report.modernClosedLower95Usd as number).toBeGreaterThan(0);
  });

  it('empty ledger → INSUFFICIENT_SAMPLE, never throws, verdict in enum', () => {
    const report = evaluate([]);
    expect(VALID_VERDICTS.has(report.verdict)).toBe(true);
    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE_NOT_YET_PROVEN');
    expect(report.modernClosedCount).toBe(0);
  });

  it('breaking the closed-count gate (149 < 150) demotes PROVEN_PROFITABLE', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES - 1, 4));
    expect(report.verdict).not.toBe('PROVEN_PROFITABLE');
    expect(report.verdict).toBe('EARLY_POSITIVE_UNPROVEN');
  });

  it('breaking the L2-day gate (thin coverage) demotes an otherwise-proven book', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 4), THIN_L2);
    expect(report.verdict).not.toBe('PROVEN_PROFITABLE');
    expect(report.l2DistinctDays).toBe(THIN_L2.l2DistinctDays);
  });

  it('a negative book demotes PROVEN_PROFITABLE (closedPnl AND LB gates fail together)', () => {
    // M5: closedPnl>0 is redundant with LB>0, so a negative book breaks both at
    // once (LB = mean = -4 < 0); no input isolates the closedPnl conjunct alone.
    const report = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, -4));
    expect(report.verdict).not.toBe('PROVEN_PROFITABLE');
    expect(report.modernClosedPnlUsd).toBeLessThan(0);
    expect(report.modernClosedLower95Usd as number).toBeLessThan(0);
  });
});

describe('evaluatePolyProfitProof — I2 verdict case analysis / fall-through to default', () => {
  it('NET_NEGATIVE when closed≥30 and closedPnl≤0', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_STATISTICAL_N, -4));
    expect(report.verdict).toBe('NET_NEGATIVE_STOP_AND_RECALIBRATE');
  });

  it('NET_NEGATIVE when closed≥150 and combinedPnl≤0 even though closedPnl>0 (open MTM drag)', () => {
    const closed = uniformClosed(PROOF_MIN_DECIDED_TRADES, 4); // +$600 closed
    const openDrag = makeTrade({ status: 'open', mtm_pnl: -700, id: 'open-drag' }); // -$700 MTM
    const report = evaluate([...closed, openDrag]);
    expect(report.modernClosedPnlUsd).toBeGreaterThan(0);
    expect(report.modernCombinedPnlUsd).toBeLessThanOrEqual(0);
    expect(report.verdict).toBe('NET_NEGATIVE_STOP_AND_RECALIBRATE');
  });

  it('EARLY_POSITIVE_UNPROVEN when closed<150 but closedPnl>0 and combinedPnl>0', () => {
    const report = evaluate(uniformClosed(10, 4));
    expect(report.verdict).toBe('EARLY_POSITIVE_UNPROVEN');
  });

  it('INSUFFICIENT_SAMPLE default when closed<150 and closedPnl≤0', () => {
    const report = evaluate(uniformClosed(10, -4));
    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE_NOT_YET_PROVEN');
  });
});

describe('evaluatePolyProfitProof — I3 statistical-field coupling & LB formula', () => {
  it('mean is non-null for any closedCount≥1, but LB95 stays null below the N=30 floor', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_STATISTICAL_N - 1, 4));
    // mean is the plain arithmetic mean — computed for ANY non-empty closed set.
    expect(report.meanModernClosedPnlUsd).toBe(4);
    // the 95% CI lower bound is gated at the statistical floor.
    expect(report.modernClosedLower95Usd).toBeNull();
  });

  it('mean & LB95 are BOTH null when there are zero closed trades', () => {
    const report = evaluate([]);
    expect(report.meanModernClosedPnlUsd).toBeNull();
    expect(report.modernClosedLower95Usd).toBeNull();
  });

  it('mean & LB95 are BOTH non-null at the N=30 floor; uniform trades → LB === mean', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_STATISTICAL_N, 4));
    expect(report.meanModernClosedPnlUsd).not.toBeNull();
    expect(report.modernClosedLower95Usd).not.toBeNull();
    expect(report.meanModernClosedPnlUsd as number).toBe(4);
    // zero variance → SE=0 → LB = mean - 1.96*0 = mean
    expect(report.modernClosedLower95Usd as number).toBe(report.meanModernClosedPnlUsd as number);
  });

  it('LB95 = mean - 1.96*sqrt(variance/n) with the (n-1) Bessel denominator', () => {
    // Mixed book: 15 trades at +10, 15 at -2 → mean = 4, known variance.
    const trades = [
      ...uniformClosed(PROOF_MIN_STATISTICAL_N / 2, 10),
      ...uniformClosed(PROOF_MIN_STATISTICAL_N / 2, -2),
    ];
    const report = evaluate(trades);
    const pnls = [...Array(PROOF_MIN_STATISTICAL_N / 2).fill(10), ...Array(PROOF_MIN_STATISTICAL_N / 2).fill(-2)];
    const mean = pnls.reduce((a, b) => a + b, 0) / pnls.length;
    const variance = pnls.reduce((a, x) => a + (x - mean) ** 2, 0) / (pnls.length - 1);
    const expectedLb = mean - 1.96 * Math.sqrt(variance / pnls.length);
    expect(report.meanModernClosedPnlUsd as number).toBeCloseTo(mean, 2);
    expect(report.modernClosedLower95Usd as number).toBeCloseTo(expectedLb, 2);
  });
});

describe('evaluatePolyProfitProof — I4 aggregation identities', () => {
  const report = evaluate([
    ...uniformClosed(PROOF_MIN_DECIDED_TRADES, 4),
    makeTrade({ status: 'open', mtm_pnl: 5, id: 'open-1' }),
    makeTrade({ status: 'open', mtm_pnl: -2, id: 'open-2' }),
    makeTrade({ status: 'closed', pnl: null, exit_reason: 'clob-resolved', id: 'unpriced-1' }),
    makeTrade({ status: 'closed', pnl: 3, source: 'legacy', id: 'legacy-1' }),
  ]);

  it('combined === closed + openMTM (all-active and modern)', () => {
    expect(report.allActiveCombinedPnlUsd).toBeCloseTo(
      report.allActiveClosedPnlUsd + report.allActiveOpenMtmPnlUsd,
      2,
    );
    expect(report.modernCombinedPnlUsd).toBeCloseTo(
      report.modernClosedPnlUsd + report.modernOpenMtmPnlUsd,
      2,
    );
  });

  it('wins + losses + breakevens === closed (all-active and modern)', () => {
    expect(report.allActiveWins + report.allActiveLosses + report.allActiveBreakevens).toBe(
      report.allActiveClosed,
    );
    expect(report.modernWins + report.modernLosses + report.modernBreakevens).toBe(
      report.modernClosedCount,
    );
  });

  it('modernClosed + legacyClosed + modernUnpriced === allActiveClosed + allActiveUnpriced', () => {
    expect(report.modernClosedCount + report.legacyClosedCount + report.modernUnpricedClosedCount).toBe(
      report.allActiveClosed + report.allActiveUnpricedClosed,
    );
  });
});

describe('evaluatePolyProfitProof — I5 USD rendering contract', () => {
  it('every *Usd field is finite, ≤2dp, and not -0 across verdicts', () => {
    const reports = [
      evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 4)),
      evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, -4)),
      evaluate([]),
      evaluate(uniformClosed(10, 4)),
      // Sub-cent NEGATIVE book: exercises the -0 normalization path below and
      // gives every byStrategy arm a negative USD field to walk (M2).
      evaluate([makeClosed({ id: 'neg-a', pnl: -0.001, entry_price: 0.4 }), makeClosed({ id: 'neg-b', pnl: -0.001, entry_price: 0.4 })]),
    ];
    for (const report of reports) expectUsdContract(report);
  });

  it('round2 normalizes -0: a sub-cent NEGATIVE book reports 0, never -0', () => {
    // M1: a flat $0 book (sum of +0s = +0) never reaches the -0 guard. Two
    // trades at -0.001 sum to -0.002, whose toFixed(2) is "-0.00" → Number is
    // -0, so round2's `Object.is(rounded, -0) ? 0` guard (types.ts:144) is the
    // ONLY thing preventing a -0 leak into the report. This fixture kills the
    // "delete the -0 guard" mutant.
    const report = evaluate([
      makeClosed({ id: 'neg-a', pnl: -0.001, entry_price: 0.4 }),
      makeClosed({ id: 'neg-b', pnl: -0.001, entry_price: 0.4 }),
    ]);
    expect(report.modernClosedPnlUsd).toBe(0); // round2(-0.002) → guard → 0
    expect(Object.is(report.modernClosedPnlUsd, -0)).toBe(false);
    // The per-arm summary must also be normalized, not -0.
    const arm = report.byStrategy.find((a) => a.strategy === 'barrier-vol-quant');
    expect(arm).toBeDefined();
    expect(Object.is(arm?.closedPnlUsd, -0)).toBe(false);
  });
});

describe('evaluatePolyProfitProof — I6 reasons consistency', () => {
  it('a non-PROVEN_PROFITABLE verdict always carries ≥1 reason', () => {
    const reports = [
      evaluate([]),
      evaluate(uniformClosed(10, -4)),
      evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, -4)),
      evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 4), THIN_L2),
    ];
    for (const report of reports) {
      expect(report.verdict).not.toBe('PROVEN_PROFITABLE');
      expect(report.reasons.length).toBeGreaterThan(0);
    }
  });

  it('PROVEN_PROFITABLE carries no blocking reason (closed-sample & L2 gates absent)', () => {
    const report = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 4));
    expect(report.verdict).toBe('PROVEN_PROFITABLE');
    const blocking = report.reasons.filter(
      (r) => r.includes('<') || r.includes('UNPRICED') || r.includes('CI lower bound'),
    );
    // No closed-sample floor reason, no L2 floor reason, no unpriced, no CI reason.
    expect(blocking).toEqual([]);
  });

  it('closed-sample reason fires exactly when closed<150; L2 reason exactly when L2days<30', () => {
    const few = evaluate(uniformClosed(10, 4));
    expect(few.reasons.some((r) => r.includes(`sample=10 < ${PROOF_MIN_DECIDED_TRADES}`))).toBe(true);
    expect(few.reasons.some((r) => r.includes('L2 coverage'))).toBe(false);

    const thin = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 4), THIN_L2);
    expect(thin.reasons.some((r) => r.includes('L2 coverage'))).toBe(true);
    expect(thin.reasons.some((r) => r.includes(`sample=`))).toBe(false);
  });

  it('Open PolyKit CLV signal reason fires with correct positive/total operands (M6)', () => {
    // Two open modern trades with finite CLV: one positive (+5bps), one
    // negative (-3bps). The reason template (poly-profit-proof.ts:96-100) must
    // report 1/2 (positive/total) — catches a swapped-operand regression that
    // no other suite asserts.
    const trades = [
      makeTrade({ status: 'open', id: 'clv-pos', clv_bps: 5, mtm_pnl: 1 }),
      makeTrade({ status: 'open', id: 'clv-neg', clv_bps: -3, mtm_pnl: -1 }),
    ];
    const report = evaluate(trades);
    expect(report.modernOpenWithClvCount).toBe(2);
    expect(report.modernOpenPositiveClvCount).toBe(1);
    const clvReason = report.reasons.find((r) => r.includes('Open PolyKit CLV signal'));
    expect(clvReason).toBeDefined();
    expect(clvReason).toContain('1/2 open trades hold positive CLV');
  });

  it('Open PolyKit CLV signal reason is absent when no open trade carries CLV', () => {
    const report = evaluate(uniformClosed(10, 4));
    expect(report.modernOpenWithClvCount).toBe(0);
    expect(report.reasons.some((r) => r.includes('Open PolyKit CLV signal'))).toBe(false);
  });
});

describe('evaluatePolyProfitProof — I7 the 95% LB gate reads the cent-rounded bound', () => {
  it('a sub-cent positive LB rounds to $0.00 and FAILS the >0 gate (not proven)', () => {
    // 150 uniform trades at +$0.001: raw closedPnl = 0.15 > 0 and raw
    // LB === mean = 0.001 > 0, BUT round2(0.001) === 0, so the verdict gate
    // (modernClosedLower95Usd > 0) reads 0 and the book is NOT PROVEN — an
    // edge indistinguishable from zero at cent precision is treated as such.
    const trades = uniformClosed(PROOF_MIN_DECIDED_TRADES, 0.001);
    expect(trades.length).toBe(PROOF_MIN_DECIDED_TRADES);
    const report = evaluate(trades);
    expect(report.modernClosedPnlUsd).toBe(0.15); // round2(150*0.001) → 0.15
    expect(report.meanModernClosedPnlUsd).toBe(0); // round2(0.001) → 0
    expect(report.modernClosedLower95Usd).toBe(0); // round2(0.001) → 0
    // M3 (documented wart): the sample IS sufficient (150 closed, 30 L2 days)
    // and PnL is positive — the ONLY blocker is the sub-cent CI gate. The enum
    // has no "statistically insignificant" member, so INSUFFICIENT_SAMPLE is the
    // least-bad fallback. The CI reason below is the truthful signal; a consumer
    // must read `reasons`, not the verdict label alone, to avoid re-collecting
    // trades for an edge that is already sub-cent.
    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE_NOT_YET_PROVEN');
    expect(report.reasons.some((r) => r.includes('CI lower bound'))).toBe(true);
  });

  it('a cent-level positive LB (>= $0.01) passes the gate and is PROVEN', () => {
    // 150 uniform trades at +$0.05: raw LB === mean = 0.05, round2(0.05) = 0.05 > 0.
    const report = evaluate(uniformClosed(PROOF_MIN_DECIDED_TRADES, 0.05));
    expect(report.modernClosedLower95Usd).toBe(0.05);
    expect(report.verdict).toBe('PROVEN_PROFITABLE');
  });
});

describe('evaluatePolyProfitProof — I8 purity & coverage injection', () => {
  it('never mutates the input trades array or its rows', () => {
    const trades = [...uniformClosed(5, 4), makeTrade({ status: 'open', mtm_pnl: 1 })];
    // L2: structuredClone (not JSON round-trip) preserves NaN/Infinity/undefined
    // so a future non-finite-pnl fixture can't silently degrade the mutation check.
    const snapshot = structuredClone(trades);
    evaluate(trades);
    expect(trades).toEqual(snapshot);
  });

  it('echoes supplied l2Coverage verbatim into the report (scan fully overridable)', () => {
    const coverage = { l2FileCount: 7, l2DistinctDays: 3 };
    const report = evaluate(uniformClosed(3, 4), coverage);
    expect(report.l2FileCount).toBe(coverage.l2FileCount);
    expect(report.l2DistinctDays).toBe(coverage.l2DistinctDays);
    expect(report.dbPath).toBe('/tmp/ledger.db');
    expect(report.l2Dir).toBe('/tmp/l2');
  });

  it('is deterministic: repeated evaluation of the same input is deep-equal', () => {
    const trades = uniformClosed(PROOF_MIN_DECIDED_TRADES, 4);
    expect(evaluate(trades)).toEqual(evaluate(trades));
  });
});