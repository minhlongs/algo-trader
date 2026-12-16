/**
 * StrategyLabAgent — empirical backtest validation, harness-backed ranking,
 * and anonymized tie-breaking selection (replaces hardcoded mock Sharpe stubs).
 */

import { logger } from '../shared/utils/logger';
import {
  BudgetLedger,
  createDefaultHarnessConfig,
  evaluateTradesEmpirically,
  selectWinner,
  type AnonymizedTieBreaker,
  type EmpiricalEvaluationInput,
  type HarnessRolloutResult,
  type SelectionOutcome,
} from '../desk/harness';
import type { BacktestResult, StrategyRankEntry } from './types/strategy-lab-types';

export interface StrategyValidationThresholds {
  minSharpe?: number;
  minWinRate?: number;
  maxDrawdown?: number;
  minTrades?: number;
}

const DEFAULT_MIN_SHARPE = 1.0;
const DEFAULT_MIN_WIN_RATE = 0.5;
const DEFAULT_MAX_DRAWDOWN = 0.25;
const DEFAULT_MIN_TRADES = 1;

export class StrategyLabAgent {
  private readonly strategyData = new Map<string, EmpiricalEvaluationInput>();
  private readonly thresholds: Required<StrategyValidationThresholds>;

  constructor(thresholds: StrategyValidationThresholds = {}) {
    this.thresholds = {
      minSharpe: thresholds.minSharpe ?? DEFAULT_MIN_SHARPE,
      minWinRate: thresholds.minWinRate ?? DEFAULT_MIN_WIN_RATE,
      maxDrawdown: thresholds.maxDrawdown ?? DEFAULT_MAX_DRAWDOWN,
      minTrades: thresholds.minTrades ?? DEFAULT_MIN_TRADES,
    };
  }

  /** Register historical closed trades / equity curve / binary insights for a strategy. */
  registerStrategyData(strategyId: string, input: EmpiricalEvaluationInput): void {
    this.strategyData.set(strategyId, input);
  }

  /**
   * Run empirical backtest validation using real TradeStatistics, PortfolioStatistics,
   * and optional BinaryMarketBrierClvScorer metrics. Fails closed when no trade data exists.
   */
  validateStrategy(
    strategyId: string,
    input?: EmpiricalEvaluationInput,
  ): BacktestResult {
    const data = input ?? this.strategyData.get(strategyId);
    if (!data || data.trades.length === 0) {
      logger.warn('[StrategyLab] No trade history available; failing closed', { strategyId });
      return {
        strategyId,
        sharpe: 0,
        maxDrawdown: 0,
        winRate: 0,
        totalTrades: 0,
        passed: false,
      };
    }

    const metrics = evaluateTradesEmpirically(data);
    const sharpe = Number((metrics.sharpe ?? 0).toFixed(4));
    const winRate = Number((metrics.winRate ?? 0).toFixed(4));
    const maxDrawdown = Number((metrics.maxDrawdown ?? 0).toFixed(4));
    const totalTrades = metrics.sampleCount ?? data.trades.length;
    const passed =
      totalTrades >= this.thresholds.minTrades &&
      sharpe > this.thresholds.minSharpe &&
      winRate > this.thresholds.minWinRate &&
      maxDrawdown <= this.thresholds.maxDrawdown;

    logger.info('[StrategyLab] Empirical backtest complete', {
      strategyId,
      sharpe,
      winRate,
      maxDrawdown,
      totalTrades,
      empiricalScore: metrics.empiricalScore,
      passed,
    });

    return {
      strategyId,
      sharpe,
      maxDrawdown,
      winRate,
      totalTrades,
      passed,
    };
  }

  /**
   * Re-rank strategies empirically by Sharpe descending (then winRate, then strategyId)
   * while accounting every evaluation in BudgetLedger.
   */
  reRankStrategies(
    strategyIds: string[],
    inputsByStrategy?: Readonly<Record<string, EmpiricalEvaluationInput>>,
  ): StrategyRankEntry[] {
    if (strategyIds.length === 0) {
      return [];
    }

    const ledger = new BudgetLedger();
    const evaluated = strategyIds.map((id, idx) => {
      const result = this.validateStrategy(id, inputsByStrategy?.[id]);
      ledger.recordRollout({
        label: `rank:${idx}:${id}`,
        costUsd: 0,
        tokensUsed: 0,
        cached: false,
        attempts: 1,
      });
      return result;
    });

    evaluated.sort((a, b) => {
      if (b.sharpe !== a.sharpe) return b.sharpe - a.sharpe;
      if (b.winRate !== a.winRate) return b.winRate - a.winRate;
      return a.strategyId.localeCompare(b.strategyId);
    });

    const ranked: StrategyRankEntry[] = evaluated.map((entry, index) => ({
      strategyId: entry.strategyId,
      sharpe: entry.sharpe,
      winRate: entry.winRate,
      rank: index + 1,
    }));

    logger.info('[StrategyLab] Empirical rankings updated', {
      count: ranked.length,
      topStrategy: ranked[0]?.strategyId,
      topSharpe: ranked[0]?.sharpe,
      rollouts: ledger.getSummary().rolloutCount,
    });

    return ranked;
  }

  /**
   * Select the best strategy using Harness² empirical-first ranking with SHA-1
   * anonymized tie-breaking (`selectWinner`) and BudgetLedger accounting.
   */
  async selectBestStrategyWithHarness(
    taskId: string,
    strategyIds: string[],
    inputsByStrategy?: Readonly<Record<string, EmpiricalEvaluationInput>>,
    tieBreaker?: AnonymizedTieBreaker,
  ): Promise<SelectionOutcome> {
    const uniqueIds = Array.from(new Set(strategyIds));
    if (uniqueIds.length === 0) {
      throw new Error('Cannot select best strategy from an empty list');
    }

    const ledger = new BudgetLedger();
    const candidates: HarnessRolloutResult[] = uniqueIds.map((id) => {
      const data = inputsByStrategy?.[id] ?? this.strategyData.get(id);
      const metrics = data ? evaluateTradesEmpirically(data) : undefined;
      const valid = Boolean(data && data.trades.length > 0 && metrics);

      ledger.recordRollout({
        label: id,
        costUsd: 0,
        tokensUsed: 0,
        cached: false,
        attempts: 1,
      });

      return {
        label: id,
        config: createDefaultHarnessConfig(`strategy:${id}`, id),
        valid,
        outputSummary: valid
          ? `${id}: score=${metrics!.empiricalScore.toFixed(4)} sharpe=${(metrics!.sharpe ?? 0).toFixed(3)} winRate=${(metrics!.winRate ?? 0).toFixed(3)}`
          : '',
        metrics,
        costUsd: 0,
        tokensUsed: 0,
      };
    });

    return selectWinner({
      taskId,
      k: 1,
      mode: 'parallel',
      baseLabel: uniqueIds[0],
      candidates,
      tieBreaker,
    });
  }

  /** Publish an approved strategy to the signal feed. */
  publishStrategy(strategyId: string): void {
    logger.info('[StrategyLab] Strategy published to signal feed', { strategyId });
  }
}
