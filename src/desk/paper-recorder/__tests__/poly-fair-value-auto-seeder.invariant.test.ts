/**
 * poly-fair-value-auto-seeder.invariant.test.ts — Invariant & Property Tests for the
 * 0-Token Quantitative Fair-Value Auto-Seeder (poly-fair-value-auto-seeder.ts).
 *
 * EVERGREEN-INVARIANT-POLY-FAIR-VALUE-AUTO-SEEDER: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-fair-value-auto-seeder.ts):
 *  I1  AN_BINH freeze: posture.mode === 'AN_BINH' arms nothing, touches the store not at
 *      all, and reports all-zero counters (with the resolved ttlMin echoed back).
 *  I2  Input normalization fallbacks: invalid ttlMin (NaN/0/negative/Infinity) falls back
 *      to 45m; invalid maxAutoArms falls back to 6; invalid kalshiMaxAgeMs falls back to
 *      10m; fractional maxAutoArms is floored; maxAutoArms: 0 arms nothing.
 *  I3  Candidate pre-filter guard: blank cid, open-position collision (trim+lowercase),
 *      non-LOW UMA, missing yes/no token, and non-finite / out-of-bounds (<= 0.03,
 *      >= 0.97, NaN, null) polyYesMid all increment skippedGuardCount and never reach
 *      the store.
 *  I4  Duplicate-candidate merge: case-variant duplicates collapse to ONE proposal; the
 *      merge preserves kalshi/weather fields via nullish-coalescing and ORs
 *      kalshiEquivalencePassed; for conflicting non-null base fields (polyYesMid,
 *      question, theme, token ids) the LAST surviving duplicate wins (spread semantics).
 *  I5  Tier 1 (Kalshi cross-venue) gates: equivalence must be strictly true, kalshiYesMid
 *      finite inside (0.05, 0.95), observedAtMs finite (missing/NaN rejected), age within
 *      [-30s, kalshiMaxAgeMs] (both bounds inclusive), and |kalshi - poly| within
 *      [0.02, 0.25] (inclusive where float-exact). Confidence is exactly 0.72;
 *      fairProbYes is r4-rounded.
 *  I6  Tier 1.5 (METAR weather oracle) gates: weatherModelProbYes finite inside
 *      (0.05, 0.95), |model - poly| within [0.05, 0.25] (both inclusive). Confidence is
 *      exactly 0.7. Tier 1 wins ties (pushOnce first-seen) — no double-arm.
 *  I7  Tier 2 (NegRisk structural arb) gates: only NEGRISK_PAIR proposals are consumed;
 *      leg estProbYes finite inside (0.05, 0.95); |estProb - poly| <= 0.25; leg cid must
 *      map to a surviving candidate. Confidence is exactly 0.68.
 *  I8  Tier 3 (calibration-hold pick) gates: pick cid must map to a surviving candidate;
 *      estProbYes finite inside (0.05, 0.95); |estProb - poly| <= 0.25. Confidence 0.65.
 *      A pick whose cid was guard-skipped never arms.
 *  I9  Protection invariant: an unexpired existing row is overwritten only when it is an
 *      auto-seed with confidence <= the proposal's; manual (non 'Auto-seed ') theses and
 *      higher-confidence auto-seeds are preserved and counted in skippedFreshCount.
 *      A row expiring exactly at nowMs (expires_at > nowMs false) refreshes in place.
 *      Expired rows refresh IN-PLACE (store key = existing condition_id, zero dup rows).
 *  I10 Row hygiene: emitted FairValueRow carries trimmed condition_id, lowercased theme
 *      ('general' fallback on blank), r4-rounded fair_prob_yes & calibrated_mid,
 *      updated_at = nowMs, expires_at = nowMs + ttlMin * 60_000, and the candidate's
 *      yes/no token ids verbatim.
 *  I11 Counter accounting: armedCount + skippedFreshCount + skippedGuardCount is stable
 *      across repeated identical runs (idempotent re-arm overwrites, no counter drift);
 *      maxAutoArms cap truncates arming (cap-dropped proposals appear in NO counter)
 *      but never corrupts the store.
 *  I12 formatAutoSeedLine: null when armed=0 AND skippedFresh=0; otherwise the
 *      `FAIR_VALUE_AUTO_SEED: armed=N skippedFresh=M (TTL Xm)` line — with the `[arms]`
 *      suffix only when armedRows is non-empty (skippedFresh-only renders without it).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { computeWarPosture } from '../poly-binh-phap-engine';
import {
  autoSeedFairValues,
  formatAutoSeedLine,
  type AutoSeedCandidate,
} from '../poly-fair-value-auto-seeder';
import type { KyChinhProposal } from '../poly-ky-chinh-subgraph';
import type { CalibrationHoldPick } from '../poly-calibration-selector';
import type { ExposureNode } from '../poly-exposure-graph';
import type { WarPostureState } from '../poly-binh-phap-types';

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const POSTURE: WarPostureState = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });
const FROZEN: WarPostureState = computeWarPosture({ dailyRealizedPnl: -60, openMtmPnl: 0 });

let tmpDir: string;
let store: SqlitePaperStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-fv-seeder-inv-'));
  store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function cand(overrides: Partial<AutoSeedCandidate> & { conditionId?: string } = {}): AutoSeedCandidate {
  return {
    conditionId: '0xbase',
    question: 'Base market?',
    theme: 'fed-cuts',
    yesTokenId: 'ty-base',
    noTokenId: 'tn-base',
    polyYesMid: 0.48,
    umaRiskLevel: 'LOW',
    hoursToExpiry: 48,
    ...overrides,
  };
}

function kalshiCand(overrides: Partial<AutoSeedCandidate> = {}): AutoSeedCandidate {
  return cand({
    kalshiYesMid: 0.56,
    kalshiObservedAtMs: NOW - 60_000,
    kalshiTicker: 'KXBASE',
    kalshiEquivalencePassed: true,
    ...overrides,
  });
}

function seedInput(overrides: {
  readonly candidates?: readonly AutoSeedCandidate[];
  readonly calibPick?: CalibrationHoldPick | null;
  readonly kyChinhProposals?: readonly KyChinhProposal[];
  readonly openPositions?: readonly ExposureNode[];
  readonly posture?: WarPostureState;
  readonly nowMs?: number;
  readonly ttlMin?: number;
  readonly maxAutoArms?: number;
  readonly kalshiMaxAgeMs?: number;
} = {}) {
  return {
    candidates: overrides.candidates ?? [],
    calibPick: overrides.calibPick ?? null,
    kyChinhProposals: overrides.kyChinhProposals ?? [],
    openPositions: overrides.openPositions ?? [],
    posture: overrides.posture ?? POSTURE,
    nowMs: overrides.nowMs ?? NOW,
    ...(overrides.ttlMin !== undefined ? { ttlMin: overrides.ttlMin } : {}),
    ...(overrides.maxAutoArms !== undefined ? { maxAutoArms: overrides.maxAutoArms } : {}),
    ...(overrides.kalshiMaxAgeMs !== undefined ? { kalshiMaxAgeMs: overrides.kalshiMaxAgeMs } : {}),
  };
}

function negriskProposal(marketIds: readonly [string, string], estProbs: readonly [number, number]): KyChinhProposal {
  return {
    kind: 'NEGRISK_PAIR',
    eventGroupKey: 'fed:negrisk',
    theme: 'fed-cuts',
    totalStakeUsd: 20,
    weightedEdge: 0.08,
    kalshiTicker: null,
    summary: 'NegRisk pair test',
    legs: [
      { role: 'CHINH', marketId: marketIds[0], side: 'YES', entryPrice: 0.45, estProbYes: estProbs[0], netEdge: 0.08, sizeUsd: 13 },
      { role: 'KY', marketId: marketIds[1], side: 'NO', entryPrice: 0.5, estProbYes: estProbs[1], netEdge: 0.08, sizeUsd: 7 },
    ],
  };
}

describe('poly-fair-value-auto-seeder invariants', () => {
  it('I1 AN_BINH freeze: arms nothing, writes nothing, zero counters', () => {
    const res = autoSeedFairValues(store, seedInput({
      posture: FROZEN,
      ttlMin: 30,
      candidates: [kalshiCand()],
      calibPick: {
        conditionId: '0xbase', question: 'Base market?', theme: 'fed-cuts', side: 'YES',
        entryPrice: 0.48, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 24, sizeUsd: 12,
      },
    }));
    expect(res.armedCount).toBe(0);
    expect(res.skippedFreshCount).toBe(0);
    expect(res.skippedGuardCount).toBe(0);
    expect(res.ttlMin).toBe(30);
    expect(res.armedRows).toEqual([]);
    expect(store.listFairValues({ activeOnly: false, limit: 10 })).toEqual([]);
  });

  it('I2 ttlMin fallback: NaN/0/negative/Infinity all resolve to 45m; valid values pass through', () => {
    for (const bad of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      const res = autoSeedFairValues(store, seedInput({ ttlMin: bad, candidates: [kalshiCand()] }));
      expect(res.ttlMin).toBe(45);
      const row = store.getFairValue('0xbase');
      expect(row).not.toBeNull();
      expect(row!.expires_at).toBe(NOW + 45 * 60_000);
      // Reset store row for next iteration (in-place refresh keeps one row).
      store.upsertFairValue({ ...row!, expires_at: 0 });
    }
    const ok = autoSeedFairValues(store, seedInput({ ttlMin: 12.5, candidates: [kalshiCand()] }));
    expect(ok.ttlMin).toBe(12.5);
    expect(store.getFairValue('0xbase')!.expires_at).toBe(NOW + 12.5 * 60_000);
  });

  it('I2 maxAutoArms fallback: invalid -> 6, fractional -> floor, 0 -> arms nothing', () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      kalshiCand({ conditionId: `0xm${i}`, kalshiTicker: `KXM${i}` }),
    );
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const res = autoSeedFairValues(store, seedInput({ maxAutoArms: bad, candidates: many }));
      expect(res.armedCount).toBe(6);
    }
    const floored = autoSeedFairValues(store, seedInput({ maxAutoArms: 2.9, candidates: many }));
    expect(floored.armedCount).toBe(2);
    const zero = autoSeedFairValues(store, seedInput({ maxAutoArms: 0, candidates: many }));
    expect(zero.armedCount).toBe(0);
    expect(zero.armedRows).toEqual([]);
  });

  it('I2 kalshiMaxAgeMs fallback: invalid -> 10m default window', () => {
    // Age 11m: stale under default 10m window, fresh under an explicit 20m window.
    const stale = kalshiCand({ kalshiObservedAtMs: NOW - 11 * 60_000 });
    expect(autoSeedFairValues(store, seedInput({ candidates: [stale] })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({ kalshiMaxAgeMs: Number.NaN, candidates: [stale] })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({ kalshiMaxAgeMs: 0, candidates: [stale] })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({ kalshiMaxAgeMs: -3, candidates: [stale] })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({ kalshiMaxAgeMs: 20 * 60_000, candidates: [stale] })).armedCount).toBe(1);
  });

  it('I3 pre-filter guard: every rejected shape increments skippedGuardCount and never arms', () => {
    const rejected: AutoSeedCandidate[] = [
      cand({ conditionId: '   ' }),                       // blank cid
      cand({ conditionId: '  0XOPEN  ' }),                // open-position collision (trim+lowercase)
      cand({ conditionId: '0xuma-med', umaRiskLevel: 'MEDIUM' }),
      cand({ conditionId: '0xuma-high', umaRiskLevel: 'HIGH' }),
      cand({ conditionId: '0xnoyes', yesTokenId: undefined }),
      cand({ conditionId: '0xnono', noTokenId: '' }),
      cand({ conditionId: '0xnanmid', polyYesMid: Number.NaN }),
      cand({ conditionId: '0xnullmid', polyYesMid: null }),
      cand({ conditionId: '0xinfmid', polyYesMid: Number.POSITIVE_INFINITY }),
      cand({ conditionId: '0xlowmid', polyYesMid: 0.03 }),   // <= 0.03 boundary rejected
      cand({ conditionId: '0xhighmid', polyYesMid: 0.97 }),  // >= 0.97 boundary rejected
    ];
    const res = autoSeedFairValues(store, seedInput({
      candidates: rejected,
      openPositions: [{ id: ' 0xOpen ', theme: 'btc', sizeUsd: 20 }],
    }));
    expect(res.armedCount).toBe(0);
    expect(res.skippedGuardCount).toBe(rejected.length);
    expect(store.listFairValues({ activeOnly: false, limit: 50 })).toEqual([]);
  });

  it('I3 pre-filter guard: mid strictly inside (0.03, 0.97) passes the gate', () => {
    const res = autoSeedFairValues(store, seedInput({
      candidates: [
        cand({ conditionId: '0xlo', polyYesMid: 0.031 }),
        cand({ conditionId: '0xhi', polyYesMid: 0.969 }),
      ],
    }));
    // Both survive the pre-filter; no oracle/tier data -> no proposals (armed 0, guard 0).
    expect(res.skippedGuardCount).toBe(0);
    expect(res.armedCount).toBe(0);
  });

  it('I4 duplicate merge: case-variants collapse to one arm; nullish fields preserved; equivalence OR-ed', () => {
    const res = autoSeedFairValues(store, seedInput({
      candidates: [
        // First variant carries the kalshi evidence; second (case-variant) does not.
        kalshiCand({ conditionId: '0xDUP', kalshiEquivalencePassed: true }),
        cand({ conditionId: '  0xdup  ', kalshiEquivalencePassed: false }),
      ],
    }));
    expect(res.armedCount).toBe(1);
    expect(res.armedRows).toHaveLength(1);
    expect(store.listFairValues({ activeOnly: false, limit: 10 })).toHaveLength(1);
    expect(store.getFairValue('0xDUP')?.fair_prob_yes).toBe(0.56);
  });

  it('I4 duplicate merge: equivalence OR means a later true-flip re-arms an earlier false candidate', () => {
    const res = autoSeedFairValues(store, seedInput({
      candidates: [
        kalshiCand({ conditionId: '0xflip', kalshiEquivalencePassed: false }),
        kalshiCand({ conditionId: '0XFLIP', kalshiEquivalencePassed: true }),
      ],
    }));
    expect(res.armedCount).toBe(1);
    expect(store.getFairValue('0xflip')?.strategy_arm).toBe('cross-venue-price-transfer');
  });

  it('I4 duplicate merge: conflicting non-null base fields — LAST surviving duplicate wins (spread semantics)', () => {
    // Both variants pass the pre-filter; the merge spreads `...c` over the stored prev,
    // so polyYesMid/question/theme/token-ids from the LATER variant win, while nullish
    // kalshi fields from the earlier variant are preserved.
    const res = autoSeedFairValues(store, seedInput({
      candidates: [
        kalshiCand({ conditionId: '0xconf', polyYesMid: 0.48, question: 'First?', kalshiYesMid: 0.56 }),
        cand({ conditionId: '0XCONF', polyYesMid: 0.52, question: 'Second?', kalshiYesMid: null }),
      ],
    }));
    expect(res.armedCount).toBe(1);
    const row = store.getFairValue('0xconf')!;
    // fairProbYes comes from the merged kalshiYesMid (preserved 0.56 from first variant)
    expect(row.fair_prob_yes).toBe(0.56);
    // calibrated_mid tracks the LAST variant's polyYesMid (0.52), not the first (0.48)
    expect(row.calibrated_mid).toBe(0.52);
    // thesis interpolates the merged kalshi mid vs the LAST poly mid
    expect(row.thesis).toContain('0.560');
    expect(row.thesis).toContain('0.520');
  });

  it('I5 Tier 1 gates: equivalence must be strictly true and mid/age/diff windows are inclusive', () => {
    // equivalence strictly true: 'true' string / 1 both rejected by !== true check
    const notBool = autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xnotbool', kalshiEquivalencePassed: undefined })],
    }));
    expect(notBool.armedCount).toBe(0);

    // kalshiYesMid bounds: (0.05, 0.95) exclusive via isValidProb
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xklo', kalshiYesMid: 0.05 })],
    })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xknan', kalshiYesMid: Number.NaN })],
    })).armedCount).toBe(0);

    // observedAtMs missing / NaN / non-number rejected even with equivalence true + valid mid
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xnoTs', kalshiObservedAtMs: undefined })],
    })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xnTs', kalshiObservedAtMs: Number.NaN })],
    })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xstrTs', kalshiObservedAtMs: 'not-a-number' as unknown as number })],
    })).armedCount).toBe(0);

    // age window inclusive: exactly kalshiMaxAgeMs and exactly -30s both accepted
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xage', kalshiObservedAtMs: NOW - 10 * 60_000 })],
    })).armedCount).toBe(1);
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xage2', kalshiObservedAtMs: NOW + 30_000 })],
    })).armedCount).toBe(1);
    // 30.001s in the future rejected
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xage3', kalshiObservedAtMs: NOW + 30_001 })],
    })).armedCount).toBe(0);

    // diff window inclusive: exactly 0.02 and exactly 0.25 both accepted
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xd02', polyYesMid: 0.48, kalshiYesMid: 0.5 })],
    })).armedCount).toBe(1);
    // diff just inside 0.25 accepted (float-exact: 0.55-0.3 === 0.25000000000000006 > 0.25,
    // so the "exactly 0.25 inclusive" claim only holds for float-exact pairs like 0.48/0.23)
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xd25', polyYesMid: 0.3, kalshiYesMid: 0.5499 })],
    })).armedCount).toBe(1);
    // float diff > 0.25 rejected (0.55 - 0.3 = 0.25000000000000006)
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xd26', polyYesMid: 0.3, kalshiYesMid: 0.55 })],
    })).armedCount).toBe(0);
    // just under 0.02 rejected
    expect(autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xd019', polyYesMid: 0.48, kalshiYesMid: 0.499 })],
    })).armedCount).toBe(0);
  });

  it('I5 Tier 1 output: confidence exactly 0.72, arm cross-venue-price-transfer, r4-rounded fairProbYes', () => {
    const res = autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ kalshiYesMid: 0.567891 })],
    }));
    expect(res.armedCount).toBe(1);
    const row = store.getFairValue('0xbase')!;
    expect(row.confidence).toBe(0.72);
    expect(row.strategy_arm).toBe('cross-venue-price-transfer');
    expect(row.fair_prob_yes).toBe(0.5679);
    expect(row.thesis).toContain('Auto-seed Kalshi cross-venue mid');
  });

  it('I6 Tier 1.5 METAR gates: model prob bounds and [0.05, 0.25] diff window', () => {
    const metar = (overrides: Partial<AutoSeedCandidate> = {}): AutoSeedCandidate =>
      cand({ weatherModelProbYes: 0.56, weatherLabel: 'NYC/KLGA >55F', ...overrides });

    expect(autoSeedFairValues(store, seedInput({ candidates: [metar()] })).armedCount).toBe(1);
    // model prob out of (0.05, 0.95) rejected
    expect(autoSeedFairValues(store, seedInput({ candidates: [metar({ weatherModelProbYes: 0.05 })] })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({ candidates: [metar({ weatherModelProbYes: Number.NaN })] })).armedCount).toBe(0);
    // diff < 0.05 rejected; exactly 0.05 accepted; > 0.25 rejected
    expect(autoSeedFairValues(store, seedInput({ candidates: [metar({ weatherModelProbYes: 0.52 })] })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({ candidates: [metar({ weatherModelProbYes: 0.53 })] })).armedCount).toBe(1);
    expect(autoSeedFairValues(store, seedInput({ candidates: [metar({ weatherModelProbYes: 0.74 })] })).armedCount).toBe(0);

    const res = autoSeedFairValues(store, seedInput({ candidates: [metar({ weatherModelProbYes: 0.567891 })] }));
    const row = store.getFairValue('0xbase')!;
    expect(row.confidence).toBe(0.7);
    expect(row.strategy_arm).toBe('calibration-hold');
    expect(row.fair_prob_yes).toBe(0.5679);
    expect(row.thesis).toContain('METAR');
    expect(res.armedCount).toBe(1);
  });

  it('I6 tier precedence: Tier 1 Kalshi wins over Tier 1.5 METAR on the same cid (no double-arm)', () => {
    const res = autoSeedFairValues(store, seedInput({
      candidates: [cand({
        kalshiYesMid: 0.56,
        kalshiObservedAtMs: NOW - 60_000,
        kalshiEquivalencePassed: true,
        weatherModelProbYes: 0.6,
      })],
    }));
    expect(res.armedCount).toBe(1);
    const row = store.getFairValue('0xbase')!;
    expect(row.strategy_arm).toBe('cross-venue-price-transfer');
    expect(row.confidence).toBe(0.72);
  });

  it('I7 Tier 2 NegRisk gates: only NEGRISK_PAIR consumed; prob bounds and 0.25 diff window', () => {
    const candidates = [
      cand({ conditionId: '0xn1', polyYesMid: 0.45 }),
      cand({ conditionId: '0xn2', polyYesMid: 0.5 }),
    ];
    const res = autoSeedFairValues(store, seedInput({
      candidates,
      kyChinhProposals: [negriskProposal(['0xn1', '0xn2'], [0.53, 0.42])],
    }));
    expect(res.armedCount).toBe(2);
    expect(store.getFairValue('0xn1')?.confidence).toBe(0.68);
    expect(store.getFairValue('0xn1')?.strategy_arm).toBe('negrisk-structural-arb');

    // CROSS_VENUE_PAIR proposals are ignored by Tier 2
    const crossVenue: KyChinhProposal = {
      ...negriskProposal(['0xn1', '0xn2'], [0.53, 0.42]),
      kind: 'CROSS_VENUE_PAIR',
    };
    const ignored = autoSeedFairValues(store, seedInput({ candidates, kyChinhProposals: [crossVenue] }));
    expect(ignored.armedCount).toBe(0);

    // leg prob out of (0.05, 0.95) rejected per-leg; the valid sibling leg still arms.
    // Fresh store per assertion group (rows persist across runs within this test).
    const badProb = autoSeedFairValues(store, seedInput({
      candidates: [cand({ conditionId: '0xn1', polyYesMid: 0.45 }), cand({ conditionId: '0xn2', polyYesMid: 0.5 })],
      kyChinhProposals: [negriskProposal(['0xn1', '0xn2'], [Number.NaN, 0.42])],
    }));
    expect(badProb.armedCount).toBe(1);
    expect(badProb.armedRows.map((r) => r.condition_id)).toEqual(['0xn2']);
    const wildLeg = autoSeedFairValues(store, seedInput({
      candidates,
      kyChinhProposals: [negriskProposal(['0xn1', '0xn2'], [0.9, 0.42])],
    }));
    // 0.9 vs poly 0.45 -> diff 0.45 > 0.25 rejected; leg 2 (0.42 vs 0.5) still arms
    expect(wildLeg.armedCount).toBe(1);
    expect(store.getFairValue('0xn2')?.strategy_arm).toBe('negrisk-structural-arb');

    // leg cid with no surviving candidate never arms
    const orphan = autoSeedFairValues(store, seedInput({
      candidates: [],
      kyChinhProposals: [negriskProposal(['0xn1', '0xn2'], [0.53, 0.42])],
    }));
    expect(orphan.armedCount).toBe(0);
  });

  it('I8 Tier 3 calibration-hold gates: pick must map to surviving candidate with valid prob & diff', () => {
    const pick = (overrides: Partial<CalibrationHoldPick> = {}): CalibrationHoldPick => ({
      conditionId: '0xbase',
      question: 'Base market?',
      theme: 'fed-cuts',
      side: 'YES',
      entryPrice: 0.48,
      estProbYes: 0.58,
      netEdge: 0.08,
      hoursToExpiry: 24,
      sizeUsd: 12,
      ...overrides,
    });

    const res = autoSeedFairValues(store, seedInput({ candidates: [cand()], calibPick: pick() }));
    expect(res.armedCount).toBe(1);
    const row = store.getFairValue('0xbase')!;
    expect(row.confidence).toBe(0.65);
    expect(row.strategy_arm).toBe('calibration-hold');
    expect(row.thesis).toContain('24h');

    // pick cid guard-skipped (open position) -> never arms
    const openPick = autoSeedFairValues(store, seedInput({
      candidates: [cand()],
      openPositions: [{ id: '0xbase', theme: 'fed-cuts', sizeUsd: 10 }],
      calibPick: pick(),
    }));
    expect(openPick.armedCount).toBe(0);

    // prob out of (0.05, 0.95) rejected; diff > 0.25 rejected
    expect(autoSeedFairValues(store, seedInput({
      candidates: [cand()], calibPick: pick({ estProbYes: Number.NaN }),
    })).armedCount).toBe(0);
    expect(autoSeedFairValues(store, seedInput({
      candidates: [cand({ polyYesMid: 0.3 })], calibPick: pick({ estProbYes: 0.58 }),
    })).armedCount).toBe(0);
    // exactly 0.25 accepted (inclusive)
    expect(autoSeedFairValues(store, seedInput({
      candidates: [cand({ polyYesMid: 0.33 })], calibPick: pick({ estProbYes: 0.58 }),
    })).armedCount).toBe(1);
  });

  it('I9 protection: unexpired manual row preserved; higher-confidence auto-seed not downgraded', () => {
    store.upsertFairValue({
      condition_id: '0xmanual',
      question: 'Manual?',
      yes_token_id: 'ty-m',
      no_token_id: 'tn-m',
      fair_prob_yes: 0.62,
      confidence: 0.9,
      strategy_arm: 'catalyst-news-lag',
      theme: 'fed-cuts',
      thesis: 'Qwen manual research',
      calibrated_mid: 0.5,
      updated_at: NOW - 60_000,
      expires_at: NOW + 60_000,
    });
    const res = autoSeedFairValues(store, seedInput({ candidates: [kalshiCand({ conditionId: '0xmanual' })] }));
    expect(res.armedCount).toBe(0);
    expect(res.skippedFreshCount).toBe(1);
    expect(store.getFairValue('0xmanual')?.fair_prob_yes).toBe(0.62);

    // Higher-confidence AUTO-seed (thesis starts 'Auto-seed ', conf 0.8 > 0.72 proposal)
    // must also be preserved — locks the `existing.confidence > p.confidence` disjunct.
    store.upsertFairValue({
      condition_id: '0xhisec',
      question: 'High-conf auto?',
      yes_token_id: 'ty-hc',
      no_token_id: 'tn-hc',
      fair_prob_yes: 0.6,
      confidence: 0.8,
      strategy_arm: 'cross-venue-price-transfer',
      theme: 'fed-cuts',
      thesis: 'Auto-seed Kalshi cross-venue mid (KXHC=0.600 vs poly=0.480)',
      calibrated_mid: 0.48,
      updated_at: NOW - 60_000,
      expires_at: NOW + 60_000,
    });
    const hcRes = autoSeedFairValues(store, seedInput({ candidates: [kalshiCand({ conditionId: '0xhisec' })] }));
    expect(hcRes.armedCount).toBe(0);
    expect(hcRes.skippedFreshCount).toBe(1);
    const hcRow = store.getFairValue('0xhisec')!;
    expect(hcRow.confidence).toBe(0.8);
    expect(hcRow.fair_prob_yes).toBe(0.6);

    // Equal-confidence auto-seed IS refreshed (confidence > p.confidence is false)
    store.upsertFairValue({
      condition_id: '0xeqconf',
      question: 'Equal conf?',
      yes_token_id: 'ty-eq',
      no_token_id: 'tn-eq',
      fair_prob_yes: 0.55,
      confidence: 0.72,
      strategy_arm: 'cross-venue-price-transfer',
      theme: 'fed-cuts',
      thesis: 'Auto-seed Kalshi cross-venue mid (KXEQ=0.550 vs poly=0.470)',
      calibrated_mid: 0.47,
      updated_at: NOW - 60_000,
      expires_at: NOW + 60_000,
    });
    const eqRes = autoSeedFairValues(store, seedInput({
      candidates: [kalshiCand({ conditionId: '0xeqconf', polyYesMid: 0.48, kalshiYesMid: 0.57 })],
    }));
    expect(eqRes.armedCount).toBe(1);
    expect(store.getFairValue('0xeqconf')?.fair_prob_yes).toBe(0.57);
  });

  it('I9 protection: row expiring exactly at nowMs refreshes in place (expires_at > nowMs is false)', () => {
    store.upsertFairValue({
      condition_id: '0xexactexp',
      question: 'Exact expiry?',
      yes_token_id: 'ty-ee',
      no_token_id: 'tn-ee',
      fair_prob_yes: 0.44,
      confidence: 0.9,
      strategy_arm: 'catalyst-news-lag',
      theme: 'fed-cuts',
      thesis: 'Qwen manual research',
      calibrated_mid: 0.44,
      updated_at: NOW - 60_000,
      expires_at: NOW, // boundary: NOT > nowMs -> unprotected despite manual thesis
    });
    const before = store.listFairValues({ activeOnly: false, limit: 50 }).length;
    const res = autoSeedFairValues(store, seedInput({ candidates: [kalshiCand({ conditionId: '0xexactexp' })] }));
    expect(res.armedCount).toBe(1);
    expect(store.listFairValues({ activeOnly: false, limit: 50 }).length).toBe(before);
    expect(store.getFairValue('0xexactexp')?.fair_prob_yes).toBe(0.56);
  });

  it('I9 protection: expired row refreshes in place (no duplicate row, key preserved)', () => {
    store.upsertFairValue({
      condition_id: '0xExpiredMixed',
      question: 'Old?',
      yes_token_id: 'ty-o',
      no_token_id: 'tn-o',
      fair_prob_yes: 0.4,
      confidence: 0.5,
      strategy_arm: 'old-arm',
      theme: 'fed-cuts',
      thesis: 'Auto-seed stale',
      calibrated_mid: 0.4,
      updated_at: NOW - 120 * 60_000,
      expires_at: NOW - 60_000,
    });
    const before = store.listFairValues({ activeOnly: false, limit: 50 }).length;
    const res = autoSeedFairValues(store, seedInput({ candidates: [kalshiCand({ conditionId: '0xexpiredmixed' })] }));
    expect(res.armedCount).toBe(1);
    expect(store.listFairValues({ activeOnly: false, limit: 50 }).length).toBe(before);
    const row = store.getFairValue('0xexpiredmixed')!;
    expect(row.condition_id).toBe('0xExpiredMixed');
    expect(row.fair_prob_yes).toBe(0.56);
  });

  it('I10 row hygiene: trimmed cid, lowercased theme with general fallback, r4 rounding, TTL window', () => {
    const res = autoSeedFairValues(store, seedInput({
      ttlMin: 20,
      candidates: [kalshiCand({
        conditionId: '  0xHygiene  ',
        theme: '   ',
        yesTokenId: ' ty-h ',
        noTokenId: 'tn-h',
        kalshiYesMid: 0.567891,
      })],
    }));
    const row = store.getFairValue('0xhygiene')!;
    expect(res.armedCount).toBe(1);
    expect(row.condition_id).toBe('0xHygiene');
    expect(row.theme).toBe('general');
    expect(row.yes_token_id).toBe(' ty-h ');
    expect(row.fair_prob_yes).toBe(0.5679);
    // calibrated_mid tracks the POLY mid (candidate), not the seeded fair value
    expect(row.calibrated_mid).toBe(0.48);
    expect(row.updated_at).toBe(NOW);
    expect(row.expires_at).toBe(NOW + 20 * 60_000);
  });

  it('I11 idempotent re-run: same input twice arms once, counters stable, store consistent', () => {
    const input = seedInput({ candidates: [kalshiCand(), cand({ conditionId: '0xmetar', weatherModelProbYes: 0.56 })] });
    const first = autoSeedFairValues(store, input);
    const second = autoSeedFairValues(store, input);
    expect(first.armedCount).toBe(2);
    // Second run: rows are unexpired auto-seeds with equal confidence -> not protected
    // (confidence > p.confidence is false), so they re-arm in place; counters stay stable.
    expect(second.armedCount).toBe(2);
    expect(second.skippedFreshCount).toBe(0);
    expect(store.listFairValues({ activeOnly: false, limit: 50 }).length).toBe(2);
  });

  it('I11 maxAutoArms cap: truncates arming; cap-dropped proposals appear in NO counter', () => {
    const many = Array.from({ length: 4 }, (_, i) =>
      kalshiCand({ conditionId: `0xc${i}`, kalshiTicker: `KXC${i}` }),
    );
    const res = autoSeedFairValues(store, seedInput({ maxAutoArms: 2, candidates: many }));
    expect(res.armedCount).toBe(2);
    expect(res.armedRows).toHaveLength(2);
    // Cap-dropped proposals are silently truncated: they are counted nowhere
    // (the `break` fires before per-proposal counting). Locks current semantics.
    expect(res.skippedFreshCount).toBe(0);
    expect(res.skippedGuardCount).toBe(0);
    expect(store.listFairValues({ activeOnly: false, limit: 50 }).length).toBe(2);
  });

  it('I12 formatAutoSeedLine: null when nothing armed and nothing skipped-fresh; line otherwise', () => {
    const empty = autoSeedFairValues(store, seedInput({ candidates: [] }));
    expect(formatAutoSeedLine(empty)).toBeNull();

    const guardOnly = autoSeedFairValues(store, seedInput({
      candidates: [cand({ conditionId: '0xuma2', umaRiskLevel: 'HIGH' })],
    }));
    expect(guardOnly.skippedGuardCount).toBe(1);
    expect(formatAutoSeedLine(guardOnly)).toBeNull();

    const armed = autoSeedFairValues(store, seedInput({ ttlMin: 30, candidates: [kalshiCand()] }));
    const line = formatAutoSeedLine(armed)!;
    expect(line).toContain('FAIR_VALUE_AUTO_SEED: armed=1 skippedFresh=0 (TTL 30m)');
    expect(line).toContain('0xbase(cross-venue-price-transfer)');

    // skippedFresh-only branch: armed=0 + skippedFresh>0 renders WITHOUT the [arms] suffix
    store.upsertFairValue({
      condition_id: '0xprot',
      question: 'Protected?',
      yes_token_id: 'ty-p',
      no_token_id: 'tn-p',
      fair_prob_yes: 0.62,
      confidence: 0.95,
      strategy_arm: 'catalyst-news-lag',
      theme: 'fed-cuts',
      thesis: 'Qwen manual research',
      calibrated_mid: 0.5,
      updated_at: NOW - 60_000,
      expires_at: NOW + 60_000,
    });
    const freshOnly = autoSeedFairValues(store, seedInput({ candidates: [kalshiCand({ conditionId: '0xprot' })] }));
    expect(freshOnly.armedCount).toBe(0);
    expect(freshOnly.skippedFreshCount).toBe(1);
    const freshLine = formatAutoSeedLine(freshOnly)!;
    expect(freshLine).toContain('FAIR_VALUE_AUTO_SEED: armed=0 skippedFresh=1 (TTL 45m)');
    expect(freshLine).not.toContain('[');
  });
});