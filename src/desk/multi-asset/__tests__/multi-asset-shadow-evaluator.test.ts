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
  instrument = 'ETH/BTC',
): MultiAssetShadowEntry {
  return {
    id,
    timestampIso: new Date(nowMs - hoursAgo * 3_600_000).toISOString(),
    liveTradingEnabled: false,
    mode: 'SHADOW_PAPER',
    dataMode: 'LIVE_PUBLIC_FEED',
    sleeve: 'CEX_STATARB_PAIRS',
    instrument,
    direction,
    notionalPaperUsd: notional,
    regimeState: 'LOW_VOL_BULL',
    metricSummary: 'z=2.4 beta=0.031',
    entryPairRatio,
  };
}

describe('multi-asset-shadow-evaluator (100% read-only OOS & 1.5x stress gates)', () => {
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');

  it('tracks open vs settled horizons, parses legacy netAPR without double-counting 1x fees, and matches pair by instrument', () => {
    const entries: MultiAssetShadowEntry[] = [
      makeFundingEntry('f-open', 2, nowMs, 0.30, 100),      // < 8h -> open
      makeFundingEntry('f-settled', 48, nowMs, 0.25, 100),  // 48h @ 25% netAPR -> net $0.137, +0.5x shock $0.075 -> stress +$0.062
      makePairEntry('p-open', 1, nowMs, 'SHORT_SPREAD', 0.035, 100),
      makePairEntry('p-win', 10, nowMs, 'SHORT_SPREAD', 0.035, 100, 'ETH/BTC'),
      makePairEntry('p-other', 10, nowMs, 'SHORT_SPREAD', 0.002, 100, 'SOL/BTC'), // unmatched pair -> skippedUnpriced
      makeFundingEntry('f-future', -2, nowMs, 0.25, 100),   // future timestamp -> skippedUnpriced
    ];

    const report = evaluateShadowLedgerOos(entries, { nowMs, currentPairRatios: { 'ETH/BTC': 0.034 } });
    expect(report.liveTradingEnabled).toBe(false);
    expect(report.allGatesPassed).toBe(false);

    const fund = report.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING')!;
    expect(fund.openCount).toBe(1);
    expect(fund.settledCount).toBe(1);
    expect(fund.skippedUnpriced).toBe(1);
    expect(fund.netPnlUsd).toBeGreaterThan(0);
    expect(fund.stress15xPnlUsd).toBeGreaterThan(0);
    expect(fund.gateStatus).toBe('NEED_MORE_SAMPLES');

    const pair = report.sleeves.find((s) => s.sleeve === 'CEX_STATARB_PAIRS')!;
    expect(pair.openCount).toBe(1);
    expect(pair.settledCount).toBe(1);
    expect(pair.skippedUnpriced).toBe(1);
    expect(pair.winRate).toBe(1);
    expect(pair.netPnlUsd).toBeGreaterThan(2.5);

    const text = formatMultiAssetOosScorecard(report);
    expect(text).toContain('MULTI-ASSET SHADOW OOS SCORECARD');
    expect(text).toContain('skip=1');
    expect(text.length).toBeLessThan(600);
  });

  it('enforces >= 30 settled samples, FAIL_STRESS_15X, and PASS gates accurately', () => {
    // 30 funding trades @ 8% netAPR over 72h: net = 100 * 0.08 * (72/8760) = $0.0658 (> 0)
    // incremental +0.5x shock = $0.075 -> stress15x = -$0.0092 (< 0 -> FAIL_STRESS_15X)
    const stressFailEntries = Array.from({ length: 30 }, (_, i) =>
      makeFundingEntry(`sf-${i}`, 72, nowMs, 0.08, 100),
    );
    const stressReport = evaluateShadowLedgerOos(stressFailEntries, { nowMs });
    expect(stressReport.sleeves.find((s) => s.sleeve === 'CEX_PERP_FUNDING')?.gateStatus).toBe('FAIL_STRESS_15X');

    // 30 funding trades @ 15% netAPR + 30 winning stat-arb trades -> both PASS!
    const passingEntries: MultiAssetShadowEntry[] = [
      ...Array.from({ length: 30 }, (_, i) => makeFundingEntry(`pf-${i}`, 72, nowMs, 0.15, 100)),
      ...Array.from({ length: 30 }, (_, i) => makePairEntry(`pp-${i}`, 12, nowMs, 'LONG_SPREAD', 0.030, 100)),
    ];
    const passReport = evaluateShadowLedgerOos(passingEntries, { nowMs, currentPairRatios: { 'ETH/BTC': 0.031 } });
    expect(passReport.allGatesPassed).toBe(true);
    expect(passReport.sleeves.every((s) => s.gateStatus === 'PASS')).toBe(true);
  });
});
