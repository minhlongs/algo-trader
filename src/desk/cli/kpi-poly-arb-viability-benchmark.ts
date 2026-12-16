/**
 * 2026 Polymarket Arbitrage Edge-Viability Replay Benchmark.
 *
 * Evaluates observed L2 order-book snapshots for three structural arbitrage
 * classes net of multi-level VWAP slippage and 2026 CLOB V2 parabolic taker
 * fees, with a configurable net profit floor (default $0.05):
 *   1. Single-condition Binary (`yesVwap + noVwap < 1`)
 *   2. NegRisk Buy-All-YES (`sum(yesVwap) < 1`)
 *   3. NegRisk Buy-All-NO (`sum(noVwap) < N - 1`)
 */

import {
  calcRoundedTakerFeePusd,
  calcTakerFeePerShare,
  type PolymarketFeeSchedule,
} from '../polymarket/polymarket-fee-calculator';
import { findProfitableBundlePrefixShares } from '../paper-recorder/poly-vwap-book-walker';

export interface ArbViabilityBookLevel {
  price: number | string;
  size: number | string;
}

export interface ArbViabilityBinaryMarket {
  conditionId: string;
  yesTokenId: string;
  noTokenId: string;
  yesAsks: readonly ArbViabilityBookLevel[];
  noAsks: readonly ArbViabilityBookLevel[];
  feeSchedule?: PolymarketFeeSchedule;
}

export interface ArbViabilityNegRiskEvent {
  eventId: string;
  legs: readonly ArbViabilityBinaryMarket[];
}

export interface ArbViabilitySnapshot {
  timestampMs: number;
  binaryMarkets: readonly ArbViabilityBinaryMarket[];
  negRiskEvents: readonly ArbViabilityNegRiskEvent[];
}

export interface ArbViabilityBenchmarkConfig {
  /** Minimum net profit in USD required for a candidate to be actionable. Default: 0.05. */
  minNetProfitUsd?: number;
  /** Default 2026 CLOB V2 parabolic fee schedule when a market does not specify one. */
  defaultFeeSchedule?: PolymarketFeeSchedule;
  /** Optional upper bound on shares walked per bundle. Default: Infinity (capped by min leg depth). */
  maxSharesPerBundle?: number;
}

export interface ArbViabilityBucketMetrics {
  detectedCount: number;
  actionableCount: number;
  totalNetProfitUsd: number;
  /**
   * 0%-fee gross ceiling actionable count: counts bundles whose gross deviation
   * exceeds `minNetProfitUsd` before thick-leg taker fees and conversion vault fees.
   */
  makerHybridActionableCount: number;
  /**
   * 0%-fee gross ceiling profit in USD: upper-bound gross profit assuming 0% fees
   * across all legs (excludes thick-leg taker fees and NegRisk conversion vault fees).
   */
  totalMakerHybridNetProfitUsd: number;
  avgEdgeBps: number;
  medianGrossDeviation: number;
  rejectedByFeeOrFloorCount: number;
}

export interface ArbViabilityReplayReport {
  snapshotsEvaluated: number;
  minNetProfitUsd: number;
  /** Explicit disclosure that makerHybrid* fields represent a 0%-fee gross ceiling. */
  zeroFeeGrossCeilingNote: string;
  binary: ArbViabilityBucketMetrics;
  negRiskBuyAllYes: ArbViabilityBucketMetrics;
  negRiskBuyAllNo: ArbViabilityBucketMetrics;
}

export const DEFAULT_CLOB_V2_FEE_SCHEDULE: PolymarketFeeSchedule = Object.freeze({
  exponent: 1,
  rate: 0.04,
  takerOnly: true,
  rebateRate: 0.2,
});

export const DEFAULT_MIN_NET_PROFIT_USD = 0.05;

interface ParsedAskLevel {
  price: number;
  size: number;
}

interface BucketAccumulator {
  detectedCount: number;
  actionableCount: number;
  totalNetProfitUsd: number;
  makerHybridActionableCount: number;
  totalMakerHybridNetProfitUsd: number;
  edgeBpsSum: number;
  grossDeviations: number[];
  rejectedByFeeOrFloorCount: number;
}

