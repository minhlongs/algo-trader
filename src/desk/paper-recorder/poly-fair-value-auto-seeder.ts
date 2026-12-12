/**
 * poly-fair-value-auto-seeder.ts — 0-Token Quantitative Fair-Value Auto-Seeder (<200 LOC).
 *
 * Deterministically arms/refreshes LOW-UMA fair-value targets from equivalence-verified
 * Kalshi mids, short-dated calibration-hold picks, and NegRisk pairs. Never overwrites
 * unexpired Qwen/manual or higher-confidence calibrations; freezes on AN_BINH.
 */

import type { FairValueRow, SqlitePaperStore } from './sqlite-paper-store';
import type { WarPostureState } from './poly-binh-phap-types';
import type { ExposureNode } from './poly-exposure-graph';
import type { CalibrationHoldPick } from './poly-calibration-selector';
import type { KyChinhProposal } from './poly-ky-chinh-subgraph';

export interface AutoSeedCandidate {
  readonly conditionId: string;
  readonly question: string;
  readonly theme: string;
  readonly yesTokenId?: string;
  readonly noTokenId?: string;
  readonly polyYesMid: number | null;
  readonly umaRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly hoursToExpiry: number | null;
  readonly kalshiYesMid?: number | null;
  readonly kalshiObservedAtMs?: number | null;
  readonly kalshiTicker?: string | null;
  readonly kalshiEquivalencePassed?: boolean;
  readonly weatherModelProbYes?: number | null;
  readonly weatherLabel?: string | null;
}

export interface AutoSeedSummary {
  readonly armedCount: number;
  readonly skippedFreshCount: number;
  readonly skippedGuardCount: number;
  readonly ttlMin: number;
  readonly armedRows: readonly FairValueRow[];
}

const MAX_PLAUSIBLE_EDGE = 0.25;
const MAX_FUTURE_SKEW_MS = 30_000;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const isValidProb = (p: number | null | undefined): p is number =>
  typeof p === 'number' && Number.isFinite(p) && p > 0.05 && p < 0.95;

interface SeedProposal {
  readonly cid: string;
  readonly fairProbYes: number;
  readonly confidence: number;
  readonly strategyArm: string;
  readonly thesis: string;
}

