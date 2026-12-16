/**
 * Prices one Gamma event as a buy-N-of-N bundle (both BUY_ALL_YES and BUY_ALL_NO).
 *
 * Every price in the returned quote comes from real ask book levels walked via
 * multi-level VWAP (`walkBookVwap`). Bundle size is capped at `min(availableShares)`
 * across all legs, and a configurable minimum guaranteed net profit floor
 * (`minNetProfitUsd`, default `$0.05`) is enforced after CLOB V2 parabolic fees
 * and VWAP slippage.
 */

import type { ClobClient } from '../../../polymarket/clob-client';
type OrderBook = Awaited<ReturnType<ClobClient['getOrderBook']>>;
import type { GammaEvent } from '../../../polymarket/gamma-client';
import type { FeeScheduleResolver } from '../../../polymarket/fee-schedule-resolver';
import {
  calcMakerFeeRate,
  calcTakerFeePerShare,
  type PolymarketFeeSchedule,
} from '../../../polymarket/polymarket-fee-calculator';
import {
  findProfitableBundlePrefixShares,
  walkBookVwap,
} from '../../../paper-recorder/poly-vwap-book-walker';
import { resolveStrategyFeeSchedule } from './quant-alpha-fee-schedule';
import type {
  BundleDirection,
  BundleLeg,
  BundleProjection,
  BundleQuote,
  NegRiskBundleConfig,
} from './negrisk-bundle-arbitrage-types';
import {
  bestAskPrice,
  bestBidPrice,
  frankWolfeProjection,
  makerOptimisationApplies,
  sizeAtLevel,
  type ImplicationEdge,
} from './negrisk-bundle-arbitrage-math';

/** Default minimum guaranteed net profit floor in USD after fees and slippage. */
export const DEFAULT_MIN_NET_PROFIT_USD = 0.05;

/** The implication graph decides the projection's feasible set. */
export type ImplicationGraphFn = (event: GammaEvent) => ImplicationEdge[];

/** No verified dependency graph available — project onto the plain simplex. */
export const noImplications: ImplicationGraphFn = () => [];

export interface EventPricingOptions {
  clob: ClobClient;
  feeResolver: FeeScheduleResolver | undefined;
  strategyName: string;
  config: NegRiskBundleConfig;
  implications: ImplicationGraphFn;
}

export interface PricedEvent {
  quote: BundleQuote;
  projection: BundleProjection;
}

/** Markets of one event that can be bundled at all. */
export function bundleableMarkets(event: GammaEvent): GammaEvent['markets'] {
  return event.markets.filter(
    (market) => market.negRisk === true && !market.closed && market.resolved !== true,
  );
}

/**
 * Quote one event across both BUY_ALL_YES (payout $1) and BUY_ALL_NO (payout $(N-1)),
 * returning the highest guaranteed-net-profit bundle or null when no honest arb exists.
 */
export async function priceEvent(
  event: GammaEvent,
  options: EventPricingOptions,
): Promise<PricedEvent | null> {
  const { config } = options;
  const markets = bundleableMarkets(event);
  if (markets.length < config.minEventOutcomeCount) return null;
  if (markets.length > config.maxEventOutcomeCount) return null;

  const [yesQuote, noQuote] = await Promise.all([
    priceDirection(event, markets, 'BUY_ALL_YES', options),
    priceDirection(event, markets, 'BUY_ALL_NO', options),
  ]);

  const bestQuote = selectBestQuote(yesQuote, noQuote);
  if (!bestQuote) return null;

  const projection = frankWolfeProjection(
    markets.map((market) => clampProbability(market.yesPrice)),
    options.implications(event),
    {
      maxIterations: config.solverMaxIterations,
      tolerance: config.solverTolerance,
      timeBudgetMs: config.solverTimeBudgetMs,
    },
  );
  if (config.fwRequireConverged && !projection.converged) return null;

  return {
    quote: bestQuote,
    projection: {
      probabilities: projection.probabilities,
      converged: projection.converged,
      iterations: projection.iterations,
      elapsedMs: projection.elapsedMs,
    },
  };
}

function selectBestQuote(
  yesQuote: BundleQuote | null,
  noQuote: BundleQuote | null,
): BundleQuote | null {
  if (!yesQuote) return noQuote;
  if (!noQuote) return yesQuote;
  const yesProfit = yesQuote.guaranteedNetProfitUsd ?? yesQuote.netEdgePusd;
  const noProfit = noQuote.guaranteedNetProfitUsd ?? noQuote.netEdgePusd;
  return noProfit > yesProfit ? noQuote : yesQuote;
}

interface RawLegBook {
  readonly tokenId: string;
  readonly conditionId: string;
  readonly outcome: string;
  readonly book: OrderBook;
  readonly totalAvailableShares: number;
}

