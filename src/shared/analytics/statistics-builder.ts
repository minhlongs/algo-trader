/**
 * Statistics Builder — Portfolio Statistics & Re-exported Trade Statistics
 *
 * Adapted from QuantConnect/Lean `StatisticsBuilder` (Apache-2.0 License).
 * Computes PortfolioStatistics (CAGR, Sharpe, Sortino, Calmar, rolling Sharpe,
 * monthly returns, and Deflated Sharpe p-value) and re-exports TradeStatistics.
 */

import type { ClosedTrade } from './trade-builder';
import { computeDrawdownMetrics, toTimestampMs, type EquityPoint } from './drawdown-metrics';
import {
  computeDeflatedSharpePValue,
  type DeflatedSharpeEvaluator,
  type DeflatedSharpeEvaluatorInput,
} from './dsr-math';

export { buildTradeStatistics, type TradeStatistics } from './trade-statistics-builder';
export type { DeflatedSharpeEvaluator, DeflatedSharpeEvaluatorInput };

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
const MIN_CAGR_DAYS = 30;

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
  const cagr =
    elapsedDays >= MIN_CAGR_DAYS && years > 0 && first > 0 && last > 0
      ? Math.pow(last / first, 1 / years) - 1
      : totalReturn;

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
  const deflatedSharpePValue = computeDeflatedSharpePValue(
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
