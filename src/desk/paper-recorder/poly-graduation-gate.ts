/**
 * poly-graduation-gate.ts — 7/7 Institutional Graduation Gate Evaluator (Clean Epoch).
 *
 * Fail-closed statistical gate separating Paper Mode from Live CLOB Canary deployment.
 * All 7 gates MUST pass on active resolved trades created on or after `cleanEpochSinceMs`:
 *   1. Sample size: N >= 50 resolved active trades
 *   2. Arm diversity: >= 2 distinct anchor arms represented
 *   3. Absolute Brier: <= 0.18
 *   4. Brier Skill Score (vs market mid): > +0.03
 *   5. Avg CLV: > +50 bps
 *   6. Net ROI: >= +3.0% of starting bankroll
 *   7. Max Drawdown: <= 10.0% of peak equity
 */

import { computeBrierCalibration, type BrierObservation } from './poly-brier-calibration';
import { DEFAULT_ANCHOR_ACTIVE_ARMS } from './poly-quant-daemon-maker-router';

export interface GraduationTradeInput {
  readonly market_id?: string | null;
  readonly size_usd?: number | null;
  readonly mode?: string | null;
  readonly status?: string | null;
  readonly strategy?: string | null;
  readonly created_at?: number | null;
  readonly closed_at?: number | null;
  readonly pnl?: number | null;
  readonly clv_bps?: number | null;
  readonly est_prob?: number | null;
  readonly entry_price?: number | null;
  readonly side?: string | null;
  readonly resolved_outcome?: number | string | null;
}

export interface GraduationGateItem {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly observed: string;
  readonly target: string;
}

export interface GraduationEvaluation {
  readonly passed: boolean;
  readonly passedCount: number;
  readonly totalGates: number;
  readonly cleanEpochSinceMs: number;
  readonly resolvedN: number;
  readonly distinctAnchorArms: number;
  readonly brier: number | null;
  readonly brierSkillScore: number | null;
  readonly avgClvBps: number | null;
  readonly realizedPnlUsd: number;
  readonly roiPct: number;
  readonly maxDrawdownPct: number;
  readonly gates: readonly GraduationGateItem[];
}

export interface GraduationThresholds {
  readonly minResolvedN?: number;
  readonly minDistinctAnchorArms?: number;
  readonly maxBrier?: number;
  readonly minBrierSkillScore?: number;
  readonly minAvgClvBps?: number;
  readonly minRoiPct?: number;
  readonly maxDrawdownPct?: number;
  readonly startingBankrollUsd?: number;
  readonly cleanEpochSinceMs?: number;
}

const ANCHOR_SET = new Set<string>(DEFAULT_ANCHOR_ACTIVE_ARMS);

function parseOutcomeBinary(raw: unknown): 0 | 1 | null {
  if (raw === 1 || raw === '1' || raw === 'YES' || raw === 'yes') return 1;
  if (raw === 0 || raw === '0' || raw === 'NO' || raw === 'no') return 0;
  return null;
}

/** Computes chronological max peak-to-trough drawdown % across closed active trades. */
function computeMaxDrawdownPct(closedTrades: readonly GraduationTradeInput[], startingBankrollUsd: number): number {
  const ordered = [...closedTrades].sort(
    (a, b) => Number(a.closed_at ?? a.created_at ?? 0) - Number(b.closed_at ?? b.created_at ?? 0),
  );
  let equity = startingBankrollUsd;
  let peak = startingBankrollUsd;
  let maxDdPct = 0;
  for (const t of ordered) {
    const pnl = Number(t.pnl ?? 0);
    if (!Number.isFinite(pnl)) continue;
    equity += pnl;
    if (equity > peak) peak = equity;
    if (peak > 0) {
      const ddPct = ((peak - equity) / peak) * 100;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
    }
  }
  return Math.round(maxDdPct * 100) / 100;
}

