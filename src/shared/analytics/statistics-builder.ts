/**
 * Statistics Builder — Trade & Portfolio Statistics
 *
 * Adapted from QuantConnect/Lean `StatisticsBuilder` (Apache-2.0 License).
 * Computes TradeStatistics (win/loss, expectancy, MAE/MFE, streaks) and
 * PortfolioStatistics (CAGR, Sharpe, Sortino, Calmar, rolling Sharpe,
 * monthly returns, and Deflated Sharpe p-value).
 */

import type { ClosedTrade } from './trade-builder';
import { computeDrawdownMetrics, toTimestampMs, type EquityPoint } from './drawdown-metrics';

export interface DeflatedSharpeEvaluatorInput {
  observedSharpe: number;
  nTrials: number;
  sampleLength: number;
}

export type DeflatedSharpeEvaluator = (input: DeflatedSharpeEvaluatorInput) => { probability: number };

export interface TradeStatistics {
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  breakevenTrades: number;
  winRate: number;
  lossRate: number;
  grossProfit: number;
  grossLoss: number;
  netProfit: number;
  totalFees: number;
  profitFactor: number;
  avgWin: number;
  avgLoss: number;
  profitLossRatio: number;
  expectancy: number;
  largestWin: number;
  largestLoss: number;
  avgMae: number;
  avgMfe: number;
  avgEndTradeDrawdown: number;
  avgDurationMs: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  sharpePerTrade: number;
}

export interface PortfolioStatisticsOptions {
  periodsPerYear?: number;
  riskFreeRate?: number;
  rollingWindow?: number;
  nTrials?: number;
  deflatedSharpeFn?: DeflatedSharpeEvaluator;
}

export interface RollingSharpePoint {
  timestamp: string | number;
  sharpe: number;
}

export interface PortfolioStatistics {
  totalReturn: number;
  cagr: number;
  annualizedVolatility: number;
  sharpeRatio: number;
  sortinoRatio: number;
  calmarRatio: number;
  maxDrawdown: number;
  maxDrawdownRecoveryDays: number | null;
  averageDrawdown: number;
  rollingSharpe: RollingSharpePoint[];
  monthlyReturns: Record<string, number>;
  deflatedSharpePValue: number | null;
}

const DAY_MS = 86_400_000;

