/**
 * poly-ky-chinh-subgraph.invariant.test.ts — Invariant & Property Tests for
 * the NegRisk & Cross-Venue KY_CHINH_BASKET Subgraph Proposal Generator
 * (poly-ky-chinh-subgraph.ts).
 *
 * EVERGREEN-INVARIANT-POLY-KY-CHINH-SUBGRAPH: Hunt implicit invariants &
 * counterexamples (NaN, 0/1 bounds, cross-side leakage, negative size).
 *
 * Locks down (code loci in poly-ky-chinh-subgraph.ts):
 *  I1  Posture gate: AN_BINH / !allowTakerCrossing / maxStakeUsd < 10 → [].
 *      Regression (BUG-1): non-finite maxStakeUsd or minNetEdge must fail closed —
 *      NaN previously slipped past `< 10` (NaN comparisons are always false) and
 *      propagated NaN leg sizes / disabled the weightedEdge gate.
 *  I2  Candidate validation: entryPrice & estProbYes finite in (0.02, 0.98)
 *      EXCLUSIVE; netEdge finite in [0.02, 0.35] INCLUSIVE; falsy conditionId rejected.
 *  I3  Grouping & pairing: eventGroupKey normalized (trim + lowercase,
 *      case-insensitive); groups with < 2 valid members skipped; CHINH = highest
 *      netEdge; KY = first candidate with a different conditionId.
 *  I4  Sizing invariants: kellySum floor $10; KY leg = max($5, 35% of rawTotal);
 *      CHINH floor $5; total ≤ maxStakeUsd + 1e-6; weightedEdge = dollar-weighted
 *      blend (r4) gated ≥ minNetEdge − 1e-6; all sizes finite, ≥ $5, never NaN.
 *  I5  Cross-venue gate: requires a valid Kalshi quote from EITHER leg (CHINH
 *      priority, KY fallback) AND a valid CHINH theme (rejects '', 'general',
 *      'untagged'). Regression (BUG-2): a CHINH match failing conversion (NaN/0/1
 *      mid, no bid/ask) must fall back to KY's valid match — previously the pair
 *      was wrongly rejected (cross-venue) or lost its kalshiTicker (NegRisk).
 *      NegRisk OR logic: either leg isNegRisk → NEGRISK_PAIR needing neither quote nor theme.
 *  I6  Output shape: kind, normalized eventGroupKey, original theme, unrounded leg
 *      fields, kalshiTicker = quote.contractId ?? null, summary composition.
 *  I7  Determinism & ordering: same input + same nowMs → deep-equal; sorted by
 *      weightedEdge desc; maxProposals clamped to ≥ 1 (default 3).
 */

import { describe, it, expect } from 'vitest';
import { generateKyChinhProposals } from '../poly-ky-chinh-subgraph';
import type { KyChinhProposal, SubgraphCandidate } from '../poly-ky-chinh-subgraph';
import type { WarPostureState } from '../poly-binh-phap-types';
import type { KalshiMarketLite } from '../poly-intel-kalshi';

const NOW = 1_700_000_000_000;

function posture(overrides: Partial<WarPostureState> = {}): WarPostureState {
  return {
    mode: 'CHINH_CHIEN',
    dailyRealizedPnl: 0,
    openMtmPnl: 0,
    drawdownBufferUsd: 50,
    minNetEdge: 0.05,
    maxStakeUsd: 100,
    allowMediumUma: true,
    allowTakerCrossing: true,
    trimUrgency: 'NORMAL',
    rationale: 'test posture',
    ...overrides,
  };
}

function cand(overrides: Partial<SubgraphCandidate> = {}): SubgraphCandidate {
  return {
    conditionId: '0xAAA',
    question: 'Q?',
    theme: 'politics',
    eventGroupKey: 'GRP-1',
    side: 'YES',
    entryPrice: 0.5,
    estProbYes: 0.55,
    netEdge: 0.1,
    isNegRisk: true,
    kalshiMatch: null,
    ...overrides,
  };
}

function kalshi(overrides: Partial<KalshiMarketLite> = {}): KalshiMarketLite {
  return {
    ticker: 'KV',
    eventTicker: 'EVT',
    title: 'Kalshi V',
    yesBid: null,
    yesAsk: null,
    yesMid: 0.5,
    closeTime: null,
    ...overrides,
  };
}

