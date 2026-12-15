/**
 * poly-qwen-distill-gate.ts — Hard ROI Kill-Switch & MLX LoRA Readiness Gate for Qwen 4 Distillation.
 *
 * Enforces Kongming 3-pillar discipline:
 *   1. UMA Semantic Auditor: False Positive Rate < 10% on clean settled markets (prevents 73% kill catastrophe).
 *   2. Slow-Horizon Calibrator (>24h): N >= 100 unique settled markets, Brier(distilled) < Brier(market), CLV >= +30 bps.
 *   3. MLX LoRA Dataset Readiness: hard-blocked until >= 300 unique event_id-deduped settled markets exist.
 *   4. Fail-closed on NaN / non-finite metrics.
 */

export const MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS = 300;
export const UMA_AUDITOR_MAX_FPR = 0.10;
export const SLOW_HORIZON_MIN_SETTLED = 100;
export const SLOW_HORIZON_MIN_CLV_BPS = 30;

export interface QwenDistillRoiInput {
  /** Number of clean settled markets audited by UMA Semantic Cache. */
  readonly umaCleanSettledAudited: number;
  /** Number of clean settled markets wrongly vetoed as TRAP_MISMATCH. */
  readonly umaFalsePositives: number;
  /** Number of real UMA/cross-venue traps caught that regex missed. */
  readonly umaTrueTrapsCaught: number;
  /** Unique settled slow-horizon (>24h) markets evaluated by distilled Qwen 4. */
  readonly slowHorizonSettledN: number;
  readonly slowHorizonDistilledBrier: number | null;
  readonly slowHorizonMarketBrier: number | null;
  readonly slowHorizonMeanClvBps: number | null;
  /** Total unique event_id-deduped settled markets in ledger (for MLX LoRA readiness). */
  readonly totalUniqueSettledEvents: number;
}

export type QwenBranchVerdict = 'KEEP_ACTIVE' | 'COLLECTING' | 'KILL_DISABLE';

export interface QwenDistillRoiReport {
  readonly umaAuditorVerdict: QwenBranchVerdict;
  readonly umaFalsePositiveRate: number | null;
  readonly slowHorizonVerdict: QwenBranchVerdict;
  readonly readyForMlxLora: boolean;
  readonly settledNeededForMlxLora: number;
  readonly failedChecks: string[];
}

export function evaluateQwenDistillRoiGate(input: QwenDistillRoiInput): QwenDistillRoiReport {
  const failedChecks: string[] = [];

  const cleanN = Number.isFinite(input.umaCleanSettledAudited) ? Math.max(0, Math.floor(input.umaCleanSettledAudited)) : 0;
  const fpValid = Number.isFinite(input.umaFalsePositives) && input.umaFalsePositives >= 0;
  const fpN = fpValid ? Math.floor(input.umaFalsePositives) : null;
  const tpN = Number.isFinite(input.umaTrueTrapsCaught) ? Math.max(0, Math.floor(input.umaTrueTrapsCaught)) : 0;
  const umaFalsePositiveRate = cleanN > 0 && fpN !== null ? Number((fpN / cleanN).toFixed(4)) : null;

  let umaAuditorVerdict: QwenBranchVerdict = 'COLLECTING';
  if (cleanN >= 30) {
    if (umaFalsePositiveRate === null || !(umaFalsePositiveRate < UMA_AUDITOR_MAX_FPR)) {
      umaAuditorVerdict = 'KILL_DISABLE';
      failedChecks.push(`umaFpr=${umaFalsePositiveRate ?? 'NaN'}>=${UMA_AUDITOR_MAX_FPR}`);
    } else if (tpN >= 1) {
      umaAuditorVerdict = 'KEEP_ACTIVE';
    } else {
      umaAuditorVerdict = 'COLLECTING';
      failedChecks.push('umaTrueTrapsCaught=0');
    }
  } else {
    failedChecks.push(`umaCleanAudited=${cleanN}<30`);
  }

  const slowN = Number.isFinite(input.slowHorizonSettledN) ? Math.max(0, Math.floor(input.slowHorizonSettledN)) : 0;
  const dBrier = input.slowHorizonDistilledBrier;
  const mBrier = input.slowHorizonMarketBrier;
  const clv = input.slowHorizonMeanClvBps;

  let slowHorizonVerdict: QwenBranchVerdict = 'COLLECTING';
  if (slowN >= SLOW_HORIZON_MIN_SETTLED) {
    const brierBetter =
      typeof dBrier === 'number' &&
      typeof mBrier === 'number' &&
      Number.isFinite(dBrier) &&
      Number.isFinite(mBrier) &&
      dBrier < mBrier;
    const clvPasses = typeof clv === 'number' && Number.isFinite(clv) && clv >= SLOW_HORIZON_MIN_CLV_BPS;
    if (brierBetter && clvPasses) {
      slowHorizonVerdict = 'KEEP_ACTIVE';
    } else {
      slowHorizonVerdict = 'KILL_DISABLE';
      if (!brierBetter) failedChecks.push(`slowBrier=${dBrier ?? 'NaN'}>=market(${mBrier ?? 'NaN'})`);
      if (!clvPasses) failedChecks.push(`slowClvBps=${clv ?? 'NaN'}<${SLOW_HORIZON_MIN_CLV_BPS}`);
    }
  } else {
    failedChecks.push(`slowHorizonSettledN=${slowN}<${SLOW_HORIZON_MIN_SETTLED}`);
  }

  const uniqueEvents = Number.isFinite(input.totalUniqueSettledEvents)
    ? Math.max(0, Math.floor(input.totalUniqueSettledEvents))
    : 0;
  const readyForMlxLora = uniqueEvents >= MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS;
  const settledNeededForMlxLora = Math.max(0, MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS - uniqueEvents);

  return {
    umaAuditorVerdict,
    umaFalsePositiveRate,
    slowHorizonVerdict,
    readyForMlxLora,
    settledNeededForMlxLora,
    failedChecks,
  };
}

/**
 * Empirical probability shrinkage for pre-LoRA phase (N < 300):
 * shrinks raw Qwen 4 probability toward market implied mid to suppress zero-shot overconfidence.
 */
export function shrinkQwenProbabilityTowardMarket(
  rawProb: number,
  marketMid: number,
  shrinkageAlpha = 0.35,
): number {
  if (!Number.isFinite(marketMid) || marketMid <= 0.01 || marketMid >= 0.99) return 0.5;
  if (!Number.isFinite(rawProb) || rawProb <= 0.01 || rawProb >= 0.99) return marketMid;
  const alpha = Number.isFinite(shrinkageAlpha) ? Math.min(1, Math.max(0, shrinkageAlpha)) : 0.35;
  const blended = marketMid + alpha * (rawProb - marketMid);
  return Math.min(0.99, Math.max(0.01, Math.round(blended * 10_000) / 10_000));
}
