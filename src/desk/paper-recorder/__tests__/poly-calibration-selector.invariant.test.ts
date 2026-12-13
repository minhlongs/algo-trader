/**
 * poly-calibration-selector.invariant.test.ts — Invariant & Property Tests for the
 * 0-Token Brier Calibration-Hold Candidate Selector (poly-calibration-selector.ts).
 *
 * EVERGREEN-INVARIANT-POLY-CALIBRATION-SELECTOR: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-calibration-selector.ts):
 *  I1  Calibration-target gate: `resolvedBrierCount >= target` disables the selector.
 *      Regression: a non-finite count (NaN) previously made `NaN >= target` false and kept
 *      emitting calibration-hold picks forever, starving the real Brier sample gate.
 *  I2  Posture halt: AN_BINH mode, or a non-finite / < $10 `maxStakeUsd`, halts selection.
 *      Regression: NaN `maxStakeUsd` previously fell through `NaN < 10 === false` and
 *      leaked `sizeUsd: NaN` into the emitted pick (serializing as `null` in the
 *      `poly-ledger add --size` command line).
 *  I3  Short-dated gate: `hoursToExpiry` must be finite, > 1h and <= maxHours.
 *      Regression: non-finite `maxHoursToExpiry` previously made every `> maxHours`
 *      comparison false, admitting arbitrarily far-dated markets (120h+) and defeating the
 *      short-dated Brier-velocity purpose.
 *  I4  Price/probability sanity: entryPrice finite in [0.15, 0.85] inclusive;
 *      estProbYes finite strictly inside (0.01, 0.99); NaN on any of them rejects.
 *  I5  Edge gate: netEdge finite, >= posture.minNetEdge (1e-6 slack) and <= 0.35.
 *      Regression: non-finite posture.minNetEdge previously made the bound NaN and
 *      silently dropped EVERY candidate (total starvation of the calibration arm).
 *  I6  Theme hygiene: blank / 'general' / 'untagged' themes rejected; theme is trimmed and
 *      lower-cased on the emitted pick; a missing theme no longer throws.
 *  I7  Held-position dedup: candidates already open (or resting as ambushes) are skipped
 *      under trim+lowercase normalization, so `' 0XHELD '` collides with open id `0xheld`.
 *  I8  UMA gate: only `umaRiskLevel === 'LOW'` is admitted (MEDIUM/HIGH rejected).
 *  I9  Sizing: sizeUsd = min($15 posture-capped stake, quarter-Kelly on net edge), both
 *      floored at $10; below-floor candidates are dropped rather than under-sized.
 * I10  Cluster safety: >= 3 same-theme / same-macro-cluster open positions saturate the
 *      3.0 effective-count budget and reject the candidate.
 * I11  Determinism & ranking: shortest hoursToExpiry wins, ties broken by highest netEdge;
 *      identical inputs produce deep-equal output.
 * I12  Output shape: emitted pick carries normalized theme, finite numeric fields, and
 *      `formatCalibrationHoldLine` renders a parseable `poly-ledger add` command line.
 */

import { describe, it, expect } from 'vitest';
import {
  selectCalibrationHoldCandidate,
  formatCalibrationHoldLine,
  type CalibrationCandidate,
} from '../poly-calibration-selector';
import { computeWarPosture } from '../poly-binh-phap-engine';
import type { WarPostureState } from '../poly-binh-phap-types';
import type { ExposureNode } from '../poly-exposure-graph';

const POSTURE = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });

function cand(overrides: Partial<CalibrationCandidate> = {}): CalibrationCandidate {
  return {
    conditionId: '0xclean',
    question: 'NYC temp > 40F?',
    theme: 'weather',
    side: 'YES',
    entryPrice: 0.5,
    estProbYes: 0.58,
    netEdge: 0.08,
    hoursToExpiry: 24,
    umaRiskLevel: 'LOW',
    ...overrides,
  };
}

