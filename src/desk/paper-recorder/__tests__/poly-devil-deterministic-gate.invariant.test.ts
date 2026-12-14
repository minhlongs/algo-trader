/**
 * poly-devil-deterministic-gate.invariant.test.ts — Invariant & Property Tests
 * for the PolyKit Desk 4 Deterministic-First Pre-Gate.
 *
 * EVERGREEN-INVARIANT-POLY-DEVIL-DETERMINISTIC-GAT: hunt implicit invariants &
 * counterexamples (NaN, 0/1 bounds, cross-side leakage, negative size).
 *
 * Locks down (code loci in poly-devil-deterministic-gate.ts):
 *  I1  clampProb non-finite sanitization: NaN/Infinity/-Infinity -> 0.5
 *  I2  clampProb bounds: output always in [0.01, 0.99]
 *  I3  UMA HIGH -> unconditional hard KILL (hardVeto=true)
 *  I4  Thin-book KILL precedence over MAKER_ONLY (Step 3 > Step 2 deferral)
 *  I5  MAKER_ONLY deferral: eligible + thick book -> CAUTION hardVeto=true
 *  I6  OBI + tape dual-condition: CAUTION only when BOTH opposingObi AND opposingTape
 *  I7  Null return = PASS (no veto triggered)
 *  I8  Cross-side winProb: YES=cleanPrior, NO=1-cleanPrior
 *  I9  resolveDevilModelEndpoint: cross-model only when all conditions met
 *  I10 resolveDevilModelEndpoint: non-finite minUsd falls back to 30
 *  I11 Negative/zero sizeUsd sanitized to minimum 1
 *  I12 Entry price boundary: guard skipped when entryPx is null/undefined/0/1
 */
import { describe, it, expect } from 'vitest';
import {
  evaluateDeterministicDevilGate,
  resolveDevilModelEndpoint,
  type DeterministicDevilDecision,
} from '../poly-devil-deterministic-gate';
import type { MarketInspectionReport } from '../poly-desk-inspector';
import type { VwapSideSummary, MarketTapeSummary, UmaResolutionScan } from '../poly-desk-inspector-types';

// --- Helpers ---

function makeVwapSide(overrides: Partial<VwapSideSummary> = {}): VwapSideSummary {
  return {
    bestBid: 0.58,
    bestAsk: 0.60,
    spread: 0.02,
    vwapPrice: 0.59,
    filledUsd: 0,
    filledShares: 0,
    unfilledUsd: 100,
    sufficientDepth: true,
    depthWithin4cUsd: 200,
    bidDepthWithin4cUsd: 150,
    obi4c: 0.1,
    microPrice: 0.57,
    microLeadBps: 10,
    executionRegime: 'TAKER_OK',
    slippageBps: 20,
    takerFeeRate: 0.01,
    effectiveCostWithFee: 0.60,
    minRequiredWinProb: 0.61,
    ...overrides,
  };
}

function makeUmaScan(overrides: Partial<UmaResolutionScan> = {}): UmaResolutionScan {
  return {
    riskLevel: 'LOW',
    flags: [],
    theme: 'other',
    ...overrides,
  } as UmaResolutionScan;
}

function makeTape(overrides: Partial<MarketTapeSummary> = {}): MarketTapeSummary {
  return {
    tradeCount: 50,
    yesAggressiveUsd: 500,
    noAggressiveUsd: 300,
    tapeImbalance: 0.25,
    whalePrints500Count: 1,
    largestPrintUsd: 800,
    dominantSide: 'YES',
    lastTradeAgeSec: 5,
    ...overrides,
  };
}