export function autoSeedFairValues(
  store: SqlitePaperStore,
  input: {
    readonly candidates: readonly AutoSeedCandidate[];
    readonly calibPick: CalibrationHoldPick | null;
    readonly kyChinhProposals: readonly KyChinhProposal[];
    readonly openPositions: readonly ExposureNode[];
    readonly posture: WarPostureState;
    readonly nowMs?: number;
    readonly ttlMin?: number;
    readonly maxAutoArms?: number;
    readonly kalshiMaxAgeMs?: number;
  },
): AutoSeedSummary {
  const ttlMin = typeof input.ttlMin === 'number' && Number.isFinite(input.ttlMin) && input.ttlMin > 0 ? input.ttlMin : 45;
  if (input.posture.mode === 'AN_BINH') {
    return { armedCount: 0, skippedFreshCount: 0, skippedGuardCount: 0, ttlMin, armedRows: [] };
  }

  const nowMs = input.nowMs ?? Date.now();
  const maxAutoArms =
    typeof input.maxAutoArms === 'number' && Number.isFinite(input.maxAutoArms) && input.maxAutoArms >= 0
      ? Math.floor(input.maxAutoArms)
      : 6;
  const kalshiMaxAgeMs =
    typeof input.kalshiMaxAgeMs === 'number' && Number.isFinite(input.kalshiMaxAgeMs) && input.kalshiMaxAgeMs > 0
      ? input.kalshiMaxAgeMs
      : 10 * 60_000;
  const openIds = new Set(input.openPositions.map((p) => p.id.trim().toLowerCase()).filter(Boolean));
  let skippedGuardCount = 0;

  const candidateById = new Map<string, AutoSeedCandidate>();
  for (const c of input.candidates) {
    const cid = c.conditionId.trim().toLowerCase();
    const validMid = c.polyYesMid !== null && Number.isFinite(c.polyYesMid) && c.polyYesMid > 0.03 && c.polyYesMid < 0.97;
    if (!cid || openIds.has(cid) || c.umaRiskLevel !== 'LOW' || !c.yesTokenId || !c.noTokenId || !validMid) {
      skippedGuardCount++;
      continue;
    }
    const prev = candidateById.get(cid);
    candidateById.set(cid, prev ? {
      ...c,
      kalshiYesMid: c.kalshiYesMid ?? prev.kalshiYesMid,
      kalshiObservedAtMs: c.kalshiObservedAtMs ?? prev.kalshiObservedAtMs,
      kalshiTicker: c.kalshiTicker ?? prev.kalshiTicker,
      kalshiEquivalencePassed: c.kalshiEquivalencePassed || prev.kalshiEquivalencePassed,
      weatherModelProbYes: c.weatherModelProbYes ?? prev.weatherModelProbYes,
      weatherLabel: c.weatherLabel ?? prev.weatherLabel,
    } : c);
  }

  const proposals: SeedProposal[] = [];
  const seen = new Set<string>();
  const pushOnce = (p: SeedProposal): void => {
    const key = p.cid.trim().toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      proposals.push(p);
    }
  };

  // Tier 1: Equivalence-verified fresh Cross-Venue Kalshi Mid
  for (const [cid, c] of candidateById.entries()) {
    if (c.kalshiEquivalencePassed !== true || !isValidProb(c.kalshiYesMid)) continue;
    if (typeof c.kalshiObservedAtMs !== 'number' || !Number.isFinite(c.kalshiObservedAtMs)) continue;
    const ageMs = nowMs - c.kalshiObservedAtMs;
    if (ageMs > kalshiMaxAgeMs || ageMs < -MAX_FUTURE_SKEW_MS) continue;
    const diff = Math.abs(c.kalshiYesMid - c.polyYesMid!);
    if (diff < 0.02 || diff > MAX_PLAUSIBLE_EDGE) continue;
    pushOnce({
      cid,
      fairProbYes: r4(c.kalshiYesMid),
      confidence: 0.72,
      strategyArm: 'cross-venue-price-transfer',
      thesis: `Auto-seed Kalshi cross-venue mid (${c.kalshiTicker || 'KX'}=${c.kalshiYesMid.toFixed(3)} vs poly=${c.polyYesMid!.toFixed(3)})`,
    });
  }

  // Tier 1.5: Objective METAR/Ensemble Weather Oracle (daily ICAO settlement)
  for (const [cid, c] of candidateById.entries()) {
    if (!isValidProb(c.weatherModelProbYes)) continue;
    const diff = Math.abs(c.weatherModelProbYes - c.polyYesMid!);
    if (diff < 0.05 || diff > MAX_PLAUSIBLE_EDGE) continue;
    pushOnce({
      cid,
      fairProbYes: r4(c.weatherModelProbYes),
      confidence: 0.7,
      strategyArm: 'calibration-hold',
      thesis: `Auto-seed METAR weather oracle (${c.weatherLabel || c.theme}, model=${c.weatherModelProbYes.toFixed(3)} vs poly=${c.polyYesMid!.toFixed(3)})`,
    });
  }

  // Tier 2: NegRisk Structural Pair Legs (conf 0.68 > calibration-hold 0.65)
  for (const prop of input.kyChinhProposals) {
    if (prop.kind !== 'NEGRISK_PAIR') continue;
    for (const leg of prop.legs) {
      const cid = leg.marketId.trim().toLowerCase();
      const c = candidateById.get(cid);
      if (!c || !isValidProb(leg.estProbYes) || Math.abs(leg.estProbYes - c.polyYesMid!) > MAX_PLAUSIBLE_EDGE) continue;
      pushOnce({
        cid,
        fairProbYes: r4(leg.estProbYes),
        confidence: 0.68,
        strategyArm: 'negrisk-structural-arb',
        thesis: `Auto-seed NegRisk structural pair (${leg.role}, edge=${(leg.netEdge * 100).toFixed(1)}%)`,
      });
    }
  }

  // Tier 3: Short-dated Calibration-Hold Pick (<=72h, LOW-UMA, model-backed only)
  if (input.calibPick) {
    const cid = input.calibPick.conditionId.trim().toLowerCase();
    const c = candidateById.get(cid);
    if (c && isValidProb(input.calibPick.estProbYes) && Math.abs(input.calibPick.estProbYes - c.polyYesMid!) <= MAX_PLAUSIBLE_EDGE) {
      pushOnce({
        cid,
        fairProbYes: r4(input.calibPick.estProbYes),
        confidence: 0.65,
        strategyArm: 'calibration-hold',
        thesis: `Auto-seed calibration-hold (${input.calibPick.hoursToExpiry.toFixed(0)}h, LOW-UMA, Brier velocity)`,
      });
    }
  }

  const armedRows: FairValueRow[] = [];
  let skippedFreshCount = 0;

  for (const p of proposals) {
    if (armedRows.length >= maxAutoArms) break;
    const c = candidateById.get(p.cid)!;
    const trimmedCid = c.conditionId.trim();
    const existing = store.getFairValue(trimmedCid);
    const isProtectedUnexpired =
      existing !== null &&
      existing.expires_at > nowMs &&
      (!existing.thesis.startsWith('Auto-seed ') || existing.confidence > p.confidence);
    if (isProtectedUnexpired) {
      skippedFreshCount++;
      continue;
    }
    const row: FairValueRow = {
      condition_id: existing?.condition_id ?? trimmedCid,
      question: c.question,
      yes_token_id: c.yesTokenId!,
      no_token_id: c.noTokenId!,
      fair_prob_yes: p.fairProbYes,
      confidence: p.confidence,
      strategy_arm: p.strategyArm,
      theme: c.theme.trim().toLowerCase() || 'general',
      thesis: p.thesis,
      calibrated_mid: r4(c.polyYesMid!),
      updated_at: nowMs,
      expires_at: nowMs + ttlMin * 60_000,
    };
    store.upsertFairValue(row);
    armedRows.push(row);
  }

  return { armedCount: armedRows.length, skippedFreshCount, skippedGuardCount, ttlMin, armedRows };
}

export function formatAutoSeedLine(summary: AutoSeedSummary): string | null {
  if (summary.armedCount === 0 && summary.skippedFreshCount === 0) return null;
  const arms = summary.armedRows.map((r) => `${r.condition_id.slice(0, 10)}(${r.strategy_arm})`).join(', ');
  return `FAIR_VALUE_AUTO_SEED: armed=${summary.armedCount} skippedFresh=${summary.skippedFreshCount} (TTL ${summary.ttlMin}m)${arms ? ` [${arms}]` : ''}`;
}