/** Evaluates all 7 institutional graduation gates over Clean Epoch active resolved trades. */
export function evaluateGraduationGates(
  trades: readonly GraduationTradeInput[],
  opts: GraduationThresholds = {},
): GraduationEvaluation {
  const minResolvedN = opts.minResolvedN ?? 50;
  const minDistinctAnchorArms = opts.minDistinctAnchorArms ?? 2;
  const maxBrier = opts.maxBrier ?? 0.18;
  const minBrierSkillScore = opts.minBrierSkillScore ?? 0.03;
  const minAvgClvBps = opts.minAvgClvBps ?? 50;
  const minRoiPct = opts.minRoiPct ?? 3.0;
  const maxDrawdownPctLimit = opts.maxDrawdownPct ?? 10.0;
  const startingBankrollUsd = Math.max(100, opts.startingBankrollUsd ?? 1000);
  const cleanEpochSinceMs = Math.max(0, opts.cleanEpochSinceMs ?? 0);

  const epochActive = trades.filter((t) => {
    const mode = String(t.mode ?? 'active').trim().toLowerCase();
    const createdAt = Number(t.created_at ?? 0);
    return mode === 'active' && Number.isFinite(createdAt) && createdAt >= cleanEpochSinceMs;
  });

  const resolved = epochActive.filter((t) => parseOutcomeBinary(t.resolved_outcome) !== null);
  const closed = epochActive.filter((t) => String(t.status ?? '').toLowerCase() === 'closed');

  const anchorArmsSeen = new Set<string>();
  const brierObs: BrierObservation[] = [];
  const clvVals: number[] = [];

  // Deduplicate resolved trades by distinct market_id (stake-weighted Brier per market)
  // so stacking N copies on 1 market cannot inflate G1_SAMPLE_SIZE or distort Brier/BSS.
  const resolvedByMarket = new Map<
    string,
    {
      outcome: 0 | 1;
      probWeightedSum: number;
      probWeight: number;
      mktWeightedSum: number;
      mktWeight: number;
    }
  >();

  for (let idx = 0; idx < resolved.length; idx++) {
    const t = resolved[idx]!;
    const arm = String(t.strategy ?? '').trim().toLowerCase();
    if (ANCHOR_SET.has(arm)) anchorArmsSeen.add(arm);

    const outcome = parseOutcomeBinary(t.resolved_outcome);
    if (outcome === null) continue;
    const marketKey =
      typeof t.market_id === 'string' && t.market_id.trim().length > 0
        ? t.market_id.trim().toLowerCase()
        : `__row_${idx}`;
    const stake = Number(t.size_usd);
    const w = Number.isFinite(stake) && stake > 0 ? stake : 1;

    let bucket = resolvedByMarket.get(marketKey);
    if (!bucket) {
      bucket = { outcome, probWeightedSum: 0, probWeight: 0, mktWeightedSum: 0, mktWeight: 0 };
      resolvedByMarket.set(marketKey, bucket);
    }

    const est = Number(t.est_prob);
    if (Number.isFinite(est) && est > 0 && est < 1) {
      bucket.probWeightedSum += est * w;
      bucket.probWeight += w;
    }
    const ep = Number(t.entry_price);
    const side = String(t.side ?? 'YES').toUpperCase();
    const marketYes = Number.isFinite(ep) && ep > 0 && ep < 1 ? (side === 'YES' ? ep : 1 - ep) : null;
    if (marketYes !== null) {
      bucket.mktWeightedSum += marketYes * w;
      bucket.mktWeight += w;
    }
  }

  for (const bucket of resolvedByMarket.values()) {
    if (bucket.probWeight > 0) {
      const prob = bucket.probWeightedSum / bucket.probWeight;
      const marketProb = bucket.mktWeight > 0 ? bucket.mktWeightedSum / bucket.mktWeight : null;
      brierObs.push({ prob, outcome: bucket.outcome, marketProb });
    }
  }
  const distinctResolvedN = resolvedByMarket.size;

  for (const t of closed) {
    const clv = Number(t.clv_bps);
    if (t.clv_bps !== null && t.clv_bps !== undefined && Number.isFinite(clv)) {
      clvVals.push(clv);
    }
  }

  const cal = computeBrierCalibration(brierObs);
  const brier = cal.brier;
  const brierSkillScore = cal.decomposition?.skillScore ?? null;
  const avgClvBps = clvVals.length > 0 ? Math.round(clvVals.reduce((a, b) => a + b, 0) / clvVals.length) : null;
  const realizedPnlUsd = Math.round(closed.reduce((s, t) => s + (Number.isFinite(Number(t.pnl)) ? Number(t.pnl) : 0), 0) * 100) / 100;
  const roiPct = Math.round((realizedPnlUsd / startingBankrollUsd) * 10_000) / 100;
  const maxDrawdownPct = computeMaxDrawdownPct(closed, startingBankrollUsd);

  const gates: GraduationGateItem[] = [
    {
      id: 'G1_SAMPLE_SIZE',
      label: 'Resolved N',
      passed: distinctResolvedN >= minResolvedN,
      observed: `${distinctResolvedN}`,
      target: `>= ${minResolvedN}`,
    },
    {
      id: 'G2_ARM_DIVERSITY',
      label: 'Anchor Arms',
      passed: anchorArmsSeen.size >= minDistinctAnchorArms,
      observed: `${anchorArmsSeen.size}`,
      target: `>= ${minDistinctAnchorArms}`,
    },
    {
      id: 'G3_BRIER_ABSOLUTE',
      label: 'Brier',
      passed: brier !== null && brier <= maxBrier,
      observed: brier !== null ? brier.toFixed(3) : 'n/a',
      target: `<= ${maxBrier.toFixed(2)}`,
    },
    {
      id: 'G4_BRIER_SKILL',
      label: 'Brier Skill',
      passed: brierSkillScore !== null && brierSkillScore > minBrierSkillScore,
      observed: brierSkillScore !== null ? `${brierSkillScore >= 0 ? '+' : ''}${brierSkillScore.toFixed(3)}` : 'n/a',
      target: `> +${minBrierSkillScore.toFixed(2)}`,
    },
    {
      id: 'G5_CLV_POSITIVE',
      label: 'Avg CLV',
      passed: avgClvBps !== null && avgClvBps > minAvgClvBps,
      observed: avgClvBps !== null ? `${avgClvBps >= 0 ? '+' : ''}${avgClvBps}bp` : 'n/a',
      target: `> +${minAvgClvBps}bp`,
    },
    {
      id: 'G6_NET_ROI',
      label: 'Net ROI',
      passed: roiPct >= minRoiPct,
      observed: `${roiPct >= 0 ? '+' : ''}${roiPct.toFixed(1)}%`,
      target: `>= +${minRoiPct.toFixed(1)}%`,
    },
    {
      id: 'G7_MAX_DRAWDOWN',
      label: 'Max DD',
      passed: maxDrawdownPct <= maxDrawdownPctLimit,
      observed: `${maxDrawdownPct.toFixed(1)}%`,
      target: `<= ${maxDrawdownPctLimit.toFixed(1)}%`,
    },
  ];

  const passedCount = gates.filter((g) => g.passed).length;
  return {
    passed: passedCount === gates.length,
    passedCount,
    totalGates: gates.length,
    cleanEpochSinceMs,
    resolvedN: distinctResolvedN,
    distinctAnchorArms: anchorArmsSeen.size,
    brier,
    brierSkillScore,
    avgClvBps,
    realizedPnlUsd,
    roiPct,
    maxDrawdownPct,
    gates,
  };
}
