/** StrategyLabAgent empirical evaluation & harness ranking unit tests */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { StrategyLabAgent } from '../../src/agentic/strategy-lab';
import type { ClosedTrade, EquityPoint } from '../../src/shared/analytics';

function makeTrade(netPnl: number, idx: number, fees = 0.2): ClosedTrade {
  return {
    symbol: 'POLY-BTC-YES',
    direction: 'LONG',
    entryTimeMs: 1_700_000_000_000 + idx * 3_600_000,
    exitTimeMs: 1_700_000_000_000 + idx * 3_600_000 + 1_800_000,
    durationMs: 1_800_000,
    entryPrice: 0.45,
    exitPrice: netPnl >= 0 ? 0.55 : 0.35,
    quantity: 100,
    grossPnl: netPnl + fees,
    fees,
    netPnl,
    mae: netPnl < 0 ? netPnl : -1,
    mfe: netPnl > 0 ? netPnl : 1,
    endTradeDrawdown: netPnl < 0 ? netPnl - 1 : 0,
    isWin: netPnl > 0,
  };
}

function makeEquityCurve(values: number[]): EquityPoint[] {
  return values.map((equity, i) => ({
    timestamp: 1_700_000_000_000 + i * 86_400_000,
    equity,
  }));
}

describe('StrategyLabAgent (empirical + Harness²)', () => {
  let agent: StrategyLabAgent;

  beforeEach(() => {
    agent = new StrategyLabAgent();
    vi.clearAllMocks();
  });

  describe('validateStrategy', () => {
    it('fails closed with zero metrics when no trade data is registered', () => {
      const result = agent.validateStrategy('strat-missing');
      expect(result).toEqual({
        strategyId: 'strat-missing',
        sharpe: 0,
        maxDrawdown: 0,
        winRate: 0,
        totalTrades: 0,
        passed: false,
      });
    });

    it('computes real empirical Sharpe, winRate, and drawdown from closed trades + equity curve', () => {
      const strongTrades = [
        makeTrade(18, 0),
        makeTrade(22, 1),
        makeTrade(15, 2),
        makeTrade(-4, 3),
        makeTrade(25, 4),
        makeTrade(19, 5),
      ];
      const equityCurve = makeEquityCurve([1000, 1018, 1040, 1055, 1051, 1076, 1095]);

      const result = agent.validateStrategy('strat-btc', {
        trades: strongTrades,
        equityCurve,
      });

      expect(result.strategyId).toBe('strat-btc');
      expect(result.totalTrades).toBe(6);
      expect(result.winRate).toBeCloseTo(5 / 6, 3);
      expect(result.sharpe).toBeGreaterThan(1.0);
      expect(result.maxDrawdown).toBeLessThan(0.05);
      expect(result.passed).toBe(true);
    });

    it('rejects losing strategies empirically', () => {
      const weakTrades = [
        makeTrade(-20, 0),
        makeTrade(-15, 1),
        makeTrade(5, 2),
        makeTrade(-18, 3),
      ];
      const equityCurve = makeEquityCurve([1000, 980, 965, 970, 952]);
      const result = agent.validateStrategy('strat-weak', {
        trades: weakTrades,
        equityCurve,
      });

      expect(result.passed).toBe(false);
      expect(result.sharpe).toBeLessThan(0);
      expect(result.winRate).toBe(0.25);
    });
  });

  describe('reRankStrategies', () => {
    it('ranks strategies empirically by Sharpe descending', () => {
      const weak = {
        trades: [makeTrade(-10, 0), makeTrade(-5, 1), makeTrade(4, 2)],
        equityCurve: makeEquityCurve([1000, 990, 985, 989]),
      };
      const strong = {
        trades: [makeTrade(20, 0), makeTrade(25, 1), makeTrade(18, 2), makeTrade(-2, 3)],
        equityCurve: makeEquityCurve([1000, 1020, 1045, 1063, 1061]),
      };

      const ranked = agent.reRankStrategies(['weak', 'strong', 'empty'], {
        weak,
        strong,
      });

      expect(ranked.map((r) => r.strategyId)).toEqual(['strong', 'empty', 'weak']);
      expect(ranked[0].rank).toBe(1);
      expect(ranked[0].sharpe).toBeGreaterThan(ranked[2].sharpe);
    });

    it('returns empty array for empty input', () => {
      expect(agent.reRankStrategies([])).toEqual([]);
    });
  });

  describe('selectBestStrategyWithHarness', () => {
    it('selects empirically superior strategy and supports anonymized tie-breaking', async () => {
      const s1 = {
        trades: [makeTrade(12, 0), makeTrade(14, 1), makeTrade(10, 2)],
        equityCurve: makeEquityCurve([1000, 1012, 1026, 1036]),
      };
      const s2 = {
        trades: [makeTrade(12, 0), makeTrade(14, 1), makeTrade(10, 2)],
        equityCurve: makeEquityCurve([1000, 1012, 1026, 1036]),
      };

      const outcome = await agent.selectBestStrategyWithHarness(
        'weekly-select',
        ['strat-a', 'strat-b'],
        { 'strat-a': s1, 'strat-b': s2 },
        (pool) => ({
          winnerAnonymousId: pool.find((p) => p.originalLabel === 'strat-b')!.anonymousId,
          rationale: 'Lower operational complexity on tie',
        }),
      );

      expect(outcome.method).toBe('tie-breaker');
      expect(outcome.winner.label).toBe('strat-b');

      // Duplicate strategy IDs are deduplicated safely without BudgetLedger DUPLICATE_LABEL crash
      const deduped = await agent.selectBestStrategyWithHarness(
        'weekly-dedup',
        ['strat-a', 'strat-a', 'strat-b'],
        { 'strat-a': s1, 'strat-b': s2 },
      );
      expect(deduped.winner.label).toBe('strat-a');
    });
  });

  describe('publishStrategy', () => {
    it('logs publish event without throwing', () => {
      expect(() => agent.publishStrategy('strat-pub')).not.toThrow();
    });
  });
});
