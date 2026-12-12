import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runMultiAssetSleeveScan } from '../multi-asset-sleeve-router';
import {
  readMultiAssetCockpitSummary,
  recordMultiAssetShadowSignals,
} from '../multi-asset-shadow-ledger';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-shadow-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('multi-asset-shadow-ledger (100% isolated $0 paper shadow)', () => {
  it('refuses DEMO_FIXTURE scans so synthetic fixtures never pollute shadow ledger', async () => {
    const dir = makeTempDir();
    const ledgerPath = path.join(dir, 'multi-asset-shadow-ledger.jsonl');
    const demoScan = await runMultiAssetSleeveScan({
      dataMode: 'DEMO_FIXTURE',
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 5,
      postureMode: 'CHINH_CHIEN',
      recentMarketReturns: [0.002, -0.001, 0.003, 0.001, -0.001],
      fundingQuotes: [
        { venueId: 'hyperliquid', symbol: 'BTC-PERP', fundingRate: 0.0002, fundingIntervalHours: 1, markPrice: 92000, takerFeeRate: 0.00035 },
        { venueId: 'binance', symbol: 'BTC-PERP', fundingRate: 0.0001, fundingIntervalHours: 8, markPrice: 92005, takerFeeRate: 0.0004 },
      ],
      pairLabel: 'ETH/BTC',
      pairSeries: [],
    });

    expect(() => recordMultiAssetShadowSignals(demoScan, ledgerPath)).toThrow(/DEMO_FIXTURE/);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it('records actionable LIVE_PUBLIC_FEED signals, deduplicates within cooldown, and summarizes for Cockpit', async () => {
    const dir = makeTempDir();
    const ledgerPath = path.join(dir, 'multi-asset-shadow-ledger.jsonl');
    const latestPath = path.join(dir, 'multi-asset-latest.json');

    const scan = await runMultiAssetSleeveScan({
      dataMode: 'LIVE_PUBLIC_FEED',
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 10,
      postureMode: 'CHINH_CHIEN',
      recentMarketReturns: [0.002, -0.001, 0.003, 0.001, -0.002, 0.002],
      fundingQuotes: [
        { venueId: 'hyperliquid', symbol: 'BTC-PERP', fundingRate: 0.00022, fundingIntervalHours: 1, markPrice: 92000, takerFeeRate: 0.00035 },
        { venueId: 'binance', symbol: 'BTC-PERP', fundingRate: 0.0001, fundingIntervalHours: 8, markPrice: 92005, takerFeeRate: 0.0004 },
      ],
      pairLabel: 'ETH/BTC',
      pairSeries: [
        { priceY: 3200, priceX: 92000 }, { priceY: 3201, priceX: 92010 },
        { priceY: 3199, priceX: 91990 }, { priceY: 3200, priceX: 92000 },
        { priceY: 3201, priceX: 92010 }, { priceY: 3200, priceX: 92000 },
        { priceY: 3440, priceX: 92000 },
      ],
    });

    const t0 = Date.parse('2026-12-12T03:00:00.000Z');
    const first = recordMultiAssetShadowSignals(scan, ledgerPath, { nowMs: t0, cooldownMs: 3600_000 });
    expect(first.recorded.length).toBeGreaterThanOrEqual(1);
    expect(first.recorded.every((e) => e.liveTradingEnabled === false && e.mode === 'SHADOW_PAPER')).toBe(true);
    expect(first.skippedDuplicates).toBe(0);

    // Within 60m cooldown -> all skipped as duplicates
    const second = recordMultiAssetShadowSignals(scan, ledgerPath, { nowMs: t0 + 10 * 60_000, cooldownMs: 3600_000 });
    expect(second.recorded).toHaveLength(0);
    expect(second.skippedDuplicates).toBe(first.recorded.length);

    // After 60m cooldown -> recorded again
    const third = recordMultiAssetShadowSignals(scan, ledgerPath, { nowMs: t0 + 61 * 60_000, cooldownMs: 3600_000 });
    expect(third.recorded.length).toBe(first.recorded.length);

    // Cockpit summary reads latest JSON + shadow count + staleness guard
    expect(readMultiAssetCockpitSummary(dir, t0)).toBeUndefined();
    fs.writeFileSync(latestPath, JSON.stringify({ ...scan, timestampIso: new Date(t0).toISOString() }), 'utf8');

    const fresh = readMultiAssetCockpitSummary(dir, t0 + 60_000);
    expect(fresh?.available).toBe(true);
    expect(fresh?.stale).toBe(false);
    expect(fresh?.shadowTradeCount).toBe(first.recorded.length * 2);
    expect(fresh?.fundingSummary).toContain('BTC-PERP EXECUTE');

    const stale = readMultiAssetCockpitSummary(dir, t0 + 2 * 3600_000);
    expect(stale?.stale).toBe(true);
  });
});