function select(overrides: {
  readonly candidates?: readonly CalibrationCandidate[];
  readonly openPositions?: readonly ExposureNode[];
  readonly posture?: WarPostureState;
  readonly resolvedBrierCount?: number;
  readonly bankrollUsd?: number;
  readonly maxHoursToExpiry?: number;
  readonly targetResolvedCount?: number;
} = {}) {
  return selectCalibrationHoldCandidate({
    candidates: overrides.candidates ?? [cand()],
    openPositions: overrides.openPositions ?? [],
    posture: overrides.posture ?? POSTURE,
    resolvedBrierCount: overrides.resolvedBrierCount ?? 0,
    bankrollUsd: overrides.bankrollUsd ?? 1000,
    ...(overrides.maxHoursToExpiry !== undefined ? { maxHoursToExpiry: overrides.maxHoursToExpiry } : {}),
    ...(overrides.targetResolvedCount !== undefined ? { targetResolvedCount: overrides.targetResolvedCount } : {}),
  });
}

describe('poly-calibration-selector invariants', () => {
  it('I1 baseline: selects the eligible LOW-UMA short-dated candidate', () => {
    const pick = select();
    expect(pick).not.toBeNull();
    expect(pick!.conditionId).toBe('0xclean');
    expect(pick!.theme).toBe('weather');
    expect(pick!.sizeUsd).toBe(15);
  });

  it('I1 calibration-target gate: disables at/above target, stays on below it', () => {
    expect(select({ resolvedBrierCount: 9 })).not.toBeNull();
    expect(select({ resolvedBrierCount: 10 })).toBeNull();
    expect(select({ resolvedBrierCount: 11 })).toBeNull();
    expect(select({ targetResolvedCount: 3, resolvedBrierCount: 2 })).not.toBeNull();
    expect(select({ targetResolvedCount: 3, resolvedBrierCount: 3 })).toBeNull();
    expect(select({ targetResolvedCount: 0 })).toBeNull();
  });

  it('I1 regression: corrupt resolvedBrierCount fails closed and non-finite target falls back to 10', () => {
    // NaN/Infinity/negative telemetry must halt selection rather than emitting picks indefinitely.
    expect(select({ resolvedBrierCount: Number.NaN })).toBeNull();
    expect(select({ resolvedBrierCount: Number.POSITIVE_INFINITY })).toBeNull();
    expect(select({ resolvedBrierCount: -5 })).toBeNull();
    expect(select({ resolvedBrierCount: Number.NaN, targetResolvedCount: 1 })).toBeNull();
    // A non-finite targetResolvedCount must fall back to the 10-sample gate rather than disabling it.
    expect(select({ resolvedBrierCount: 9, targetResolvedCount: Number.NaN })).not.toBeNull();
    expect(select({ resolvedBrierCount: 10, targetResolvedCount: Number.NaN })).toBeNull();
    expect(select({ resolvedBrierCount: 10, targetResolvedCount: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it('I2 posture halt: AN_BINH mode halts selection', () => {
    expect(select({ posture: { ...POSTURE, mode: 'AN_BINH' } })).toBeNull();
  });

  it('I2 posture halt: maxStakeUsd below the $10 floor halts selection', () => {
    expect(select({ posture: { ...POSTURE, maxStakeUsd: 9.99 } })).toBeNull();
    expect(select({ posture: { ...POSTURE, maxStakeUsd: 0 } })).toBeNull();
    expect(select({ posture: { ...POSTURE, maxStakeUsd: -20 } })).toBeNull();
  });

  it('I2 regression: non-finite maxStakeUsd never leaks a NaN sizeUsd', () => {
    // NaN < 10 is false — previously the NaN stake survived into the emitted pick.
    const nanStake = select({ posture: { ...POSTURE, maxStakeUsd: Number.NaN } });
    expect(nanStake).toBeNull();

    const infStake = select({ posture: { ...POSTURE, maxStakeUsd: Number.POSITIVE_INFINITY } });
    // Infinity is a degraded posture, not a licence to size — halt fail-closed.
    expect(infStake).toBeNull();
  });

  it('I3 short-dated gate: rejects null/NaN/non-positive and out-of-window expiries', () => {
    expect(select({ candidates: [cand({ hoursToExpiry: null })] })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: Number.NaN })] })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 0 })] })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: -3 })] })).toBeNull();
    // <= 1h is too short to settle a Brier sample in time.
    expect(select({ candidates: [cand({ hoursToExpiry: 1 })] })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 1.0000001 })] })).not.toBeNull();
  });

  it('I3 short-dated gate: maxHoursToExpiry bounds are inclusive at the cap', () => {
    expect(select({ candidates: [cand({ hoursToExpiry: 72 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 72.5 })] })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 120 })] })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 120 })], maxHoursToExpiry: 120 })).not.toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 6 })], maxHoursToExpiry: 4 })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 4 })], maxHoursToExpiry: 4 })).not.toBeNull();
  });

  it('I3 regression: non-finite maxHoursToExpiry falls back to the 72h default, not infinity', () => {
    // Previously `hoursToExpiry > NaN` was always false, admitting 120h+ markets.
    expect(select({ candidates: [cand({ hoursToExpiry: 120 })], maxHoursToExpiry: Number.NaN })).toBeNull();
    expect(select({ candidates: [cand({ hoursToExpiry: 72 })], maxHoursToExpiry: Number.NaN })).not.toBeNull();
    expect(
      select({ candidates: [cand({ hoursToExpiry: 120 })], maxHoursToExpiry: Number.POSITIVE_INFINITY }),
    ).toBeNull();
  });

  it('I4 price sanity: entryPrice band is [0.15, 0.85] inclusive', () => {
    expect(select({ candidates: [cand({ entryPrice: 0.15 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ entryPrice: 0.85 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ entryPrice: 0.149 })] })).toBeNull();
    expect(select({ candidates: [cand({ entryPrice: 0.851 })] })).toBeNull();
    expect(select({ candidates: [cand({ entryPrice: 0 })] })).toBeNull();
    expect(select({ candidates: [cand({ entryPrice: -0.2 })] })).toBeNull();
    expect(select({ candidates: [cand({ entryPrice: 1 })] })).toBeNull();
    expect(select({ candidates: [cand({ entryPrice: Number.NaN })] })).toBeNull();
  });

  it('I4 probability sanity: estProbYes is strictly inside (0.01, 0.99)', () => {
    expect(select({ candidates: [cand({ estProbYes: 0.02 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ estProbYes: 0.98 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ estProbYes: 0.01 })] })).toBeNull();
    expect(select({ candidates: [cand({ estProbYes: 0.99 })] })).toBeNull();
    expect(select({ candidates: [cand({ estProbYes: 0 })] })).toBeNull();
    expect(select({ candidates: [cand({ estProbYes: -0.5 })] })).toBeNull();
    expect(select({ candidates: [cand({ estProbYes: Number.NaN })] })).toBeNull();
  });

  it('I5 edge gate: netEdge is bounded by posture.minNetEdge (with slack) and 0.35', () => {
    // POSTURE.minNetEdge is 0.05 in CHINH_CHIEN mode.
    expect(POSTURE.minNetEdge).toBe(0.05);
    expect(select({ candidates: [cand({ netEdge: 0.05 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ netEdge: 0.05 - 1e-9 })] })).not.toBeNull(); // 1e-6 slack
    expect(select({ candidates: [cand({ netEdge: 0.04 })] })).toBeNull();
    expect(select({ candidates: [cand({ netEdge: 0.35 })] })).not.toBeNull();
    expect(select({ candidates: [cand({ netEdge: 0.3500001 })] })).toBeNull();
    expect(select({ candidates: [cand({ netEdge: Number.NaN })] })).toBeNull();
    expect(select({ candidates: [cand({ netEdge: -1 })] })).toBeNull();
  });

  it('I5 edge gate: a stricter posture raises the floor', () => {
    const phong: WarPostureState = { ...POSTURE, mode: 'PHONG_NGU', minNetEdge: 0.08 };
    expect(select({ candidates: [cand({ netEdge: 0.0799 })], posture: phong })).toBeNull();
    expect(select({ candidates: [cand({ netEdge: 0.08 })], posture: phong })).not.toBeNull();
  });

  it('I5 regression: non-finite posture.minNetEdge does not starve the whole arm', () => {
    // `netEdge < NaN - 1e-6` was always false, so every candidate was dropped.
    const degraded: WarPostureState = { ...POSTURE, minNetEdge: Number.NaN };
    const pick = select({ candidates: [cand({ netEdge: 0.08 })], posture: degraded });
    expect(pick).not.toBeNull();
    expect(pick!.netEdge).toBe(0.08);
    // The selector's own 0.05 floor still applies when the posture is NaN or degraded below 0.05.
    expect(select({ candidates: [cand({ netEdge: 0.04 })], posture: degraded })).toBeNull();
    expect(select({ candidates: [cand({ netEdge: -1 })], posture: degraded })).toBeNull();
    for (const subFloor of [0.02, 0, -0.1]) {
      const subPosture: WarPostureState = { ...POSTURE, minNetEdge: subFloor };
      expect(select({ candidates: [cand({ netEdge: 0.03 })], posture: subPosture })).toBeNull();
      expect(select({ candidates: [cand({ netEdge: 0.05 })], posture: subPosture })).not.toBeNull();
    }
  });

  it('I6 theme hygiene: blank/general/untagged themes rejected, theme normalized on output', () => {
    expect(select({ candidates: [cand({ theme: '' })] })).toBeNull();
    expect(select({ candidates: [cand({ theme: '   ' })] })).toBeNull();
    expect(select({ candidates: [cand({ theme: 'general' })] })).toBeNull();
    expect(select({ candidates: [cand({ theme: 'GENERAL' })] })).toBeNull();
    expect(select({ candidates: [cand({ theme: 'untagged' })] })).toBeNull();
    expect(select({ candidates: [cand({ theme: '  UnTagged  ' })] })).toBeNull();
    // Whitespace/case is normalized but the theme survives.
    const pick = select({ candidates: [cand({ theme: '  WEATHER ' })] });
    expect(pick).not.toBeNull();
    expect(pick!.theme).toBe('weather');
  });

  it('I6 theme hygiene: a missing theme is rejected, not thrown', () => {
    const missing = cand({ theme: undefined as unknown as string });
    expect(() => select({ candidates: [missing] })).not.toThrow();
    expect(select({ candidates: [missing] })).toBeNull();
  });

  it('I7 held-position dedup: trim+lowercase normalization blocks re-entry', () => {
    const open: readonly ExposureNode[] = [{ id: '0xheld', theme: 'weather', sizeUsd: 12 }];
    expect(select({ candidates: [cand({ conditionId: '0xheld' })], openPositions: open })).toBeNull();
    expect(select({ candidates: [cand({ conditionId: ' 0XHELD ' })], openPositions: open })).toBeNull();
    expect(select({ candidates: [cand({ conditionId: '0xother' })], openPositions: open })).not.toBeNull();
  });

  it('I7 held-position dedup: blank conditionId or blank open id never match', () => {
    expect(select({ candidates: [cand({ conditionId: '' })], openPositions: [] })).toBeNull();
    expect(select({ candidates: [cand({ conditionId: '   ' })], openPositions: [] })).toBeNull();
    // A blank open id is filtered out of the open-id set, so it cannot block anything.
    expect(select({ candidates: [cand()], openPositions: [{ id: '   ', theme: 'weather', sizeUsd: 10 }] })).not.toBeNull();
  });

  it('I7 held-position dedup: a malformed open node does not throw', () => {
    const broken = [{ id: undefined as unknown as string, theme: 'weather', sizeUsd: 10 }];
    expect(() => select({ candidates: [cand()], openPositions: broken })).not.toThrow();
    expect(select({ candidates: [cand()], openPositions: broken })).not.toBeNull();
  });

  it('I8 UMA gate: only LOW risk is admitted', () => {
    expect(select({ candidates: [cand({ umaRiskLevel: 'LOW' })] })).not.toBeNull();
    expect(select({ candidates: [cand({ umaRiskLevel: 'MEDIUM' })] })).toBeNull();
    expect(select({ candidates: [cand({ umaRiskLevel: 'HIGH' })] })).toBeNull();
  });

  it('I9 sizing: quarter-Kelly capped at $15 and floored at $10', () => {
    // bankroll 1000 * 0.25 * (0.08 / max(0.05, 1 - 0.5)) = 250 * 0.16 = 40 -> capped to 15.
    expect(select({ candidates: [cand()], bankrollUsd: 1000 })!.sizeUsd).toBe(15);
    // Kelly 200 * 0.25 * (0.08 / 0.5) = 8 < 10 floor -> dropped entirely.
    expect(select({ candidates: [cand()], bankrollUsd: 200 })).toBeNull();
    // Kelly exactly at the floor: 250 * 0.25 * (0.08 / 0.5) with bankroll 250 -> 10.
    expect(select({ candidates: [cand()], bankrollUsd: 250 })!.sizeUsd).toBe(10);
    // Posture stake cap binds below the $15 ceiling.
    expect(select({ candidates: [cand()], posture: { ...POSTURE, maxStakeUsd: 12 } })!.sizeUsd).toBe(12);
    // Denominator floor: entryPrice 0.98 would divide by 0.02, but 0.98 is out of the
    // price band; entryPrice 0.85 divides by max(0.05, 0.15) = 0.15.
    expect(select({ candidates: [cand({ entryPrice: 0.85 })], bankrollUsd: 1000 })!.sizeUsd).toBe(15);
  });

  it('I9 sizing: emitted sizeUsd is always finite and within [10, 15]', () => {
    const pick = select();
    expect(Number.isFinite(pick!.sizeUsd)).toBe(true);
    expect(pick!.sizeUsd).toBeGreaterThanOrEqual(10);
    expect(pick!.sizeUsd).toBeLessThanOrEqual(15);
  });

  it('I10 cluster safety: >=3 same-theme open positions saturate the budget', () => {
    const three: readonly ExposureNode[] = [
      { id: '0xa', theme: 'weather', sizeUsd: 10 },
      { id: '0xb', theme: 'weather', sizeUsd: 10 },
      { id: '0xccc', theme: 'weather', sizeUsd: 10 },
    ];
    expect(select({ candidates: [cand()], openPositions: three })).toBeNull();
    // Two same-theme opens leave room (1 + 2 = 3.0 effective count, at the cap).
    expect(select({ candidates: [cand()], openPositions: three.slice(0, 2) })).not.toBeNull();
  });

  it('I10 cluster safety: macro-cluster contagion across differently-named themes', () => {
    // btc / bitcoin / eth all resolve to the crypto-beta macro cluster (weight 0.75 each).
    const crypto: readonly ExposureNode[] = [
      { id: '0xa', theme: 'btc', sizeUsd: 10 },
      { id: '0xb', theme: 'bitcoin', sizeUsd: 10 },
      { id: '0xccc', theme: 'eth', sizeUsd: 10 },
    ];
    expect(select({ candidates: [cand({ theme: 'sol' })], openPositions: crypto })).toBeNull();
  });

  it('I10 cluster safety: unrelated themes do not block', () => {
    const unrelated: readonly ExposureNode[] = [
      { id: '0xa', theme: 'btc', sizeUsd: 10 },
      { id: '0xb', theme: 'iran-strike', sizeUsd: 10 },
      { id: '0xccc', theme: 'nvidia', sizeUsd: 10 },
    ];
    expect(select({ candidates: [cand()], openPositions: unrelated })).not.toBeNull();
  });

  it('I10 cluster safety: malformed open sizes are treated as zero exposure, not NaN', () => {
    const nanSize: readonly ExposureNode[] = [{ id: '0xa', theme: 'weather', sizeUsd: Number.NaN }];
    expect(select({ candidates: [cand()], openPositions: nanSize })).not.toBeNull();
    const negSize: readonly ExposureNode[] = [{ id: '0xa', theme: 'weather', sizeUsd: -50 }];
    expect(select({ candidates: [cand()], openPositions: negSize })).not.toBeNull();
  });

  it('I11 ranking: shortest hoursToExpiry wins over higher netEdge', () => {
    const pick = select({
      candidates: [
        cand({ conditionId: '0xfar', hoursToExpiry: 20, netEdge: 0.3 }),
        cand({ conditionId: '0xnear', hoursToExpiry: 5, netEdge: 0.08 }),
      ],
    });
    expect(pick!.conditionId).toBe('0xnear');
  });

  it('I11 ranking: equal hoursToExpiry breaks the tie on highest netEdge', () => {
    const pick = select({
      candidates: [
        cand({ conditionId: '0xlow', hoursToExpiry: 10, netEdge: 0.08 }),
        cand({ conditionId: '0xhigh', hoursToExpiry: 10, netEdge: 0.2 }),
      ],
    });
    expect(pick!.conditionId).toBe('0xhigh');
  });

  it('I11 ranking: ineligible candidates never win over eligible ones', () => {
    const pick = select({
      candidates: [
        cand({ conditionId: '0xheld', hoursToExpiry: 2 }), // blocked: already open
        cand({ conditionId: '0xmed', hoursToExpiry: 3, umaRiskLevel: 'MEDIUM' }), // blocked: UMA
        cand({ conditionId: '0xlong', hoursToExpiry: 120 }), // blocked: > 72h
        cand({ conditionId: '0xclean24', hoursToExpiry: 24 }), // eligible
      ],
      openPositions: [{ id: '0xheld', theme: 'weather', sizeUsd: 12 }],
    });
    expect(pick!.conditionId).toBe('0xclean24');
  });

  it('I11 determinism: identical inputs yield deep-equal output', () => {
    const args = {
      candidates: [cand({ conditionId: '0xa', hoursToExpiry: 24 }), cand({ conditionId: '0xb', hoursToExpiry: 12 })],
      openPositions: [] as readonly ExposureNode[],
      posture: POSTURE,
      resolvedBrierCount: 0,
      bankrollUsd: 1000,
    };
    expect(selectCalibrationHoldCandidate(args)).toEqual(selectCalibrationHoldCandidate(args));
    // Shorter expiry wins regardless of input order.
    expect(selectCalibrationHoldCandidate({ ...args, candidates: [...args.candidates].reverse() })!.conditionId).toBe('0xb');
  });

  it('I12 output shape: emitted pick is fully finite and normalized', () => {
    const pick = select({ candidates: [cand({ theme: '  Weather ', conditionId: ' 0XMIXED ' })] });
    expect(pick).not.toBeNull();
    expect(pick!.theme).toBe('weather');
    expect(pick!.conditionId).toBe(' 0XMIXED '); // original id preserved for the ledger
    expect(Number.isFinite(pick!.entryPrice)).toBe(true);
    expect(Number.isFinite(pick!.estProbYes)).toBe(true);
    expect(Number.isFinite(pick!.netEdge)).toBe(true);
    expect(Number.isFinite(pick!.hoursToExpiry)).toBe(true);
    expect(Number.isFinite(pick!.sizeUsd)).toBe(true);
    expect(pick!.side).toBe('YES');
  });

  it('I12 output shape: formatCalibrationHoldLine renders a parseable ledger command', () => {
    const pick = select();
    expect(formatCalibrationHoldLine(null, 0)).toBeNull();
    const line = formatCalibrationHoldLine(pick, 3, 10)!;
    expect(line).toContain('CALIBRATION_HOLD (3/10 resolved Brier)');
    expect(line).toContain('--strategy calibration-hold');
    expect(line).toContain('--prob 0.58');
    expect(line).toContain('--size 15.00');
    // No NaN/null may ever reach the emitted command line.
    expect(line).not.toContain('NaN');
    expect(line).not.toContain('null');
  });

  it('I12 output shape: an empty candidate list yields null, not a throw', () => {
    expect(select({ candidates: [] })).toBeNull();
  });
});