function makeReport(overrides: Partial<MarketInspectionReport> = {}): MarketInspectionReport {
  return {
    conditionId: '0xabc123',
    question: 'Will BTC close above 100k?',
    description: '',
    endDateIso: null,
    hoursToExpiry: 48,
    velocityDays: 2,
    category: 'crypto',
    theme: 'btc',
    targetSizeUsd: 50,
    yes: makeVwapSide(),
    no: makeVwapSide({
      bestBid: 0.38,
      bestAsk: 0.42,
      vwapPrice: 0.40,
      effectiveCostWithFee: 0.42,
      obi4c: -0.1,
    }),
    uma: makeUmaScan(),
    tape: null,
    ...overrides,
  };
}

// --- I1: clampProb non-finite sanitization ---
describe('I1 — clampProb non-finite sanitization', () => {
  it('NaN priorProbYes sanitizes to 0.5 (adjPYes reflects clean 0.5)', () => {
    // With UMA HIGH, the gate returns adjPYes=cleanPrior. If priorProbYes=NaN,
    // clampProb(NaN) should yield 0.5.
    const report = makeReport({ uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'TEST', detail: 'x' }] }) });
    const result = evaluateDeterministicDevilGate(report, 'YES', NaN, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.adjPYes).toBe(0.5);
  });

  it('Infinity priorProbYes sanitizes to 0.5', () => {
    const report = makeReport({ uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'TEST', detail: 'x' }] }) });
    const result = evaluateDeterministicDevilGate(report, 'YES', Infinity, 50);
    expect(result).not.toBeNull();
    expect(result!.adjPYes).toBe(0.5);
  });

  it('-Infinity priorProbYes sanitizes to 0.5', () => {
    const report = makeReport({ uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'TEST', detail: 'x' }] }) });
    const result = evaluateDeterministicDevilGate(report, 'YES', -Infinity, 50);
    expect(result).not.toBeNull();
    expect(result!.adjPYes).toBe(0.5);
  });
});

// --- I2: clampProb bounds [0.01, 0.99] ---
describe('I2 — clampProb bounds', () => {
  it('clamps priorProbYes > 0.99 to 0.99', () => {
    const report = makeReport({ uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'X', detail: 'y' }] }) });
    const result = evaluateDeterministicDevilGate(report, 'YES', 1.5, 50);
    expect(result!.adjPYes).toBe(0.99);
  });

  it('clamps priorProbYes < 0.01 to 0.01', () => {
    const report = makeReport({ uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'X', detail: 'y' }] }) });
    const result = evaluateDeterministicDevilGate(report, 'YES', -0.5, 50);
    expect(result!.adjPYes).toBe(0.01);
  });

  it('rounds to 4 decimal places', () => {
    const report = makeReport({ uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'X', detail: 'y' }] }) });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.123456789, 50);
    expect(result!.adjPYes).toBe(0.1235); // Math.round(0.123456789 * 10000) / 10000 = 0.1235
  });
});

// --- I3: UMA HIGH -> unconditional hard KILL ---
describe('I3 — UMA HIGH unconditional KILL', () => {
  it('returns KILL with hardVeto=true when UMA riskLevel is HIGH', () => {
    const report = makeReport({
      uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'INTRADAY_CANDLE_TOUCH', detail: 'wick' }] }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.6, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.hardVeto).toBe(true);
    expect(result!.reason).toContain('UMA HIGH risk');
  });

  it('UMA HIGH takes precedence over thin book (fires first)', () => {
    const report = makeReport({
      uma: makeUmaScan({ riskLevel: 'HIGH', flags: [{ code: 'X', detail: 'y' }] }),
      yes: makeVwapSide({ sufficientDepth: false, depthWithin4cUsd: 0 }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.6, 50);
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('UMA HIGH');
  });

  it('UMA HIGH with empty flags uses fallback "high-uma"', () => {
    const report = makeReport({
      uma: makeUmaScan({ riskLevel: 'HIGH', flags: [] }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.6, 50);
    expect(result!.reason).toContain('high-uma');
  });
});

// --- I4: Thin-book KILL precedence over MAKER_ONLY ---
describe('I4 — thin-book KILL precedence over MAKER_ONLY', () => {
  it('thin book KILL fires even when makerOnlyDecision was set in Step 2', () => {
    // To trigger makerOnlyDecision: entryPx < 0.25, positive adjusted edge, action = PASSIVE_MAKER_ONLY
    // But then thin book (sufficientDepth=false) should override with KILL
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.10, // entryPx = 0.10, triggers longshot guard
        sufficientDepth: false,
        depthWithin4cUsd: 5, // thin book
      }),
    });
    // priorProbYes = 0.30, side=YES -> winProb=0.30, rawNetEdge=0.30-0.10=0.20
    // Longshot guard: entryPx=0.10 < 0.15 -> EXTREME_LONGSHOT, haircut=500bps
    // adjustedNetEdge = 0.20 - 0.05 = 0.15 > 0 -> BLOCK_TAKER_LONGSHOT with positive edge
    // -> makerOnlyDecision set (CAUTION, hardVeto=true)
    // But then Step 3: sufficientDepth=false -> KILL (thin book)
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.30, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('thin book');
    expect(result!.hardVeto).toBe(true);
  });
});

