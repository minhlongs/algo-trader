/**
 * Connected Offline Research Pipeline:
 *   L2 WAL (CRC32C) -> Deterministic Replay -> Queue-Aware Maker & NegRisk Sim
 *   -> Stage 3 Anchored Walk-Forward / Sensitivity / Stress -> IC Evidence Loader.
 *
 * Fail-closed provenance invariant:
 * - `SYNTHETIC_ONLY` runs always emit `qualifyingMakerFills = 0` so synthetic
 *   fixtures can never satisfy empirical IC gates.
 */

import {
  CANCEL_LATENCY_MEDIAN_MS,
  CANCEL_VOLUME_FRACTION_MIN,
  createSeededRandom,
} from '../queue-aware-fill-simulator';
import { computeDeflatedSharpeRatio, stationaryBlockBootstrapCI } from '../quant-stress-and-bootstrap';
import type { ReplayedBookStep } from './l2-replay';
import {
  readPolyBookWalDirectory,
  type PolyBookContinuityReport,
  type PolyBookWalBridgeOptions,
} from './poly-book-wal-bridge';

export type ReplayEvidenceProvenance = 'SYNTHETIC_ONLY' | 'EMPIRICAL_VERIFIED';

export interface Stage3WalkForwardReport {
  readonly trainCount: number;
  readonly calibrationCount: number;
  readonly testCount: number;
  readonly baseNetPnlPusd: number;
  readonly sensitivityPlus20NetPnlPusd: number;
  readonly sensitivityMinus20NetPnlPusd: number;
  readonly stress15xCostCancelNetPnlPusd: number;
  readonly rewardHaircut50NetPnlPusd: number;
  readonly bootstrapCiLowerPusd: number;
  readonly deflatedSharpe: number;
  readonly deflatedSharpeProb: number;
}

export interface ConnectedReplayPipelineSummary {
  readonly provenance: ReplayEvidenceProvenance;
  readonly stepsReplayed: number;
  readonly simulatedMakerFills: number;
  readonly simulatedNegRiskRebalances: number;
  /** Strictly 0 unless provenance === 'EMPIRICAL_VERIFIED' and continuity has 0 corrupt frames. */
  readonly qualifyingMakerFills: number;
  readonly continuity: PolyBookContinuityReport;
  readonly walkForward: Stage3WalkForwardReport;
}

export interface ConnectedReplayPipelineOptions {
  readonly provenance?: ReplayEvidenceProvenance;
  readonly seed?: number;
  readonly walOptions?: PolyBookWalBridgeOptions;
}

function bestBidPrice(levels: readonly { price: string }[]): number {
  let best = Number.NEGATIVE_INFINITY;
  for (const lvl of levels) {
    const p = Number(lvl.price);
    if (Number.isFinite(p) && p > best) best = p;
  }
  return Number.isFinite(best) ? best : Number.NaN;
}

function bestAskPrice(levels: readonly { price: string }[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const lvl of levels) {
    const p = Number(lvl.price);
    if (Number.isFinite(p) && p < best) best = p;
  }
  return Number.isFinite(best) ? best : Number.NaN;
}

function simulateStepPnls(
  steps: readonly ReplayedBookStep[],
  spreadScale: number,
  costMultiplier: number,
  rewardMultiplier: number,
  seed: number,
): { pnls: number[]; makerFills: number; negRiskRebalances: number } {
  const rng = createSeededRandom(seed);
  const pnls: number[] = [];
  let makerFills = 0;
  let negRiskRebalances = 0;

  for (const step of steps) {
    const bestBid = bestBidPrice(step.bids);
    const bestAsk = bestAskPrice(step.asks);
    if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestAsk <= bestBid) continue;

    const mid = (bestBid + bestAsk) / 2;
    const spread = (bestAsk - bestBid) * spreadScale;
    const queueFactor = 1 - CANCEL_VOLUME_FRACTION_MIN;
    const cancelPenalty = (CANCEL_LATENCY_MEDIAN_MS / 1000) * 0.002 * costMultiplier;
    const takerFeeProxy = 0.02 * mid * (1 - mid) * 0.1 * costMultiplier;
    const reward = 0.0015 * rewardMultiplier;

    if (rng() <= queueFactor) {
      makerFills += 1;
      pnls.push(Number((spread * 0.5 + reward - cancelPenalty - takerFeeProxy).toFixed(6)));
    }
    if (step.bids.length >= 2 && step.asks.length >= 2 && bestBid + (1 - bestAsk) < 0.995) {
      negRiskRebalances += 1;
    }
  }
  return { pnls, makerFills, negRiskRebalances };
}

