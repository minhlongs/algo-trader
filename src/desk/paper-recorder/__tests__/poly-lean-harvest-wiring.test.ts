import { describe, expect, it } from 'vitest';
import { buildPolyInsightLedgerSummary } from '../poly-insight-ledger-bridge';
import { buildPolyTearsheetBundle } from '../poly-tearsheet-exporter';
import { optimizePolyReaParameters } from '../poly-rea-euler-optimizer';
import type { PaperTradeRow } from '../sqlite-paper-store-types';

function makeTrade(overrides: Partial<PaperTradeRow> & { id: string }): PaperTradeRow {
  return {
    market_id: `mkt-${overrides.id}`,
    side: 'YES',
    size_usd: 10,
    entry_price: 0.65,
    exit_price: 1.0,
    pnl: 5.38,
    strategy: 'sports-flb-passive-maker',
    source: 'paper',
    confidence: 0.72,
    status: 'closed',
    created_at: 1_797_000_000_000,
    closed_at: 1_797_003_600_000,
    resolution_source: 'clob-api',
    resolved_outcome: 'YES',
    est_prob: 0.75,
    thesis: null,
    theme: 'sports',
    taker_fee: 0,
    slippage_bps: 0,
    venue: 'polymarket',
    mode: 'shadow',
    mtm_price: null,
    mtm_pnl: null,
    clv_bps: null,
    mtm_updated_at: null,
    exit_reason: 'resolved',
    ...overrides,
  };
}