// --- I5: MAKER_ONLY deferral ---
describe('I5 — MAKER_ONLY deferral', () => {
  it('returns CAUTION with hardVeto=true when maker-only eligible and book is thick', () => {
    // entryPx=0.10 (< 0.15), priorProb=0.30, winProb=0.30, rawNetEdge=0.20
    // EXTREME_LONGSHOT, haircut=500, adjEdge=0.15>0 -> BLOCK_TAKER_LONGSHOT
    // isMakerOnlyEligible=true -> makerOnlyDecision set
    // Book is thick (sufficientDepth=true, depthWithin4cUsd=200 >= 50)
    // -> returns makerOnlyDecision (CAUTION, hardVeto=true)
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.10,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.30, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('CAUTION');
    expect(result!.hardVeto).toBe(true);
    expect(result!.reason).toContain('MAKER_ONLY');
  });
});

// --- I6: OBI + tape dual-condition ---
describe('I6 — OBI + tape dual-condition CAUTION', () => {
  it('returns CAUTION when both opposing OBI and opposing tape are present', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60, // mid-range, no longshot guard trigger
        obi4c: -0.40, // opposing (<= -0.35)
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
      tape: makeTape({ dominantSide: 'NO', tapeImbalance: 0.5 }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('CAUTION');
    expect(result!.hardVeto).toBe(false);
    expect(result!.reason).toContain('opposing OBI');
  });

  it('returns null when OBI is opposing but tape is NOT opposing', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        obi4c: -0.40,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
      tape: makeTape({ dominantSide: 'YES', tapeImbalance: 0.5 }), // same side
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });

  it('returns null when tape is opposing but OBI is NOT opposing', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        obi4c: 0.10, // not opposing
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
      tape: makeTape({ dominantSide: 'NO', tapeImbalance: 0.5 }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });

  it('returns null when tape imbalance < 0.4 (below threshold)', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        obi4c: -0.40,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
      tape: makeTape({ dominantSide: 'NO', tapeImbalance: 0.39 }), // below 0.4
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });

  it('returns null when tape is null (no tape data)', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        obi4c: -0.40,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
      tape: null,
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });
});

// --- I7: Null return = PASS ---
describe('I7 — null return means PASS', () => {
  it('returns null when all checks pass (no veto, no caution)', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        obi4c: 0.10,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
      tape: makeTape({ dominantSide: 'YES', tapeImbalance: 0.2 }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });
});

