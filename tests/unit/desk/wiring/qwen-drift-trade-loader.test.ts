import { describe, expect, it, vi } from 'vitest';
import {
  ExperienceLibrary,
  InMemoryExperienceStore,
} from '../../../../src/desk/harness';
import { fetchClosedTradesForDrift, type DriftTradeQueryFn } from '../../../../src/desk/wiring/qwen-drift-trade-loader';
import { runDriftHarnessOptimization } from '../../../../src/desk/wiring/qwen-drift-harness-optimizer';

describe('fetchClosedTradesForDrift & drift integration (PR 4)', () => {
  it('maps valid paper_trades_v3 rows into ClosedTrade[] and skips corrupted rows', async () => {
    const mockQuery: DriftTradeQueryFn = vi.fn(async <T extends Record<string, unknown>>() => ({
      rows: [
        {
          id: 't1',
          market_id: 'btc-100k',
          side: 'YES',
          size_usd: 50,
          entry_price: 0.5,
          exit_price: 0.65,
          pnl: 15,
          strategy: 'simple-arb',
          created_at: 1_700_000_000_000,
          closed_at: 1_700_000_600_000,
        },
        {
          id: 't2',
          market_id: 'eth-5k',
          side: 'NO',
          size_usd: 40,
          entry_price: 0.4,
          exit_price: 0.45,
          pnl: -5,
          strategy: 'simple-arb',
          created_at: 1_700_001_000_000,
          closed_at: 1_700_001_500_000,
        },
        {
          id: 't-bad',
          market_id: 'corrupt',
          side: 'YES',
          size_usd: 0,
          entry_price: 0,
          exit_price: null,
          pnl: null,
          strategy: 'simple-arb',
          created_at: 1_700_002_000_000,
          closed_at: 1_700_002_100_000,
        },
      ] as unknown as T[],
    }));

    const trades = await fetchClosedTradesForDrift('qwen-btc-poly', 1_699_999_000_000, 50, mockQuery);
    expect(trades).toHaveLength(2);
    expect(trades[0].direction).toBe('LONG');
    expect(trades[0].quantity).toBe(100);
    expect(trades[0].isWin).toBe(true);
    expect(trades[1].direction).toBe('SHORT');
    expect(trades[1].netPnl).toBe(-5);
    expect(trades[1].isWin).toBe(false);

    // Feeds cleanly into empirical runDriftHarnessOptimization
    const lib = new ExperienceLibrary(new InMemoryExperienceStore());
    const report = await runDriftHarnessOptimization({
      source: 'qwen-btc-poly',
      metrics: {
        signalCount: 30,
        closedTradeCount: 2,
        winRate: 0.4,
        sharpe: 0.2,
        windowStartMs: 1_699_999_000_000,
        windowEndMs: 1_700_002_000_000,
      },
      triggerReasons: ['win_rate_below_threshold'],
      trades,
      experienceLibrary: lib,
    });
    expect(report.ledgerSummary.rolloutCount).toBe(4);
    expect(report.ledgerSummary.sessionCount).toBe(3);
  });

  it('fails closed returning [] on database query error', async () => {
    const failingQuery: DriftTradeQueryFn = vi.fn(async () => {
      throw new Error('PG connection refused');
    });
    const trades = await fetchClosedTradesForDrift('qwen-btc-poly', 1_700_000_000_000, 50, failingQuery);
    expect(trades).toEqual([]);
  });
});