describe('PolyKit x QuantConnect/Lean 4-Pillar Wiring', () => {
  it('Pillar 1: buildPolyInsightLedgerSummary scores YES/NO settled & open trades via BinaryMarketBrierClvScorer', () => {
    const trades: PaperTradeRow[] = [
      makeTrade({
        id: 't-yes-win',
        side: 'YES',
        entry_price: 0.60,
        est_prob: 0.80,
        resolved_outcome: 'YES',
        exit_price: 1.0,
        pnl: 6.67,
      }),
      makeTrade({
        id: 't-no-win',
        side: 'NO',
        entry_price: 0.70, // YES market price = 0.30
        est_prob: 0.20, // P(YES) = 0.20 -> P(NO) = 0.80
        resolved_outcome: 'NO',
        exit_price: 1.0,
        pnl: 4.29,
      }),
      makeTrade({
        id: 't-open',
        strategy: 'barrier-vol-quant',
        status: 'open',
        exit_price: null,
        pnl: null,
        created_at: 1_796_800_000_000, // > 48h old — must remain active, NEVER prematurely finalized as closed
        closed_at: null,
        resolved_outcome: null,
        entry_price: 0.55,
        est_prob: 0.65,
        mtm_price: 0.62,
        mtm_updated_at: 1_797_001_000_000,
      }),
    ];

    const report = buildPolyInsightLedgerSummary(trades, { nowMs: 1_797_004_000_000 });
    expect(report.totalTrades).toBe(3);
    expect(report.closedCount).toBe(2);
    expect(report.activeCount).toBe(1);

    const sportsArm = report.byArm.find((a) => a.sourceModel === 'sports-flb-passive-maker');
    expect(sportsArm).toBeDefined();
    expect(sportsArm?.scoredInsights).toBe(2);
    // Both t-yes-win ((0.8-1)^2 = 0.04) and t-no-win ((0.2-0)^2 = 0.04) -> avg Brier = 0.04
    expect(sportsArm?.avgBrierScore).toBeCloseTo(0.04, 4);
    // Both trades won: YES CLV = +4000bp, NO CLV = +3000bp -> avg = +3500bp
    expect(sportsArm?.avgClvBps).toBeCloseTo(3500, 1);
    expect(sportsArm?.hitRate).toBe(1);
  });

  it('Pillar 2: buildPolyTearsheetBundle produces JSON, Markdown, HTML with TradeBuilder + ArmInsights and guards NaN/Infinity', () => {
    const baseTs = 1_797_000_000_000;
    const trades: PaperTradeRow[] = [
      makeTrade({ id: 'w1', mode: 'active', pnl: 8.5, exit_price: null, taker_fee: 0.015, created_at: baseTs, closed_at: baseTs + 3_600_000 }),
      makeTrade({ id: 'w2', mode: 'shadow', pnl: 5.0, exit_price: 1.0, taker_fee: Number.NaN, created_at: baseTs + 7_200_000, closed_at: baseTs + 10_800_000 }),
      makeTrade({ id: 'l1', mode: 'shadow', pnl: -10.0, exit_price: 0.0, resolved_outcome: 'NO', created_at: baseTs + 14_400_000, closed_at: baseTs + 18_000_000 }),
      makeTrade({ id: 'bad-inf', mode: 'shadow', entry_price: Number.POSITIVE_INFINITY, size_usd: 10, pnl: 0, created_at: baseTs + 19_000_000, closed_at: baseTs + 19_500_000 }),
    ];

    const bundle = buildPolyTearsheetBundle(trades, { initialBankrollUsd: 1000, nowMs: baseTs + 20_000_000 });
    expect(bundle.counts.activeClosed).toBe(1);
    expect(bundle.counts.shadowClosed).toBe(3);
    expect(bundle.counts.wins).toBe(2);
    expect(bundle.counts.losses).toBe(1);
    expect(bundle.closedTrades[0].netPnl).toBeCloseTo(8.5, 4);
    expect(bundle.report.json.sections.armInsights).toBeDefined();
    expect(bundle.report.markdown).toContain('Per-Arm Binary Insights (Brier & CLV)');
    expect(bundle.report.html).toContain('sports-flb-passive-maker');
  });

  it('Pillar 3: optimizePolyReaParameters enforces >= 0.50 floor, hard constraints, and DSR trial penalty', async () => {
    const baseTs = 1_797_000_000_000;
    const rows: PaperTradeRow[] = [];
    // 36 winning/high-edge favorite trades at 0.64-0.78
    for (let i = 0; i < 36; i++) {
      const isWin = i % 6 !== 0; // 30/36 = 83.3% win rate
      rows.push(
        makeTrade({
          id: `fav-${i}`,
          entry_price: 0.64 + (i % 4) * 0.03,
          confidence: 0.70,
          pnl: isWin ? 4.5 : -6.0,
          exit_price: isWin ? 1.0 : 0.0,
          resolved_outcome: isWin ? 'YES' : 'NO',
          created_at: baseTs + i * 3_600_000,
          closed_at: baseTs + (i + 1) * 3_600_000,
        }),
      );
    }
    // 12 losing sub-0.60 trades that optimizer should filter out
    for (let i = 0; i < 12; i++) {
      rows.push(
        makeTrade({
          id: `weak-${i}`,
          entry_price: 0.52,
          confidence: 0.40,
          pnl: -10.0,
          exit_price: 0.0,
          resolved_outcome: 'NO',
          created_at: baseTs + (40 + i) * 3_600_000,
          closed_at: baseTs + (41 + i) * 3_600_000,
        }),
      );
    }

    const res = await optimizePolyReaParameters(rows, {
      minTrades: 30,
      maxDrawdown: 0.15,
      minWinRate: 0.60,
      maxPasses: 2,
      maxEvaluations: 120,
    });
    expect(res.summary.totalEvaluations).toBeGreaterThan(0);
    expect(res.bestParams).not.toBeNull();
    expect((res.bestParams?.minEntryPrice ?? 0)).toBeGreaterThanOrEqual(0.50);
    expect(res.summary.best?.metrics.trades).toBeGreaterThanOrEqual(30);
    expect(res.summary.best?.metrics.winRate).toBeGreaterThanOrEqual(0.60);
    expect(res.summary.deflatedSharpe).not.toBeNull();
  });
});