export function evaluateReplayedStepsPipeline(
  steps: readonly ReplayedBookStep[],
  continuity: PolyBookContinuityReport,
  options: ConnectedReplayPipelineOptions = {},
): ConnectedReplayPipelineSummary {
  const provenance: ReplayEvidenceProvenance = options.provenance ?? 'SYNTHETIC_ONLY';
  const seed = options.seed ?? 42;

  // Enforce chronological order before 60% train / 20% calibration / 20% test split (zero look-ahead)
  const ordered = [...steps].sort((a, b) => a.t - b.t);
  const n = ordered.length;
  const trainEnd = Math.floor(n * 0.6);
  const calEnd = Math.floor(n * 0.8);
  const testSteps = ordered.slice(calEnd);
  const evalSteps = testSteps.length > 0 ? testSteps : ordered;

  const base = simulateStepPnls(evalSteps, 1.0, 1.0, 1.0, seed);
  const plus20 = simulateStepPnls(evalSteps, 1.2, 1.0, 1.0, seed);
  const minus20 = simulateStepPnls(evalSteps, 0.8, 1.0, 1.0, seed);
  const stress15x = simulateStepPnls(evalSteps, 1.0, 1.5, 1.0, seed);
  const haircut50 = simulateStepPnls(evalSteps, 1.0, 1.0, 0.5, seed);

  const sum = (arr: readonly number[]): number => Number(arr.reduce((a, b) => a + b, 0).toFixed(6));
  const boot = stationaryBlockBootstrapCI(base.pnls, { iterations: 200, avgBlockLength: 3, seed });
  const dsr = computeDeflatedSharpeRatio({ returns: base.pnls, nTrials: 5 });

  const empiricalEligible =
    provenance === 'EMPIRICAL_VERIFIED' &&
    continuity.corruptFrames === 0 &&
    continuity.bookMismatches === 0;

  return {
    provenance,
    stepsReplayed: n,
    simulatedMakerFills: base.makerFills,
    simulatedNegRiskRebalances: base.negRiskRebalances,
    qualifyingMakerFills: empiricalEligible ? base.makerFills : 0,
    continuity,
    walkForward: {
      trainCount: trainEnd,
      calibrationCount: Math.max(0, calEnd - trainEnd),
      testCount: Math.max(0, n - calEnd),
      baseNetPnlPusd: sum(base.pnls),
      sensitivityPlus20NetPnlPusd: sum(plus20.pnls),
      sensitivityMinus20NetPnlPusd: sum(minus20.pnls),
      stress15xCostCancelNetPnlPusd: sum(stress15x.pnls),
      rewardHaircut50NetPnlPusd: sum(haircut50.pnls),
      bootstrapCiLowerPusd: Number(boot.lower.toFixed(6)),
      deflatedSharpe: Number((dsr.observedSharpe - dsr.expectedMaxSharpe).toFixed(4)),
      deflatedSharpeProb: dsr.deflatedSharpeProb,
    },
  };
}

export async function runConnectedWalReplayPipeline(
  walDir: string,
  options: ConnectedReplayPipelineOptions = {},
): Promise<ConnectedReplayPipelineSummary> {
  const replayed = await readPolyBookWalDirectory(walDir, options.walOptions);
  return evaluateReplayedStepsPipeline(replayed.steps, replayed.continuity, options);
}
