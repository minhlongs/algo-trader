/**
 * multi-asset-sleeve-router.ts — Unified 4-Sleeve Scanner & Lean `qwen-poly` Packet Builder (< 160 LOC).
 *
 * Runs pure QuantLib sleeve evaluators (Funding Basis, Kalman Stat-Arb, Avellaneda-Stoikov MM,
 * Hamilton Markov Regime) + HRP Allocator and emits a concise packet (< 600 chars) for `qwen-poly`.
 */

import {
  evaluateAvellanedaMakerQuote,
  evaluateFundingBasisSleeve,
  evaluateHamiltonRegime,
  evaluateKalmanPairSleeve,
  type AvellanedaQuoteVerdict,
  type FundingBasisVerdict,
  type KalmanPairVerdict,
  type RegimeFilterVerdict,
  type VenueFundingQuoteInput,
} from './tradebot-quantlib-adapter';
import {
  allocateMultiAssetSleeves,
  type MultiAssetAllocationPlan,
} from './multi-asset-hrp-allocator';

export type MultiAssetDataMode = 'LIVE_PUBLIC_FEED' | 'INPUT_SNAPSHOT' | 'DEMO_FIXTURE';

export interface MultiAssetScanInput {
  readonly dataMode?: MultiAssetDataMode;
  readonly totalPaperEquityUsd: number;
  readonly dailyRealizedPnlUsd: number;
  readonly postureMode: string;
  readonly recentMarketReturns: readonly number[];
  readonly fundingQuotes: readonly VenueFundingQuoteInput[];
  readonly pairLabel: string;
  readonly pairSeries: readonly { priceY: number; priceX: number }[];
  readonly polymarketMidPrice?: number;
  readonly polymarketInventory?: number;
}

export interface MultiAssetScanResult {
  readonly timestampIso: string;
  readonly liveTradingEnabled: false;
  readonly dataMode: MultiAssetDataMode;
  readonly regime: RegimeFilterVerdict;
  readonly allocation: MultiAssetAllocationPlan;
  readonly fundingBasis: FundingBasisVerdict | null;
  readonly statArbPair: KalmanPairVerdict;
  readonly latestPairRatio?: number;
  readonly makerQuote: AvellanedaQuoteVerdict | null;
  readonly actionableCount: number;
}

export async function runMultiAssetSleeveScan(input: MultiAssetScanInput): Promise<MultiAssetScanResult> {
  const [regime, fundingBasis, statArbPair, makerQuote] = await Promise.all([
    evaluateHamiltonRegime(input.recentMarketReturns),
    evaluateFundingBasisSleeve(input.fundingQuotes),
    evaluateKalmanPairSleeve(input.pairLabel, input.pairSeries),
    typeof input.polymarketMidPrice === 'number'
      ? evaluateAvellanedaMakerQuote(input.polymarketMidPrice, input.polymarketInventory ?? 0)
      : Promise.resolve(null),
  ]);

  const allocation = allocateMultiAssetSleeves({
    totalPaperEquityUsd: input.totalPaperEquityUsd,
    dailyRealizedPnlUsd: input.dailyRealizedPnlUsd,
    postureMode: input.postureMode,
    regimeState: regime.state,
    regimeSizingMultiplier: regime.sizingMultiplier,
  });

  const fundingBudget = allocation.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING');
  const pairBudget = allocation.sleeves.find((s) => s.sleeve === 'CEX_STATARB_PAIRS');
  let actionableCount = 0;
  if (fundingBasis?.status === 'EXECUTE' && fundingBudget?.mode === 'ACTIVE') actionableCount += 1;
  if (statArbPair.signal !== 'NEUTRAL' && pairBudget?.mode === 'ACTIVE') actionableCount += 1;

  const lastBar = input.pairSeries[input.pairSeries.length - 1];
  const latestPairRatio =
    lastBar && Number.isFinite(lastBar.priceY) && lastBar.priceY > 0 && Number.isFinite(lastBar.priceX) && lastBar.priceX > 0
      ? Number((lastBar.priceY / lastBar.priceX).toFixed(8))
      : undefined;

  return {
    timestampIso: new Date().toISOString(),
    liveTradingEnabled: false,
    dataMode: input.dataMode ?? 'INPUT_SNAPSHOT',
    regime,
    allocation,
    fundingBasis,
    statArbPair,
    latestPairRatio,
    makerQuote,
    actionableCount,
  };
}

export function formatCompactMultiAssetPacket(res: MultiAssetScanResult): string {
  const fLine = res.fundingBasis
    ? `SleeveB[FUNDING:${res.fundingBasis.symbol}] ${res.fundingBasis.status} netAPR=${(res.fundingBasis.netAnnualYield * 100).toFixed(1)}% (short=${res.fundingBasis.shortVenueId}/long=${res.fundingBasis.longVenueId})`
    : 'SleeveB[FUNDING] n/a';
  const pLine = `SleeveC[STATARB:${res.statArbPair.pair}] ${res.statArbPair.signal} z=${res.statArbPair.zScore} beta=${res.statArbPair.beta}`;
  const mLine = res.makerQuote
    ? `SleeveA[AS-MM] bid=${res.makerQuote.bidPrice.toFixed(4)} ask=${res.makerQuote.askPrice.toFixed(4)} spr=${(res.makerQuote.optimalSpread * 10000).toFixed(0)}bps`
    : 'SleeveA[AS-MM] n/a';
  const budgets = res.allocation.sleeves
    .map((s) => `${s.sleeve.split('_')[1]}=${s.mode}($${s.maxPaperStakeUsd})`)
    .join(' | ');
  return [
    `MULTI-ASSET 4-SLEEVE SCAN (100% PAPER | ${res.dataMode} | ${res.regime.source})`,
    `Regime=${res.regime.state} (pCrisis=${res.regime.crisisProb}) | Posture=${res.allocation.postureMode} | Actionable=${res.actionableCount}`,
    mLine,
    fLine,
    pLine,
    `Budgets: ${budgets}`,
  ].join('\n');
}