// --- I8: Cross-side winProb ---
describe('I8 — cross-side winProb computation', () => {
  it('YES side uses cleanPrior directly as winProb', () => {
    // entryPx=0.60, priorProb=0.65, winProb=YES=0.65, rawNetEdge=0.05
    // Mid-range, no haircut -> ALLOW -> no veto
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    // Should pass (no veto) since edge is positive and mid-range
    expect(result).toBeNull();
  });

  it('NO side uses 1-cleanPrior as winProb', () => {
    // entryPx=0.42 (NO side), priorProb=0.65, winProb=NO=1-0.65=0.35
    // rawNetEdge=0.35-0.42=-0.07 -> negative edge -> SKIP_NEGATIVE_EDGE -> KILL
    const report = makeReport({
      no: makeVwapSide({
        effectiveCostWithFee: 0.42,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'NO', 0.65, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('SKIP_NEGATIVE_EDGE');
  });
});

// --- I9: resolveDevilModelEndpoint cross-model routing ---
describe('I9 — resolveDevilModelEndpoint cross-model routing', () => {
  it('routes to cross-model when all conditions met', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: '30',
      POLYKIT_DEVIL_CROSS_MODEL_TOKEN: 'tok123',
    } as NodeJS.ProcessEnv;
    const result = resolveDevilModelEndpoint({ sizeUsd: 50 }, env);
    expect(result.route).toBe('cross-model');
    expect(result.baseUrl).toBe('http://omni:20129/v1');
    expect(result.model).toBe('deepseek-r1');
    expect(result.token).toBe('tok123');
  });

  it('falls back to local-metal when sizeUsd < minUsd', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: '30',
    } as NodeJS.ProcessEnv;
    const result = resolveDevilModelEndpoint({ sizeUsd: 20 }, env);
    expect(result.route).toBe('local-metal');
  });

  it('falls back to local-metal when explicit opts.baseUrl is set', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: '30',
    } as NodeJS.ProcessEnv;
    const result = resolveDevilModelEndpoint({ baseUrl: 'http://custom:8091', sizeUsd: 50 }, env);
    expect(result.route).toBe('local-metal');
    expect(result.baseUrl).toBe('http://custom:8091');
  });

  it('falls back to local-metal when cross-model env vars are missing', () => {
    const env = {} as NodeJS.ProcessEnv;
    const result = resolveDevilModelEndpoint({ sizeUsd: 50 }, env);
    expect(result.route).toBe('local-metal');
  });

  it('strips trailing slashes from cross-model URL', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1///',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
    } as NodeJS.ProcessEnv;
    const result = resolveDevilModelEndpoint({ sizeUsd: 50 }, env);
    expect(result.baseUrl).toBe('http://omni:20129/v1');
  });
});

// --- I10: resolveDevilModelEndpoint non-finite minUsd ---
describe('I10 — resolveDevilModelEndpoint non-finite minUsd fallback', () => {
  it('falls back to minUsd=30 when env value is NaN', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: 'not-a-number',
    } as NodeJS.ProcessEnv;
    // sizeUsd=25 < 30 (fallback) -> local-metal
    const result = resolveDevilModelEndpoint({ sizeUsd: 25 }, env);
    expect(result.route).toBe('local-metal');
  });

  it('falls back to minUsd=30 when env value is negative', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: '-10',
    } as NodeJS.ProcessEnv;
    // sizeUsd=25 < 30 (fallback) -> local-metal
    const result = resolveDevilModelEndpoint({ sizeUsd: 25 }, env);
    expect(result.route).toBe('local-metal');
  });

  it('accepts minUsd=0 (zero is finite and >= 0)', () => {
    const env = {
      POLYKIT_DEVIL_CROSS_MODEL_URL: 'http://omni:20129/v1',
      POLYKIT_DEVIL_CROSS_MODEL: 'deepseek-r1',
      POLYKIT_DEVIL_CROSS_MODEL_MIN_USD: '0',
    } as NodeJS.ProcessEnv;
    // sizeUsd=0 >= 0 -> cross-model
    const result = resolveDevilModelEndpoint({ sizeUsd: 0 }, env);
    expect(result.route).toBe('cross-model');
  });
});