async function priceDirection(
  event: GammaEvent,
  markets: GammaEvent['markets'],
  direction: BundleDirection,
  options: EventPricingOptions,
): Promise<BundleQuote | null> {
  const { config } = options;
  const side: 'YES' | 'NO' = direction === 'BUY_ALL_YES' ? 'YES' : 'NO';
  const rawLegs: RawLegBook[] = [];
  let minAvailableShares = Number.POSITIVE_INFINITY;

  for (const market of markets) {
    const tokenId = side === 'YES' ? market.yesTokenId : market.noTokenId;
    if (!tokenId) return null;
    let book: OrderBook;
    try {
      book = await options.clob.getOrderBook(tokenId);
    } catch {
      return null;
    }
    const probe = walkBookVwap(book.asks, 1);
    if (!(probe.totalAvailableShares > 0)) return null;
    minAvailableShares = Math.min(minAvailableShares, probe.totalAvailableShares);
    rawLegs.push({
      tokenId,
      conditionId: market.conditionId,
      outcome: market.groupItemTitle ?? '',
      book,
      totalAvailableShares: probe.totalAvailableShares,
    });
  }

  if (!Number.isFinite(minAvailableShares) || !(minAvailableShares > 0)) return null;
  const maxRequestedShares =
    typeof config.targetBundleShares === 'number' && config.targetBundleShares > 0
      ? Math.min(config.targetBundleShares, minAvailableShares)
      : minAvailableShares;

  const schedules: PolymarketFeeSchedule[] = [];
  for (const raw of rawLegs) {
    const schedule = await resolveStrategyFeeSchedule(
      options.feeResolver,
      raw.tokenId,
      options.strategyName,
    );
    // Unknown cost is not a cost of zero: refuse the whole event.
    if (!schedule) return null;
    schedules.push(schedule);
  }

  const guaranteedPayoutPusd = direction === 'BUY_ALL_YES' ? 1 : markets.length - 1;
  const maxAllowedCost =
    direction === 'BUY_ALL_YES'
      ? config.maxBundleCostPusd
      : guaranteedPayoutPusd - Math.max(0, 1 - config.maxBundleCostPusd);
  const marginalStopThreshold = Math.min(
    maxAllowedCost,
    guaranteedPayoutPusd - config.conversionVaultFeePusd - config.minEdgePusd,
  );
  const bundleShares = findProfitableBundlePrefixShares(
    rawLegs.map((r) => r.book.asks),
    marginalStopThreshold,
    maxRequestedShares,
    (legIndex, price) => {
      const sched = schedules[legIndex];
      if (rawLegs[legIndex].totalAvailableShares >= config.thinLegMaxDisplayedShares) {
        return calcTakerFeePerShare(sched, price);
      }
      return sched.takerOnly
        ? Math.max(0, calcMakerFeeRate(sched, price) * price)
        : calcTakerFeePerShare(sched, price);
    },
  );
  if (!(bundleShares > 0)) return null;

  const legs: BundleLeg[] = [];
  let totalCostPusd = 0;
  let takerFeePusd = 0;
  let feeRateMax = 0;
  let maxSlippageBps = 0;

  for (let i = 0; i < rawLegs.length; i += 1) {
    const raw = rawLegs[i];
    const schedule = schedules[i];
    const walk = walkBookVwap(raw.book.asks, bundleShares);
    if (!walk.sufficientDepth || !(walk.vwap > 0)) return null;

    const topAsk = bestAskPrice(raw.book.asks, config.tickSize);
    const askPrice = topAsk > 0 ? topAsk : walk.vwap;
    const bidPrice = raw.book.bids.length > 0 ? bestBidPrice(raw.book.bids) : 0;
    const topDisplayedShares = sizeAtLevel(raw.book.asks, askPrice);

    const leg: BundleLeg = {
      tokenId: raw.tokenId,
      conditionId: raw.conditionId,
      outcome: raw.outcome,
      side,
      askPrice,
      vwapPrice: walk.vwap,
      slippageBps: walk.slippageBps,
      ...(bidPrice > 0 ? { bidPrice } : {}),
      displayedShares: topDisplayedShares > 0 ? topDisplayedShares : raw.totalAvailableShares,
      totalAvailableShares: raw.totalAvailableShares,
    };
    legs.push(leg);
    totalCostPusd += walk.vwap;
    maxSlippageBps = Math.max(maxSlippageBps, walk.slippageBps);
    feeRateMax = Math.max(feeRateMax, schedule.rate);

    if (leg.displayedShares >= config.thinLegMaxDisplayedShares) {
      takerFeePusd += calcTakerFeePerShare(schedule, walk.vwap);
    } else {
      takerFeePusd += schedule.takerOnly
        ? Math.max(0, calcMakerFeeRate(schedule, walk.vwap) * walk.vwap)
        : calcTakerFeePerShare(schedule, walk.vwap);
    }
  }

  if (!(totalCostPusd <= maxAllowedCost)) return null;

  const netEdgePusd =
    guaranteedPayoutPusd - totalCostPusd - takerFeePusd - config.conversionVaultFeePusd;
  if (!(netEdgePusd >= config.minEdgePusd)) return null;

  const guaranteedNetProfitUsd = netEdgePusd * bundleShares;
  const minNetProfitUsd = config.minNetProfitUsd ?? DEFAULT_MIN_NET_PROFIT_USD;
  if (!(guaranteedNetProfitUsd >= minNetProfitUsd)) return null;

  return {
    eventId: event.id,
    eventTitle: event.title,
    direction,
    legs,
    guaranteedPayoutPusd,
    bundleShares,
    totalCostPusd,
    takerFeePusd,
    netEdgePusd,
    guaranteedNetProfitUsd,
    maxSlippageBps,
    makerOptimisationApplies: makerOptimisationApplies(
      feeRateMax,
      config.makerOptimisedFeeRateMin,
      config.makerOptimisedFeeRateMax,
    ),
  };
}

function clampProbability(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}
