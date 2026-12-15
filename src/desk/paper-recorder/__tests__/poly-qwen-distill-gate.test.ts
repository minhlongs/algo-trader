import { describe, expect, it } from 'vitest';
import {
  evaluateQwenDistillRoiGate,
  MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS,
  shrinkQwenProbabilityTowardMarket,
} from '../poly-qwen-distill-gate';

describe('Qwen 4 Distillation ROI Kill-Switch & MLX LoRA Readiness Gate', () => {
  it('passes KEEP_ACTIVE when UMA FPR < 10%, Slow-Horizon beats market Brier with CLV >= +30bps, and >= 300 settled events unlock MLX LoRA', () => {
    const res = evaluateQwenDistillRoiGate({
      umaCleanSettledAudited: 50,
      umaFalsePositives: 3, // 6% < 10%
      umaTrueTrapsCaught: 2,
      slowHorizonSettledN: 120,
      slowHorizonDistilledBrier: 0.145,
      slowHorizonMarketBrier: 0.162,
      slowHorizonMeanClvBps: 42,
      totalUniqueSettledEvents: 320,
    });
    expect(res.umaAuditorVerdict).toBe('KEEP_ACTIVE');
    expect(res.umaFalsePositiveRate).toBe(0.06);
    expect(res.slowHorizonVerdict).toBe('KEEP_ACTIVE');
    expect(res.readyForMlxLora).toBe(true);
    expect(res.settledNeededForMlxLora).toBe(0);
    expect(res.failedChecks).toEqual([]);
  });

  it('triggers KILL_DISABLE when UMA FPR >= 10% or Slow-Horizon fails Brier/CLV or NaN leaks', () => {
    const killed = evaluateQwenDistillRoiGate({
      umaCleanSettledAudited: 40,
      umaFalsePositives: 5, // 12.5% >= 10%
      umaTrueTrapsCaught: 3,
      slowHorizonSettledN: 105,
      slowHorizonDistilledBrier: 0.19,
      slowHorizonMarketBrier: 0.17,
      slowHorizonMeanClvBps: 12,
      totalUniqueSettledEvents: 120,
    });
    expect(killed.umaAuditorVerdict).toBe('KILL_DISABLE');
    expect(killed.slowHorizonVerdict).toBe('KILL_DISABLE');
    expect(killed.readyForMlxLora).toBe(false);
    expect(killed.settledNeededForMlxLora).toBe(MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS - 120);

    // NaN must fail closed to KILL_DISABLE on BOTH UMA FPR and Slow-Horizon Brier
    const nanCase = evaluateQwenDistillRoiGate({
      umaCleanSettledAudited: 40,
      umaFalsePositives: Number.NaN,
      umaTrueTrapsCaught: 1,
      slowHorizonSettledN: 105,
      slowHorizonDistilledBrier: Number.NaN,
      slowHorizonMarketBrier: 0.17,
      slowHorizonMeanClvBps: 50,
      totalUniqueSettledEvents: 50,
    });
    expect(nanCase.umaAuditorVerdict).toBe('KILL_DISABLE');
    expect(nanCase.slowHorizonVerdict).toBe('KILL_DISABLE');
  });

  it('shrinks zero-shot Qwen probability toward market mid during pre-LoRA phase (N < 300)', () => {
    expect(shrinkQwenProbabilityTowardMarket(0.90, 0.60, 0.35)).toBeCloseTo(0.705, 3);
    expect(shrinkQwenProbabilityTowardMarket(Number.NaN, 0.62, 0.35)).toBe(0.62);
  });
});