// --- I11: Negative/zero sizeUsd sanitized ---
describe('I11 — negative/zero sizeUsd sanitization', () => {
  it('negative sizeUsd is sanitized to minimum 1 via Math.max(1, ...)', () => {
    // With sizeUsd=-10, reqSize=Math.max(1, Number(-10 || report.targetSizeUsd || 25))
    // Number(-10) is truthy, so reqSize=Math.max(1, -10)=1
    // Thin book check: depthWithin4cUsd < 1 -> only if depth < 1
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        sufficientDepth: true,
        depthWithin4cUsd: 0.5, // < 1 -> thin book KILL
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, -10);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('thin book');
    expect(result!.reason).toContain('$1'); // locks Math.max(1, ...) result visibly
  });

  it('zero sizeUsd falls through to report.targetSizeUsd', () => {
    // sizeUsd=0 is falsy, so Number(0 || report.targetSizeUsd || 25) = Number(50) = 50
    const report = makeReport({
      targetSizeUsd: 50,
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        sufficientDepth: true,
        depthWithin4cUsd: 30, // < 50 -> thin book
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 0);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('$50');
  });
});

// --- I12: Entry price boundary ---
describe('I12 — entry price boundary (guard skip)', () => {
  it('skips longshot guard when effectiveCostWithFee is null and vwapPrice is null and bestAsk is null', () => {
    // entryPx = null ?? null ?? null = null -> guard skipped
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: null,
        vwapPrice: null,
        bestAsk: null,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    // No longshot guard, no thin book, no OBI/tape -> null (PASS)
    expect(result).toBeNull();
  });

  it('skips longshot guard when entryPx is exactly 0', () => {
    // entryPx=0 fails the > 0 check
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });

  it('skips longshot guard when entryPx is exactly 1', () => {
    // entryPx=1 fails the < 1 check
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 1.0,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });

  it('skips longshot guard when entryPx is negative', () => {
    // entryPx=-0.1 fails the > 0 check
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: -0.1,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });
});

// --- I13: Non-finite entryPx sanitized with fallback chain (EVERGREEN-INVARIANT fix) ---
describe('I13 — NaN entryPx falls through to valid fallback', () => {
  it('NaN effectiveCostWithFee falls through to valid vwapPrice', () => {
    // After fix: .find(v => v != null && Number.isFinite(v)) skips NaN, uses vwapPrice=0.58.
    // With entryPx=0.58 (mid-range), priorProb=0.65, winProb=0.65, rawNetEdge=0.07 -> ALLOW.
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: NaN,
        vwapPrice: 0.58, // fallback IS used now
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    // Guard runs with entryPx=0.58, mid-range, positive edge -> PASS
    expect(result).toBeNull();
  });

  it('NaN effectiveCostWithFee + NaN vwapPrice falls through to valid bestAsk', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: NaN,
        vwapPrice: NaN,
        bestAsk: 0.55, // second fallback used
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });

  it('all non-finite entryPx sources -> null (guard skipped)', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: NaN,
        vwapPrice: Infinity,
        bestAsk: -Infinity,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    // All sources non-finite -> entryPx=null -> guard skipped -> thick book -> PASS
    expect(result).toBeNull();
  });

  it('Infinity effectiveCostWithFee falls through to valid vwapPrice', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: Infinity,
        vwapPrice: 0.58,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).toBeNull();
  });
});

// --- I14: Non-finite depthWithin4cUsd sanitized (EVERGREEN-INVARIANT fix) ---
describe('I14 — NaN depthWithin4cUsd sanitized to 0 (no fail-open)', () => {
  it('NaN depthWithin4cUsd triggers thin-book KILL (sanitized to 0 < reqSize)', () => {
    // Before fix: NaN < reqSize is false -> thin-book check passes (fail-open).
    // After fix: Number.isFinite(NaN) = false -> depthD4c = 0 -> 0 < 50 -> KILL.
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        sufficientDepth: true, // sufficientDepth=true but depth is NaN
        depthWithin4cUsd: NaN,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('thin book');
    expect(result!.reason).toContain('$0'); // sanitized NaN -> 0
  });

  it('Infinity depthWithin4cUsd triggers thin-book KILL (sanitized to 0)', () => {
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.60,
        sufficientDepth: true,
        depthWithin4cUsd: Infinity,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.65, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.reason).toContain('thin book');
  });
});

