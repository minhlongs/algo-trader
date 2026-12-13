/**
 * poly-calibration-selector.ts — 0-Token Brier Calibration-Hold Candidate Selector (<115 LOC).
 *
 * When settled binary resolutions (`resolved_outcome IN ('YES','NO')`) are below `targetResolvedCount`
 * (default 10), surfaces the best short-dated (<=72h), LOW-UMA, cluster-safe `calibration-hold`
 * candidate ($10-$15, held to binary settlement) in `scout-packet` so real Brier calibration builds quickly.
 */

import { resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import type { WarPostureState } from './poly-binh-phap-types';
import { evaluateClusterExposure, type ExposureNode } from './poly-exposure-graph';

export interface CalibrationCandidate {
  readonly conditionId: string;
  readonly question: string;
  readonly theme: string;
  readonly side: 'YES' | 'NO';
  readonly entryPrice: number;
  readonly estProbYes: number;
  readonly netEdge: number;
  readonly hoursToExpiry: number | null;
  readonly umaRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
}

export interface CalibrationHoldPick {
  readonly conditionId: string;
  readonly question: string;
  readonly theme: string;
  readonly side: 'YES' | 'NO';
  readonly entryPrice: number;
  readonly estProbYes: number;
  readonly netEdge: number;
  readonly hoursToExpiry: number;
  readonly sizeUsd: number;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

export function selectCalibrationHoldCandidate(input: {
  readonly candidates: readonly CalibrationCandidate[];
  readonly openPositions: readonly ExposureNode[];
  readonly posture: WarPostureState;
  readonly resolvedBrierCount: number;
  readonly bankrollUsd?: number;
  readonly maxHoursToExpiry?: number;
  readonly targetResolvedCount?: number;
}): CalibrationHoldPick | null {
  // Fail-closed gate hygiene: a non-finite target/count must NOT silently disable the
  // calibration-target gate (`NaN >= x` is always false), so fall back to the default.
  const target = Number.isFinite(input.targetResolvedCount) ? (input.targetResolvedCount as number) : 10;
  const resolvedCount = Number.isFinite(input.resolvedBrierCount) ? input.resolvedBrierCount : 0;
  if (resolvedCount >= target) return null;
  // A non-finite/negative posture stake is a degraded posture, not a licence to size: halt.
  if (input.posture.mode === 'AN_BINH' || !Number.isFinite(input.posture.maxStakeUsd) || input.posture.maxStakeUsd < 10) return null;

  // Non-finite maxHours would make every `hoursToExpiry > maxHours` comparison false and
  // admit arbitrarily far-dated markets, defeating the short-dated Brier-velocity purpose.
  const maxHours = Number.isFinite(input.maxHoursToExpiry) ? (input.maxHoursToExpiry as number) : 72;
  const bankrollUsd = resolveEffectiveBankrollUsd(input.bankrollUsd);
  const maxStake = Math.min(15, input.posture.maxStakeUsd);
  const openIds = new Set(
    input.openPositions.map((p) => String(p?.id ?? '').trim().toLowerCase()).filter(Boolean),
  );

  const eligible: CalibrationHoldPick[] = [];
  for (const c of input.candidates) {
    const cidNorm = String(c.conditionId ?? '').trim().toLowerCase();
    if (!cidNorm || openIds.has(cidNorm) || c.umaRiskLevel !== 'LOW') continue;
    if (c.hoursToExpiry === null || !Number.isFinite(c.hoursToExpiry) || c.hoursToExpiry <= 1 || c.hoursToExpiry > maxHours) {
      continue;
    }
    if (!Number.isFinite(c.entryPrice) || c.entryPrice < 0.15 || c.entryPrice > 0.85) continue;
    if (!Number.isFinite(c.estProbYes) || c.estProbYes <= 0.01 || c.estProbYes >= 0.99) continue;
    // Non-finite posture.minNetEdge would make the lower bound NaN and silently drop every
    // candidate; fall back to the selector's own floor rather than trusting a degraded posture.
    const minNetEdge = Number.isFinite(input.posture.minNetEdge) ? input.posture.minNetEdge : 0.05;
    if (!Number.isFinite(c.netEdge) || c.netEdge < minNetEdge - 1e-6 || c.netEdge > 0.35) continue;

    const normTheme = String(c.theme ?? '').trim().toLowerCase();
    if (!normTheme || normTheme === 'general' || normTheme === 'untagged') continue;

    const kellyUsd = r2(bankrollUsd * 0.25 * (c.netEdge / Math.max(0.05, 1 - c.entryPrice)));
    if (kellyUsd < 10) continue;
    const sizeUsd = r2(Math.min(maxStake, kellyUsd));
    if (sizeUsd < 10) continue;

    const clusterCheck = evaluateClusterExposure({
      openPositions: input.openPositions,
      candidate: { id: c.conditionId, theme: normTheme, sizeUsd },
      maxEffectiveCount: 3.0,
    });
    if (!clusterCheck.allowed) continue;

    eligible.push({
      conditionId: c.conditionId,
      question: c.question,
      theme: normTheme,
      side: c.side,
      entryPrice: c.entryPrice,
      estProbYes: c.estProbYes,
      netEdge: c.netEdge,
      hoursToExpiry: c.hoursToExpiry,
      sizeUsd,
    });
  }

  if (eligible.length === 0) return null;
  // Prefer shortest time-to-resolution, then highest netEdge
  eligible.sort((a, b) => a.hoursToExpiry - b.hoursToExpiry || b.netEdge - a.netEdge);
  return eligible[0]!;
}

export function formatCalibrationHoldLine(pick: CalibrationHoldPick | null, resolvedBrierCount: number, target = 10): string | null {
  if (!pick) return null;
  return `CALIBRATION_HOLD (${resolvedBrierCount}/${target} resolved Brier): ${pick.conditionId} ${pick.side}@${pick.entryPrice.toFixed(3)} prob=${pick.estProbYes.toFixed(2)} $${pick.sizeUsd.toFixed(2)} (${pick.hoursToExpiry.toFixed(0)}h, LOW-UMA, theme=${pick.theme}) -> poly-ledger add --strategy calibration-hold --prob ${pick.estProbYes.toFixed(2)} --size ${pick.sizeUsd.toFixed(2)} (hold to binary settle)`;
}