export function buildTradeStatistics(trades: ClosedTrade[]): TradeStatistics {
  const totalTrades = trades.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0, winningTrades: 0, losingTrades: 0, breakevenTrades: 0,
      winRate: 0, lossRate: 0, grossProfit: 0, grossLoss: 0, netProfit: 0,
      totalFees: 0, profitFactor: 0, avgWin: 0, avgLoss: 0, profitLossRatio: 0,
      expectancy: 0, largestWin: 0, largestLoss: 0, avgMae: 0, avgMfe: 0,
      avgEndTradeDrawdown: 0, avgDurationMs: 0, maxConsecutiveWins: 0,
      maxConsecutiveLosses: 0, sharpePerTrade: 0,
    };
  }

  let winningTrades = 0, losingTrades = 0, breakevenTrades = 0;
  let grossProfit = 0, grossLoss = 0, netProfit = 0, totalFees = 0;
  let largestWin = 0, largestLoss = 0;
  let maeSum = 0, mfeSum = 0, etdSum = 0, durationSum = 0;
  let curWins = 0, maxConsecutiveWins = 0, curLosses = 0, maxConsecutiveLosses = 0;

  for (const t of trades) {
    netProfit += t.netPnl;
    totalFees += t.fees;
    maeSum += t.mae;
    mfeSum += t.mfe;
    etdSum += t.endTradeDrawdown;
    durationSum += t.durationMs;

    if (t.netPnl > 0) {
      winningTrades++;
      grossProfit += t.netPnl;
      if (t.netPnl > largestWin) largestWin = t.netPnl;
      curWins++;
      curLosses = 0;
      if (curWins > maxConsecutiveWins) maxConsecutiveWins = curWins;
    } else if (t.netPnl < 0) {
      losingTrades++;
      grossLoss += t.netPnl;
      if (t.netPnl < largestLoss) largestLoss = t.netPnl;
      curLosses++;
      curWins = 0;
      if (curLosses > maxConsecutiveLosses) maxConsecutiveLosses = curLosses;
    } else {
      breakevenTrades++;
      curWins = 0;
      curLosses = 0;
    }
  }

  const winRate = winningTrades / totalTrades;
  const lossRate = losingTrades / totalTrades;
  const avgWin = winningTrades > 0 ? grossProfit / winningTrades : 0;
  const avgLoss = losingTrades > 0 ? grossLoss / losingTrades : 0;
  const absGrossLoss = Math.abs(grossLoss);
  const profitFactor = absGrossLoss > 0 ? grossProfit / absGrossLoss : grossProfit > 0 ? 100 : 0;
  const profitLossRatio = avgLoss < 0 ? avgWin / Math.abs(avgLoss) : avgWin > 0 ? 100 : 0;
  const expectancy = winRate * avgWin + lossRate * avgLoss;

  const meanPnl = netProfit / totalTrades;
  const variance =
    totalTrades > 1
      ? trades.reduce((s, t) => s + (t.netPnl - meanPnl) ** 2, 0) / (totalTrades - 1)
      : 0;
  const stdPnl = Math.sqrt(variance);
  const sharpePerTrade = stdPnl > 0 ? meanPnl / stdPnl : 0;

  return {
    totalTrades, winningTrades, losingTrades, breakevenTrades,
    winRate, lossRate, grossProfit, grossLoss, netProfit, totalFees,
    profitFactor, avgWin, avgLoss, profitLossRatio, expectancy,
    largestWin, largestLoss,
    avgMae: maeSum / totalTrades,
    avgMfe: mfeSum / totalTrades,
    avgEndTradeDrawdown: etdSum / totalTrades,
    avgDurationMs: durationSum / totalTrades,
    maxConsecutiveWins, maxConsecutiveLosses, sharpePerTrade,
  };
}

export function buildPortfolioStatistics(
  equityCurve: EquityPoint[],
  _trades: ClosedTrade[] = [],
  options: PortfolioStatisticsOptions = {},
): PortfolioStatistics {
  const periodsPerYear = options.periodsPerYear ?? 252;
  const riskFreeRate = options.riskFreeRate ?? 0;
  const rollingWindow = Math.max(2, options.rollingWindow ?? 30);
  const nTrials = options.nTrials ?? 1;

  const dd = computeDrawdownMetrics(equityCurve);
  if (equityCurve.length < 2) {
    return {
      totalReturn: 0, cagr: 0, annualizedVolatility: 0, sharpeRatio: 0,
      sortinoRatio: 0, calmarRatio: 0, maxDrawdown: dd.maxDrawdown,
      maxDrawdownRecoveryDays: dd.maxDrawdownRecoveryDays,
      averageDrawdown: dd.averageDrawdown, rollingSharpe: [],
      monthlyReturns: {}, deflatedSharpePValue: null,
    };
  }

  const first = equityCurve[0].equity;
  const last = equityCurve[equityCurve.length - 1].equity;
  const totalReturn = first > 0 ? (last - first) / first : 0;

  const elapsedDays = Math.max(
    0,
    (toTimestampMs(equityCurve[equityCurve.length - 1].timestamp) -
      toTimestampMs(equityCurve[0].timestamp)) / DAY_MS,
  );
  const years = elapsedDays / 365.25;
  const cagr = years > 0 && first > 0 && last > 0 ? Math.pow(last / first, 1 / years) - 1 : totalReturn;

  const returns: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    returns.push(prev > 0 ? (equityCurve[i].equity - prev) / prev : 0);
  }

  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance =
    returns.length > 1
      ? returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1)
      : 0;
  const std = Math.sqrt(variance);
  const annualizedVolatility = std * Math.sqrt(periodsPerYear);
  const rfPerPeriod = riskFreeRate / periodsPerYear;
  const sharpePerPeriod = std > 0 ? (mean - rfPerPeriod) / std : 0;
  const sharpeRatio = sharpePerPeriod * Math.sqrt(periodsPerYear);

  const downsideSq = returns.reduce((s, r) => {
    const diff = r - rfPerPeriod;
    return diff < 0 ? s + diff * diff : s;
  }, 0);
  const downsideDev = Math.sqrt(downsideSq / returns.length);
  const sortinoRatio =
    downsideDev > 0 ? ((mean - rfPerPeriod) / downsideDev) * Math.sqrt(periodsPerYear) : 0;
  const calmarRatio = dd.maxDrawdown > 0 ? cagr / dd.maxDrawdown : 0;

  const rollingSharpe = computeRollingSharpe(equityCurve, returns, rollingWindow, periodsPerYear, rfPerPeriod);
  const monthlyReturns = computeMonthlyReturns(equityCurve);
  const deflatedSharpePValue = computeDsrPValue(
    returns,
    sharpePerPeriod,
    nTrials,
    options.deflatedSharpeFn,
  );

  return {
    totalReturn, cagr, annualizedVolatility, sharpeRatio, sortinoRatio, calmarRatio,
    maxDrawdown: dd.maxDrawdown, maxDrawdownRecoveryDays: dd.maxDrawdownRecoveryDays,
    averageDrawdown: dd.averageDrawdown, rollingSharpe, monthlyReturns, deflatedSharpePValue,
  };
}