// --- I15: NO-side adjPYes direction after haircut ---
describe('I15 — NO-side adjPYes uses cleanPrior + haircut', () => {
  it('NO-side negative-edge KILL has adjPYes = clampProb(cleanPrior + haircut)', () => {
    // NO side, entryPx=0.10 (< 0.15 -> EXTREME_LONGSHOT_NO), priorProb=0.30
    // winProb = 1 - 0.30 = 0.70, rawNetEdge = 0.70 - 0.10 = 0.60
    // haircut = 500bps = 0.05, adjEdge = 0.60 - 0.05 = 0.55 > 0
    // BLOCK_TAKER_LONGSHOT, isMakerOnlyEligible=true -> makerOnlyDecision
    // adjPYes for NO = clampProb(cleanPrior + haircut) = clampProb(0.30 + 0.05) = 0.35
    // Book is thick -> returns makerOnlyDecision
    const report = makeReport({
      no: makeVwapSide({
        effectiveCostWithFee: 0.10,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'NO', 0.30, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('CAUTION');
    expect(result!.hardVeto).toBe(true);
    // NO-side: adjPYes = cleanPrior + haircut = 0.30 + 0.05 = 0.35
    expect(result!.adjPYes).toBe(0.35);
  });

  it('YES-side negative-edge KILL has adjPYes = clampProb(cleanPrior - haircut)', () => {
    // YES side, entryPx=0.10, priorProb=0.30
    // winProb = 0.30, rawNetEdge = 0.30 - 0.10 = 0.20
    // haircut = 500bps = 0.05, adjEdge = 0.20 - 0.05 = 0.15 > 0
    // BLOCK_TAKER_LONGSHOT, isMakerOnlyEligible=true -> makerOnlyDecision
    // adjPYes for YES = clampProb(cleanPrior - haircut) = clampProb(0.30 - 0.05) = 0.25
    const report = makeReport({
      yes: makeVwapSide({
        effectiveCostWithFee: 0.10,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.30, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('CAUTION');
    expect(result!.adjPYes).toBe(0.25);
  });
});

// --- I16: PM-LIVE-CALIBRATION wide-spread TAKER entry-vs-mid veto ---
describe('I16 — wide-spread TAKER entry-vs-mid veto (PM-LIVE-CALIBRATION)', () => {
  it('vetoes (KILL) a wide-spread TAKER sweep > 175bps above prevailing mid', () => {
    // bestBid=0.55, bestAsk=0.60 -> mid=0.575; entryPx=0.60 is +250bps > 175bps TAKER cap
    const report = makeReport({
      yes: makeVwapSide({
        bestBid: 0.55,
        bestAsk: 0.60,
        spread: 0.05,
        effectiveCostWithFee: 0.60,
        sufficientDepth: true,
        depthWithin4cUsd: 200,
      }),
    });
    const result = evaluateDeterministicDevilGate(report, 'YES', 0.68, 50);
    expect(result).not.toBeNull();
    expect(result!.verdict).toBe('KILL');
    expect(result!.hardVeto).toBe(true);
    expect(result!.reason).toContain('SKIP_NEGATIVE_EDGE');
    expect(result!.reason).toContain('250bps');
  });

  it('ignores crossed or missing bestBid without throwing RangeError', () => {
    const report = makeReport({
      yes: makeVwapSide({
        bestBid: 0.65, // crossed > bestAsk 0.60
        bestAsk: 0.60,
        effectiveCostWithFee: 0.60,
      }),
    });
    expect(() => evaluateDeterministicDevilGate(report, 'YES', 0.68, 50)).not.toThrow();
    expect(evaluateDeterministicDevilGate(report, 'YES', 0.68, 50)).toBeNull();
  });
});