function run(candidates: readonly SubgraphCandidate[], over: Partial<Parameters<typeof generateKyChinhProposals>[0]> = {}): KyChinhProposal[] {
  return generateKyChinhProposals({
    candidates,
    posture: posture(),
    bankrollUsd: 1000,
    nowMs: NOW,
    ...over,
  });
}

describe('I1 posture gate (fail-closed, incl. non-finite regression)', () => {
  const pair = [cand(), cand({ conditionId: '0xBBB' })];

  it('returns [] for AN_BINH mode', () => {
    expect(run(pair, { posture: posture({ mode: 'AN_BINH' }) })).toEqual([]);
  });

  it('returns [] when allowTakerCrossing is false', () => {
    expect(run(pair, { posture: posture({ allowTakerCrossing: false }) })).toEqual([]);
  });

  it('returns [] when maxStakeUsd < 10; accepts exactly 10', () => {
    expect(run(pair, { posture: posture({ maxStakeUsd: 9.99 }) })).toEqual([]);
    expect(run(pair, { posture: posture({ maxStakeUsd: 10 }) })).toHaveLength(1);
  });

  it('REGRESSION (BUG-1): non-finite maxStakeUsd fails closed instead of leaking NaN sizes', () => {
    // Pre-fix: NaN < 10 is false → gate passed → rawTotal/kyUsd/chinhUsd all NaN.
    expect(run(pair, { posture: posture({ maxStakeUsd: NaN }) })).toEqual([]);
    expect(run(pair, { posture: posture({ maxStakeUsd: Infinity }) })).toEqual([]);
    expect(run(pair, { posture: posture({ maxStakeUsd: -Infinity }) })).toEqual([]);
  });

  it('REGRESSION (BUG-1): non-finite minNetEdge fails closed instead of disabling the edge gate', () => {
    expect(run(pair, { posture: posture({ minNetEdge: NaN }) })).toEqual([]);
    expect(run(pair, { posture: posture({ minNetEdge: Infinity }) })).toEqual([]);
  });
});

describe('I2 candidate validation bounds', () => {
  const partner = { conditionId: '0xBBB' };

  it.each([0.02, 0.98, 0, 1, -0.5, 1.5, NaN, Infinity])(
    'rejects entryPrice=%p (open interval (0.02, 0.98))',
    (entryPrice) => {
      expect(run([cand({ entryPrice }), cand(partner)])).toEqual([]);
    },
  );

  it.each([0.02, 0.98, 0, 1, NaN, Infinity])(
    'rejects estProbYes=%p (open interval (0.02, 0.98))',
    (estProbYes) => {
      expect(run([cand({ estProbYes }), cand(partner)])).toEqual([]);
    },
  );

  it('accepts entryPrice/estProbYes just inside the open interval', () => {
    const ok = run([cand({ entryPrice: 0.021, estProbYes: 0.979 }), cand(partner)]);
    expect(ok).toHaveLength(1);
  });

  it('accepts netEdge at inclusive bounds 0.02 and 0.35', () => {
    expect(run([cand({ netEdge: 0.02 }), cand(partner)])).toHaveLength(1);
    expect(run([cand({ netEdge: 0.35 }), cand(partner)])).toHaveLength(1);
  });

  it.each([0.019, 0.351, 0, -0.1, NaN, Infinity])(
    'rejects netEdge=%p (closed interval [0.02, 0.35])',
    (netEdge) => {
      expect(run([cand({ netEdge }), cand(partner)])).toEqual([]);
    },
  );

  it('rejects falsy conditionId', () => {
    expect(run([cand({ conditionId: '' }), cand(partner)])).toEqual([]);
  });
});

