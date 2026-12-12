import { describe, expect, it } from 'vitest';
import type { MultiAssetShadowEntry } from '../multi-asset-shadow-ledger';
import {
  evaluateShadowLedgerOos,
  formatMultiAssetOosScorecard,
} from '../multi-asset-shadow-evaluator';

function makeFundingEntry(id: string, hoursAgo: number, nowMs: number, apr: number, notional = 40): MultiAssetShadowEntry {
  return {
    id,
    timestampIso: new Date(nowMs - hoursAgo * 3_600_000).toISOString(),
    liveTradingEnabled: false,
    mode: 'SHADOW_PAPER',
    dataMode: 'LIVE_PUBLIC_FEED',
    sleeve: 'CEX_PERP_FUNDING',
    instrument: 'BTC-PERP',
    direction: 'SHORT_HYPERLIQUID_LONG_BINANCE',
    notionalPaperUsd: notional,
    regimeState: 'LOW_VOL_BULL',
    metricSummary: `netAPR=${(apr * 100).toFixed(1)}%`,
  };
}

function makePairEntry(
  id: string,
  hoursAgo: number,
  nowMs: number,
  direction: 'SHORT_SPREAD' | 'LONG_SPREAD',
  entryPairRatio: number,
  notional = 20,
): MultiAssetShadowEntry {
  return {
    id,
    timestampIso: new Date(nowMs - hoursAgo * 3_600_000).toISOString(),
    liveTradingEnabled: false,
    mode: 'SHADOW_PAPER',
    dataMode: 'LIVE_PUBLIC_FEED',
    sleeve: 'CEX_STATARB_PAIRS',
    instrument: 'ETH/BTC',
    direction,
    notionalPaperUsd: notional,
    regimeState: 'LOW_VOL_BULL',
    metricSummary: 'z=2.4 beta=0.031',
    entryPairRatio,
  };
}

describe('multi-asset-shadow-evaluator (100% read-only OOS & 1.5x stress gates)', () => {
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');

  it('tracks open vs settled horizons, parses legacy netAPR, and computes Sleeve C directional MTM', () => {
    const entries: MultiAssetShadowEntry[] = [
      makeFundingEntry('f-open', 2, nowMs, 0.30, 100),      // < 8h -> open
      makeFundingEntry('f-settled', 48, nowMs, 0.50, 100),  // 48h @ 50% APR -> gross $0.274, fee $0.15 -> net +$0.12
      makePairEntry('p-open', 1, nowMs, 'SHORT_SPREAD', 0.035, 100), // < 4h -> open
      makePairEntry('p-win', 10, nowMs, 'SHORT_SPREAD', 0.035, 100), // ratio drops 0.035 -> 0.034 (+2.86% gross)
    ];

    const report = evaluateShadowLedgerOos(entries, { nowMs, currentPairRatio: 0.034 });
    expect(report.liveTradingEnabled).toBe(false);
    expect(report.allGatesPassed).toBe(false);

    const fund = report.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING')!;
    expect(fund.openCount).toBe(1);
    expect(fund.settledCount).toBe(1);
    expect(fund.netPnlUsd).toBeGreaterThan(0);
    expect(fund.stress15xPnlUsd).toBeGreaterThan(0);
    expect(fund.gateStatus).toBe('NEED_MORE_SAMPLES');

    const pair = report.sleeves.find((s) => s.sleeve === 'CEX_STATARB_PAIRS')!;
    expect(pair.openCount).toBe(1);
    expect(pair.settledCount).toBe(1);
    expect(pair.winRate).toBe(1);
    expect(pair.netPnlUsd).toBeGreaterThan(2.5);
    expect(pair.gateStatus).toBe('NEED_MORE_SAMPLES');

    const text = formatMultiAssetOosScorecard(report);
    expect(text).toContain('MULTI-ASSET SHADOW OOS SCORECARD');
    expect(text.length).toBeLessThan(600);
  });

  it('enforces >= 30 settled samples, FAIL_STRESS_15X, and PASS gates accurately', () => {
    // 30 funding trades @ 20% APR over 72h: gross = 100 * 0.20 * (72/8760) = $0.1644
    // net = $0.1644 - $0.15 = +$0.0144 (> 0), stress1.5x = $0.1644 - $0.225 = -$0.0606 (< 0 -> FAIL_STRESS_15X!)
    const stressFailEntries = Array.from({ length: 30 }, (_, i) =>
      makeFundingEntry(`sf-${i}`, 72, nowMs, 0.20, 100),
    );
    const stressReport = evaluateShadowLedgerOos(stressFailEntries, { nowMs });
    expect(stressReport.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING')?.gateStatus).toBe('FAIL_STRESS_15X');

    // 30 funding trades @ 60% APR + 30 winning stat-arb trades -> both PASS!
    const passingEntries: MultiAssetShadowEntry[] = [
      ...Array.from({ length: 30 }, (_, i) => makeFundingEntry(`pf-${i}`, 72, nowMs, 0.60, 100)),
      ...Array.from({ length: 30 }, (_, i) => makePairEntry(`pp-${i}`, 12, nowMs, 'LONG_SPREAD', 0.030, 100)),
    ];
    const passReport = evaluateShadowLedgerOos(passingEntries, { nowMs, currentPairRatio: 0.031 });
    expect(passReport.allGatesPassed).toBe(true);
    expect(passReport.sleeves.every((s) => s.gateStatus === 'PASS')).toBe(true);
  });

  it('marks Sleeve C entries as skippedUnpriced when currentPairRatio is unavailable', () => {
    const entries = [makePairEntry('p1', 10, nowMs, 'SHORT_SPREAD', 0.035, 100)];
    const report = evaluateShadowLedgerOos(entries, { nowMs, currentPairRatio: null });
    const pair = report.sleeves.find((s) => s.sleeve === 'CEX_STATARB_PAIRS')!;
    expect(pair.settledCount).toBe(0);
    expect(pair.skippedUnpriced).toBe(1);
  });
});
