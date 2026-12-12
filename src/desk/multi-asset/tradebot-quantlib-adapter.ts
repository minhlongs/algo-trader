/**
 * tradebot-quantlib-adapter.ts — Zero-Coupling Typed Bridge to `/Users/macbook/trade-bot` QuantLib (< 180 LOC).
 *
 * Loads Apache-2.0 pure zero-I/O engines from `@cashclaw/quantlib` when available on disk,
 * with exact deterministic fallback math so standalone CI builds stay 100% self-contained.
 * Strictly paper-mode / read-only ($0 real capital, zero : any).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface VenueFundingQuoteInput {
  readonly venueId: string;
  readonly symbol: string;
  readonly fundingRate: number;
  readonly fundingIntervalHours: number;
  readonly markPrice: number;
  readonly takerFeeRate: number;
  readonly liquidationPrice?: number;
}

export interface FundingBasisVerdict {
  readonly source: 'trade-bot-quantlib' | 'local-fallback';
  readonly symbol: string;
  readonly shortVenueId: string;
  readonly longVenueId: string;
  readonly netAnnualYield: number;
  readonly status: 'EXECUTE' | 'HOLD' | 'UNWIND' | 'REJECT';
}

export interface KalmanPairVerdict {
  readonly source: 'trade-bot-quantlib' | 'local-fallback';
  readonly pair: string;
  readonly beta: number;
  readonly spreadError: number;
  readonly zScore: number;
  readonly halfLifeBars: number;
  readonly signal: 'LONG_SPREAD' | 'SHORT_SPREAD' | 'NEUTRAL';
}

export interface AvellanedaQuoteVerdict {
  readonly source: 'trade-bot-quantlib' | 'local-fallback';
  readonly reservationPrice: number;
  readonly bidPrice: number;
  readonly askPrice: number;
  readonly optimalSpread: number;
}

export interface RegimeFilterVerdict {
  readonly source: 'trade-bot-quantlib' | 'local-fallback';
  readonly state: 'LOW_VOL_BULL' | 'HIGH_VOL_CRISIS';
  readonly crisisProb: number;
  readonly sizingMultiplier: number;
}

interface TradeBotQuantLibModule {
  FundingBasisEngine?: new (cfg?: { minHurdleRateAnnual?: number }) => {
    findBestOpportunity(quotes: readonly VenueFundingQuoteInput[], holdingDays?: number): {
      symbol: string; shortVenueId: string; longVenueId: string;
      netAnnualYield: number; status: 'EXECUTE' | 'HOLD' | 'UNWIND' | 'REJECT';
    } | null;
  };
  KalmanCointegrationEngine?: new () => {
    update(obs: { priceY: number; priceX: number }): {
      beta: number; error: number; halfLifeBars: number;
    };
  };
  AvellanedaStoikovEngine?: new () => {
    calculateQuote(mid: number, inv: number, p: { gamma: number; sigma: number; timeRemaining: number; kappa: number }): {
      reservationPrice: number; bidPrice: number; askPrice: number; optimalSpread: number;
    };
  };
  runHamiltonMarkovFilter?: (p: {
    returns: readonly number[]; p11: number; p22: number;
    mu1: number; sigma1: number; mu2: number; sigma2: number;
  }) => { latestState: 'LOW_VOL_BULL' | 'HIGH_VOL_CRISIS'; latestCrisisProb: number; latestSizingMultiplier: number };
}

let cachedMod: TradeBotQuantLibModule | null | undefined;

export async function loadTradeBotQuantLib(): Promise<TradeBotQuantLibModule | null> {
  if (cachedMod !== undefined) return cachedMod;
  const candidate = process.env.TRADE_BOT_QUANTLIB_PATH || '/Users/macbook/trade-bot/src/tree/quantlib/public-sdk.ts';
  if (!fs.existsSync(candidate)) {
    cachedMod = null;
    return null;
  }
  try {
    const mod = (await import(pathToFileURL(path.resolve(candidate)).href)) as TradeBotQuantLibModule;
    cachedMod = mod;
    return mod;
  } catch {
    cachedMod = null;
    return null;
  }
}

export async function evaluateFundingBasisSleeve(
  quotes: readonly VenueFundingQuoteInput[],
  minHurdleRateAnnual = 0.08,
): Promise<FundingBasisVerdict | null> {
  if (quotes.length < 2) return null;
  const mod = await loadTradeBotQuantLib();
  if (mod?.FundingBasisEngine) {
    const opp = new mod.FundingBasisEngine({ minHurdleRateAnnual }).findBestOpportunity(quotes, 30);
    if (!opp) return null;
    return { source: 'trade-bot-quantlib', symbol: opp.symbol, shortVenueId: opp.shortVenueId, longVenueId: opp.longVenueId, netAnnualYield: opp.netAnnualYield, status: opp.status };
  }
  const sorted = [...quotes].sort(
    (a, b) => b.fundingRate * (24 / b.fundingIntervalHours) - a.fundingRate * (24 / a.fundingIntervalHours),
  );
  const shortLeg = sorted[0]!;
  const longLeg = sorted[sorted.length - 1]!;
  const gross = (shortLeg.fundingRate * (24 / shortLeg.fundingIntervalHours) - longLeg.fundingRate * (24 / longLeg.fundingIntervalHours)) * 365;
  const feeDrag = (shortLeg.takerFeeRate + longLeg.takerFeeRate) * 2 * (365 / 30);
  const netAnnualYield = Number((gross - feeDrag - 0.02).toFixed(4));
  return {
    source: 'local-fallback',
    symbol: shortLeg.symbol,
    shortVenueId: shortLeg.venueId,
    longVenueId: longLeg.venueId,
    netAnnualYield,
    status: netAnnualYield >= minHurdleRateAnnual ? 'EXECUTE' : 'HOLD',
  };
}

export async function evaluateKalmanPairSleeve(
  pair: string,
  series: readonly { priceY: number; priceX: number }[],
): Promise<KalmanPairVerdict> {
  if (series.length < 5) {
    return { source: 'local-fallback', pair, beta: 1, spreadError: 0, zScore: 0, halfLifeBars: 0, signal: 'NEUTRAL' };
  }
  const mod = await loadTradeBotQuantLib();
  const errors: number[] = [];
  let beta = 1;
  let halfLifeBars = 12;
  let source: 'trade-bot-quantlib' | 'local-fallback' = 'local-fallback';
  if (mod?.KalmanCointegrationEngine) {
    source = 'trade-bot-quantlib';
    const engine = new mod.KalmanCointegrationEngine();
    for (const obs of series) {
      const st = engine.update(obs);
      beta = st.beta;
      halfLifeBars = st.halfLifeBars;
      errors.push(st.error);
    }
  } else {
    const first = series[0]!;
    beta = first.priceX > 0 ? first.priceY / first.priceX : 1;
    for (const obs of series) errors.push(obs.priceY - beta * obs.priceX);
  }
  const settled = errors.length >= 6 ? errors.slice(2) : errors;
  const mean = settled.reduce((a, b) => a + b, 0) / settled.length;
  const std = Math.max(1e-6, Math.sqrt(settled.reduce((a, e) => a + (e - mean) ** 2, 0) / settled.length));
  const latest = settled[settled.length - 1] ?? 0;
  const zScore = Number(((latest - mean) / std).toFixed(2));
  const signal = zScore >= 2.0 ? 'SHORT_SPREAD' : zScore <= -2.0 ? 'LONG_SPREAD' : 'NEUTRAL';
  return { source, pair, beta: Number(beta.toFixed(4)), spreadError: Number(latest.toFixed(6)), zScore, halfLifeBars: Number(halfLifeBars.toFixed(1)), signal };
}

export async function evaluateAvellanedaMakerQuote(
  midPrice: number,
  inventory: number,
  sigma = 0.04,
): Promise<AvellanedaQuoteVerdict> {
  const mod = await loadTradeBotQuantLib();
  // Binary prediction contract [0.01, 0.99]: high order-book intensity kappa=40 keeps optimal spread tight (100-500bps)
  const params = { gamma: 0.15, sigma, timeRemaining: 1.0, kappa: 40 };
  if (mod?.AvellanedaStoikovEngine) {
    const q = new mod.AvellanedaStoikovEngine().calculateQuote(midPrice, inventory, params);
    const bidPrice = Number(Math.max(0.01, Math.min(0.98, q.bidPrice)).toFixed(4));
    const askPrice = Number(Math.max(bidPrice + 0.005, Math.min(0.99, q.askPrice)).toFixed(4));
    const reservationPrice = Number(Math.max(0.01, Math.min(0.99, q.reservationPrice)).toFixed(4));
    return { source: 'trade-bot-quantlib', reservationPrice, bidPrice, askPrice, optimalSpread: Number((askPrice - bidPrice).toFixed(4)) };
  }
  const reservationPrice = Math.max(0.01, Math.min(0.99, midPrice - inventory * params.gamma * sigma * sigma));
  const half = Math.max(0.005, (1 / params.gamma) * Math.log(1 + params.gamma / params.kappa));
  const bidPrice = Number(Math.max(0.01, Math.min(0.98, reservationPrice - half)).toFixed(4));
  const askPrice = Number(Math.max(bidPrice + 0.005, Math.min(0.99, reservationPrice + half)).toFixed(4));
  return { source: 'local-fallback', reservationPrice: Number(reservationPrice.toFixed(4)), bidPrice, askPrice, optimalSpread: Number((askPrice - bidPrice).toFixed(4)) };
}

export async function evaluateHamiltonRegime(returns: readonly number[]): Promise<RegimeFilterVerdict> {
  if (returns.length < 3) {
    return { source: 'local-fallback', state: 'LOW_VOL_BULL', crisisProb: 0.1, sizingMultiplier: 1.0 };
  }
  const mod = await loadTradeBotQuantLib();
  if (mod?.runHamiltonMarkovFilter) {
    const r = mod.runHamiltonMarkovFilter({ returns, p11: 0.94, p22: 0.88, mu1: 0.001, sigma1: 0.012, mu2: -0.004, sigma2: 0.045 });
    return { source: 'trade-bot-quantlib', state: r.latestState, crisisProb: Number(r.latestCrisisProb.toFixed(3)), sizingMultiplier: Number(r.latestSizingMultiplier.toFixed(3)) };
  }
  const recentVol = Math.sqrt(returns.slice(-5).reduce((a, r) => a + r * r, 0) / Math.min(5, returns.length));
  const crisis = recentVol > 0.03;
  return { source: 'local-fallback', state: crisis ? 'HIGH_VOL_CRISIS' : 'LOW_VOL_BULL', crisisProb: crisis ? 0.8 : 0.15, sizingMultiplier: crisis ? 0.25 : 1.0 };
}