function createAccumulator(): BucketAccumulator {
  return {
    detectedCount: 0,
    actionableCount: 0,
    totalNetProfitUsd: 0,
    makerHybridActionableCount: 0,
    totalMakerHybridNetProfitUsd: 0,
    edgeBpsSum: 0,
    grossDeviations: [],
    rejectedByFeeOrFloorCount: 0,
  };
}

function parseSortedAsks(levels: readonly ArbViabilityBookLevel[]): ParsedAskLevel[] {
  const parsed: ParsedAskLevel[] = [];
  for (const lvl of levels) {
    const price = typeof lvl.price === 'number' ? lvl.price : parseFloat(lvl.price);
    const size = typeof lvl.size === 'number' ? lvl.size : parseFloat(lvl.size);
    if (Number.isFinite(price) && Number.isFinite(size) && price > 0 && price < 1 && size > 0) {
      parsed.push({ price, size });
    }
  }
  parsed.sort((a, b) => a.price - b.price);
  return parsed;
}

function totalAskDepth(asks: readonly ParsedAskLevel[]): number {
  let depth = 0;
  for (const lvl of asks) depth += lvl.size;
  return depth;
}

/**
 * Walks sorted ascending ask levels up to `targetShares` and returns the
 * volume-weighted average execution price, or `null` if depth is insufficient.
 */