describe('I3 grouping & pairing', () => {
  it('groups case-insensitively on trimmed eventGroupKey and emits the normalized key', () => {
    const out = run([
      cand({ conditionId: '0xA', eventGroupKey: '  Fed-Rate  ' }),
      cand({ conditionId: '0xB', eventGroupKey: 'fed-rate' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.eventGroupKey).toBe('fed-rate');
  });

  it('skips groups with fewer than 2 valid members (invalid member does not count)', () => {
    expect(run([cand({ conditionId: '0xA' }), cand({ conditionId: '0xB', netEdge: 0.01 })])).toEqual([]);
  });

  it('picks CHINH = highest netEdge and KY = first different conditionId', () => {
    const out = run([
      cand({ conditionId: '0xLOW', netEdge: 0.1 }),
      cand({ conditionId: '0xHIGH', netEdge: 0.3 }),
      cand({ conditionId: '0XMID', netEdge: 0.2 }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.legs[0]!.marketId).toBe('0xHIGH');
    expect(out[0]!.legs[1]!.marketId).toBe('0XMID');
    expect(out[0]!.legs[0]!.role).toBe('CHINH');
    expect(out[0]!.legs[1]!.role).toBe('KY');
  });

  it('rejects a group of two candidates sharing one conditionId', () => {
    expect(run([cand({ conditionId: '0xA' }), cand({ conditionId: '0xA', netEdge: 0.2 })])).toEqual([]);
  });
});

describe('I4 sizing invariants (quarter-Kelly, floors, caps, weightedEdge)', () => {
  it('sizes legs per formula: KY = max($5, 35% of rawTotal), CHINH = rawTotal − KY, total = sum', () => {
    const out = run([cand(), cand({ conditionId: '0xBBB' })], { posture: posture({ maxStakeUsd: 100 }) });
    const p = out[0]!;
    // kellySum = 2 × 1000×0.25×(0.1/0.5) = 100 → rawTotal = min(100, 100) = 100
    expect(p.totalStakeUsd).toBe(100);
    expect(p.legs[0]!.sizeUsd).toBe(65);
    expect(p.legs[1]!.sizeUsd).toBe(35);
    expect(p.legs[0]!.sizeUsd + p.legs[1]!.sizeUsd).toBeCloseTo(p.totalStakeUsd, 6);
  });

  it('caps total at maxStakeUsd when kelly exceeds it', () => {
    const out = run([cand(), cand({ conditionId: '0xBBB' })], { posture: posture({ maxStakeUsd: 40 }) });
    expect(out[0]!.totalStakeUsd).toBe(40);
    expect(out[0]!.totalStakeUsd).toBeLessThanOrEqual(40 + 1e-6);
  });

  it('returns [] when kellySum < 10 (tiny edges)', () => {
    // Tiny bankroll clamp: bankroll 200, netEdge 0.02, entryPrice 0.5 →
    // kellySum = 2 × 200×0.25×(0.02/0.5) = 4.0 < 10 → sizePair returns null → [].
    expect(run([cand({ netEdge: 0.02 }), cand({ conditionId: '0xBBB', netEdge: 0.02 })], { bankrollUsd: 200 })).toEqual([]);
  });

  it('property: every emitted proposal has finite sizes ≥ $5, total ≤ maxStake + 1e-6, weightedEdge ≥ minNetEdge − 1e-6', () => {
    const postures = [
      posture({ maxStakeUsd: 15 }),
      posture({ maxStakeUsd: 40 }),
      posture({ maxStakeUsd: 50 }),
      posture({ minNetEdge: 0.08, maxStakeUsd: 15 }),
    ];
    for (const p of postures) {
      for (let edge = 0.02; edge <= 0.35; edge += 0.03) {
        const out = run(
          [cand({ netEdge: edge, entryPrice: 0.3 }), cand({ conditionId: '0xBBB', netEdge: edge, entryPrice: 0.7 })],
          { posture: p },
        );
        for (const prop of out) {
          expect(Number.isFinite(prop.totalStakeUsd)).toBe(true);
          expect(prop.totalStakeUsd).toBeLessThanOrEqual(p.maxStakeUsd + 1e-6);
          for (const leg of prop.legs) {
            expect(Number.isFinite(leg.sizeUsd)).toBe(true);
            expect(leg.sizeUsd).toBeGreaterThanOrEqual(5);
          }
          expect(prop.weightedEdge).toBeGreaterThanOrEqual(p.minNetEdge - 1e-6);
        }
      }
    }
  });

  it('weightedEdge is the dollar-weighted blend of leg edges (r4)', () => {
    const out = run([cand({ netEdge: 0.2 }), cand({ conditionId: '0xBBB', netEdge: 0.1 })]);
    // rawTotal = 100 → kyUsd = 35, chinhUsd = 65 → wEdge = 0.65×0.2 + 0.35×0.1 = 0.165
    expect(out[0]!.weightedEdge).toBe(0.165);
  });

  it('rejects pairs whose weightedEdge falls below minNetEdge (high minNetEdge posture)', () => {
    const out = run(
      [cand({ netEdge: 0.02 }), cand({ conditionId: '0xBBB', netEdge: 0.02 })],
      { posture: posture({ minNetEdge: 0.08, maxStakeUsd: 50 }) },
    );
    expect(out).toEqual([]);
  });
});

describe('I5 cross-venue gate (Kalshi quote + theme) & NegRisk OR logic', () => {
  const crossPair = (overA: Partial<SubgraphCandidate> = {}, overB: Partial<SubgraphCandidate> = {}) => [
    cand({ conditionId: '0xA', isNegRisk: false, theme: 'politics', ...overA }),
    cand({ conditionId: '0xB', isNegRisk: false, theme: 'politics', ...overB }),
  ];

  it('rejects cross-venue pairs with no Kalshi quote on either leg', () => {
    expect(run(crossPair())).toEqual([]);
  });

  it('accepts cross-venue pair when CHINH leg carries a valid Kalshi match', () => {
    const out = run(crossPair({ kalshiMatch: kalshi() }));
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe('CROSS_VENUE_PAIR');
    expect(out[0]!.kalshiTicker).toBe('KV');
  });

  it('accepts cross-venue pair when only KY leg carries a valid Kalshi match', () => {
    const out = run(crossPair({}, { kalshiMatch: kalshi() }));
    expect(out).toHaveLength(1);
    expect(out[0]!.kalshiTicker).toBe('KV');
  });

  it('REGRESSION (BUG-2): CHINH match failing conversion falls back to KY valid match (cross-venue)', () => {
    // Pre-fix: `chinh.kalshiMatch ? ... : ky.kalshiMatch ? ...` short-circuited on
    // presence, so a NaN-mid CHINH match blocked KY's valid quote → pair rejected.
    const invalidChinh = kalshi({ ticker: 'KI', yesMid: NaN, yesBid: null, yesAsk: null });
    const out = run(crossPair({ kalshiMatch: invalidChinh }, { kalshiMatch: kalshi() }));
    expect(out).toHaveLength(1);
    expect(out[0]!.kalshiTicker).toBe('KV');
  });

  it('REGRESSION (BUG-2): NegRisk pair with invalid CHINH match surfaces KY ticker instead of null', () => {
    const invalidChinh = kalshi({ ticker: 'KI', yesMid: NaN, yesBid: null, yesAsk: null });
    const out = run([
      cand({ conditionId: '0xA', kalshiMatch: invalidChinh }),
      cand({ conditionId: '0xB', kalshiMatch: kalshi() }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe('NEGRISK_PAIR');
    expect(out[0]!.kalshiTicker).toBe('KV');
  });

  it('keeps CHINH-priority when both matches convert (CHINH ticker wins)', () => {
    const out = run(crossPair({ kalshiMatch: kalshi({ ticker: 'KC' }) }, { kalshiMatch: kalshi({ ticker: 'KY' }) }));
    expect(out[0]!.kalshiTicker).toBe('KC');
  });

  it('rejects cross-venue pairs when both matches fail conversion (0/1 mids, no bid/ask)', () => {
    const bad = (t: string) => kalshi({ ticker: t, yesMid: 1, yesBid: null, yesAsk: null });
    expect(run(crossPair({ kalshiMatch: bad('K1') }, { kalshiMatch: bad('K2') }))).toEqual([]);
  });

  it.each(['', '  ', 'general', 'untagged', 'GENERAL', ' UnTagged '])(
    'rejects cross-venue pair with non-specific CHINH theme %p',
    (theme) => {
      expect(run(crossPair({ theme, kalshiMatch: kalshi() }))).toEqual([]);
    },
  );

  it('NegRisk OR logic: either leg isNegRisk → NEGRISK_PAIR needing neither quote nor theme', () => {
    const out = run([
      cand({ conditionId: '0xA', isNegRisk: false, theme: 'general' }),
      cand({ conditionId: '0xB', isNegRisk: true, theme: '' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe('NEGRISK_PAIR');
    expect(out[0]!.kalshiTicker).toBeNull();
  });

  it('cross-venue with valid theme + quote preserves original (untrimmed, original-case) theme', () => {
    const out = run(crossPair({ theme: '  GeoPolitiCs  ', kalshiMatch: kalshi() }));
    expect(out[0]!.theme).toBe('  GeoPolitiCs  ');
    expect(out[0]!.eventGroupKey).toBe('grp-1');
  });
});

describe('I6 output shape', () => {
  it('emits CHINH/KY legs preserving unrounded side, entryPrice, estProbYes, netEdge', () => {
    const out = run([
      cand({ conditionId: '0xA', side: 'NO', entryPrice: 0.123456, estProbYes: 0.654321, netEdge: 0.2 }),
      cand({ conditionId: '0xB', side: 'YES', entryPrice: 0.777, netEdge: 0.1 }),
    ]);
    const p = out[0]!;
    expect(p.legs[0]).toMatchObject({ role: 'CHINH', marketId: '0xA', side: 'NO', entryPrice: 0.123456, estProbYes: 0.654321, netEdge: 0.2 });
    expect(p.legs[1]).toMatchObject({ role: 'KY', marketId: '0xB', side: 'YES', entryPrice: 0.777, netEdge: 0.1 });
    expect(p.legs).toHaveLength(2);
  });

  it('summary contains kind, group key, both leg ids, sizes and weighted edge', () => {
    const out = run([cand({ conditionId: '0xAAAAAAAAAAAA' }), cand({ conditionId: '0xBBBBBBBBBBBB' })]);
    const s = out[0]!.summary;
    expect(s).toContain('NEGRISK_PAIR');
    expect(s).toContain('[grp-1]');
    expect(s).toContain('CHINH=0xAAAAAAAA');
    expect(s).toContain('KY=0xBBBBBBBB');
    expect(s).toContain('$65');
    expect(s).toContain('$35');
    expect(s).toContain('wEdge=10.0%');
    expect(s).not.toContain('Kalshi=');
  });

  it('summary appends Kalshi ticker when a quote converts', () => {
    const out = run([cand({ kalshiMatch: kalshi({ ticker: 'KX' }) }), cand({ conditionId: '0xBBB' })]);
    expect(out[0]!.summary).toContain('Kalshi=KX');
  });
});

describe('I7 determinism & ordering', () => {
  it('same input + same nowMs → deep-equal output', () => {
    const candidates = [
      cand({ conditionId: '0xA', netEdge: 0.2, kalshiMatch: kalshi({ ticker: 'KA' }) }),
      cand({ conditionId: '0xB', netEdge: 0.1 }),
      cand({ conditionId: '0xC', netEdge: 0.3, eventGroupKey: 'GRP-2' }),
      cand({ conditionId: '0xD', netEdge: 0.15, eventGroupKey: 'GRP-2' }),
    ];
    expect(run(candidates)).toEqual(run(candidates));
  });

  it('sorts proposals by weightedEdge descending', () => {
    const out = run([
      cand({ conditionId: '0xA', netEdge: 0.1 }),
      cand({ conditionId: '0xB', netEdge: 0.1 }),
      cand({ conditionId: '0xC', netEdge: 0.35, eventGroupKey: 'GRP-2' }),
      cand({ conditionId: '0xD', netEdge: 0.35, eventGroupKey: 'GRP-2' }),
    ]);
    expect(out.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i - 1]!.weightedEdge).toBeGreaterThanOrEqual(out[i]!.weightedEdge);
    }
  });

  it('clamps maxProposals to ≥ 1 and defaults to 3', () => {
    // Build 6 distinct groups each with 2 members → 6 proposals before cap.
    const many: SubgraphCandidate[] = [];
    for (let g = 0; g < 6; g += 1) {
      many.push(cand({ conditionId: `0x${g}a`, eventGroupKey: `GRP-${g}`, netEdge: 0.1 + g * 0.01 }));
      many.push(cand({ conditionId: `0x${g}b`, eventGroupKey: `GRP-${g}`, netEdge: 0.1 + g * 0.01 }));
    }
    expect(run(many)).toHaveLength(3);
    expect(run(many, { maxProposals: 0 })).toHaveLength(1);
    expect(run(many, { maxProposals: 2 })).toHaveLength(2);
    expect(run(many, { maxProposals: 99 })).toHaveLength(6);
  });
});
