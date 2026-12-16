/**
 * Trade Statistics Builder
 *
 * Adapted from QuantConnect/Lean `TradeStatistics` (Apache-2.0 License).
 * Computes win/loss rates, profit factor, expectancy, MAE/MFE averages,
 * consecutive streaks, and per-trade Sharpe from closed round-trip trades.
 */

import type { ClosedTrade } from './trade-builder';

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