export function walkAskLevelsVwap(
  asks: readonly ParsedAskLevel[],
  targetShares: number,
): number | null {
  if (!Number.isFinite(targetShares) || targetShares <= 0) return null;
  let remaining = targetShares;
  let cost = 0;
  for (const lvl of asks) {
    const fill = Math.min(remaining, lvl.size);
    cost += fill * lvl.price;
    remaining -= fill;
    if (remaining <= 1e-12) break;
  }
  if (remaining > 1e-9) return null;
  return cost / targetShares;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function finalizeBucket(acc: BucketAccumulator): ArbViabilityBucketMetrics {
  return {
    detectedCount: acc.detectedCount,
    actionableCount: acc.actionableCount,
    totalNetProfitUsd: acc.totalNetProfitUsd,
    makerHybridActionableCount: acc.makerHybridActionableCount,
    totalMakerHybridNetProfitUsd: acc.totalMakerHybridNetProfitUsd,
    avgEdgeBps: acc.actionableCount > 0 ? acc.edgeBpsSum / acc.actionableCount : 0,
    medianGrossDeviation: computeMedian(acc.grossDeviations),
    rejectedByFeeOrFloorCount: acc.rejectedByFeeOrFloorCount,
  };
}

interface LegInput {
  asks: readonly ParsedAskLevel[];
  feeSchedule: PolymarketFeeSchedule;
}

function evaluateBundle(
  legs: readonly LegInput[],
  payoutPerShare: number,
  minNetProfitUsd: number,
  maxSharesPerBundle: number,
  acc: BucketAccumulator,
): void {
  if (legs.length < 2) return;
  let minDepth = maxSharesPerBundle;
  for (const leg of legs) {
    const depth = totalAskDepth(leg.asks);
    if (!(depth > 0)) return;
    if (depth < minDepth) minDepth = depth;
  }
  if (!Number.isFinite(minDepth) || minDepth <= 0) return;

  // Walk only the profitable gross prefix so deep resting tail asks (0.95+)
  // never mask or dilute genuine top-of-book arbs.
  const grossPrefixShares = findProfitableBundlePrefixShares(
    legs.map((l) => l.asks),
    payoutPerShare,
    minDepth,
  );
  if (!(grossPrefixShares > 0)) return;

  // Taker prefix additionally stops when marginal ask + CLOB V2 taker fee >= payout.
  const takerPrefixShares = findProfitableBundlePrefixShares(
    legs.map((l) => l.asks),
    payoutPerShare,
    grossPrefixShares,
    (legIndex, price) => calcTakerFeePerShare(legs[legIndex].feeSchedule, price),
  );

  let grossSumVwap = 0;
  for (const leg of legs) {
    const vwap = walkAskLevelsVwap(leg.asks, grossPrefixShares);
    if (vwap === null) return;
    grossSumVwap += vwap;
  }

  const grossDeviation = payoutPerShare - grossSumVwap;
  if (!(grossDeviation > 0)) return;

  acc.detectedCount += 1;
  acc.grossDeviations.push(grossDeviation);

  const grossProfitUsd = grossDeviation * grossPrefixShares;
  if (grossProfitUsd >= minNetProfitUsd) {
    acc.makerHybridActionableCount += 1;
    acc.totalMakerHybridNetProfitUsd += grossProfitUsd;
  }

  if (takerPrefixShares > 0) {
    let takerSumVwap = 0;
    let takerFeeUsd = 0;
    for (const leg of legs) {
      const vwap = walkAskLevelsVwap(leg.asks, takerPrefixShares);
      if (vwap === null) return;
      takerSumVwap += vwap;
      takerFeeUsd += calcRoundedTakerFeePusd(leg.feeSchedule, vwap, takerPrefixShares, false);
    }
    const netProfitUsd = (payoutPerShare - takerSumVwap) * takerPrefixShares - takerFeeUsd;
    const costBasisUsd = takerSumVwap * takerPrefixShares;
    if (netProfitUsd >= minNetProfitUsd) {
      acc.actionableCount += 1;
      acc.totalNetProfitUsd += netProfitUsd;
      if (costBasisUsd > 0) {
        acc.edgeBpsSum += (netProfitUsd / costBasisUsd) * 10_000;
      }
      return;
    }
  }

  acc.rejectedByFeeOrFloorCount += 1;
}

/**
 * Pure, deterministic evaluator for 2026 Polymarket arbitrage edge viability
 * across observed L2 order-book snapshots.
 */
export function evaluateArbViabilityReplay(
  snapshots: readonly ArbViabilitySnapshot[],
  config?: ArbViabilityBenchmarkConfig,
): ArbViabilityReplayReport {
  const minNetProfitUsd = config?.minNetProfitUsd ?? DEFAULT_MIN_NET_PROFIT_USD;
  const defaultSchedule = config?.defaultFeeSchedule ?? DEFAULT_CLOB_V2_FEE_SCHEDULE;
  const maxSharesPerBundle = config?.maxSharesPerBundle ?? Number.POSITIVE_INFINITY;

  const binaryAcc = createAccumulator();
  const buyAllYesAcc = createAccumulator();
  const buyAllNoAcc = createAccumulator();

  for (const snapshot of snapshots) {
    for (const m of snapshot.binaryMarkets) {
      const schedule = m.feeSchedule ?? defaultSchedule;
      const yesAsks = parseSortedAsks(m.yesAsks);
      const noAsks = parseSortedAsks(m.noAsks);
      evaluateBundle(
        [
          { asks: yesAsks, feeSchedule: schedule },
          { asks: noAsks, feeSchedule: schedule },
        ],
        1,
        minNetProfitUsd,
        maxSharesPerBundle,
        binaryAcc,
      );
    }

    for (const ev of snapshot.negRiskEvents) {
      if (ev.legs.length < 2) continue;
      const yesLegs: LegInput[] = [];
      const noLegs: LegInput[] = [];
      for (const leg of ev.legs) {
        const schedule = leg.feeSchedule ?? defaultSchedule;
        yesLegs.push({ asks: parseSortedAsks(leg.yesAsks), feeSchedule: schedule });
        noLegs.push({ asks: parseSortedAsks(leg.noAsks), feeSchedule: schedule });
      }
      evaluateBundle(yesLegs, 1, minNetProfitUsd, maxSharesPerBundle, buyAllYesAcc);
      evaluateBundle(noLegs, ev.legs.length - 1, minNetProfitUsd, maxSharesPerBundle, buyAllNoAcc);
    }
  }

  return {
    snapshotsEvaluated: snapshots.length,
    minNetProfitUsd,
    zeroFeeGrossCeilingNote:
      'makerHybridActionableCount and totalMakerHybridNetProfitUsd are 0%-fee gross ceilings excluding thick-leg taker fees and conversion vault fees.',
    binary: finalizeBucket(binaryAcc),
    negRiskBuyAllYes: finalizeBucket(buyAllYesAcc),
    negRiskBuyAllNo: finalizeBucket(buyAllNoAcc),
  };
}