function computeRollingSharpe(
  curve: EquityPoint[],
  returns: number[],
  window: number,
  periodsPerYear: number,
  rfPerPeriod: number,
): RollingSharpePoint[] {
  const out: RollingSharpePoint[] = [];
  for (let i = window - 1; i < returns.length; i++) {
    const slice = returns.slice(i - window + 1, i + 1);
    const m = slice.reduce((s, r) => s + r, 0) / slice.length;
    const v = slice.reduce((s, r) => s + (r - m) ** 2, 0) / (slice.length - 1);
    const sd = Math.sqrt(v);
    out.push({
      timestamp: curve[i + 1].timestamp,
      sharpe: sd > 0 ? ((m - rfPerPeriod) / sd) * Math.sqrt(periodsPerYear) : 0,
    });
  }
  return out;
}

function computeMonthlyReturns(curve: EquityPoint[]): Record<string, number> {
  const byMonth = new Map<string, { start: number; end: number }>();
  let prevEquity: number | null = null;
  for (const point of curve) {
    const d = new Date(toTimestampMs(point.timestamp));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const existing = byMonth.get(key);
    if (!existing) {
      byMonth.set(key, { start: prevEquity ?? point.equity, end: point.equity });
    } else {
      existing.end = point.equity;
    }
    prevEquity = point.equity;
  }
  const result: Record<string, number> = {};
  for (const [month, { start, end }] of byMonth.entries()) {
    result[month] = start > 0 ? (end - start) / start : 0;
  }
  return result;
}

function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

function defaultPsrProbability(observedSharpe: number, sampleLength: number, nTrials: number): number {
  const srZero = nTrials > 1 ? Math.sqrt((2 * Math.log(nTrials)) / Math.max(2, sampleLength - 1)) : 0;
  const denom = Math.sqrt((1 + 0.5 * observedSharpe * observedSharpe) / Math.max(1, sampleLength - 1));
  if (!Number.isFinite(denom) || denom <= 0) return 0.5;
  return normalCdf((observedSharpe - srZero) / denom);
}

function computeDsrPValue(
  returns: number[],
  sharpePerPeriod: number,
  nTrials: number,
  deflatedSharpeFn?: DeflatedSharpeEvaluator,
): number | null {
  if (returns.length < 3 || !Number.isFinite(sharpePerPeriod)) return null;
  try {
    const trials = Math.max(1, Math.floor(nTrials));
    const prob = deflatedSharpeFn
      ? deflatedSharpeFn({ observedSharpe: sharpePerPeriod, nTrials: trials, sampleLength: returns.length }).probability
      : defaultPsrProbability(sharpePerPeriod, returns.length, trials);
    return Math.min(1, Math.max(0, 1 - prob));
  } catch {
    return null;
  }
}
