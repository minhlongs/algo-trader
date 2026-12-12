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

  it('records both Sleeve B and Sleeve C signals, deduplicates within cooldown, and summarizes for Cockpit', async () => {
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
        { priceY: 3200, priceX: 92000 }, { priceY: 3202, priceX: 92050 },
        { priceY: 3199, priceX: 91980 }, { priceY: 3201, priceX: 92020 },
        { priceY: 3200, priceX: 92000 }, { priceY: 3201, priceX: 92010 },
        { priceY: 3199, priceX: 91990 }, { priceY: 3200, priceX: 92000 },
        { priceY: 3202, priceX: 92030 }, { priceY: 3420, priceX: 92000 },
      ],
    });

    const t0 = Date.parse('2026-12-12T03:00:00.000Z');
    const first = recordMultiAssetShadowSignals(scan, ledgerPath, { nowMs: t0, cooldownMs: 3600_000 });
    expect(first.recorded.map((e) => e.sleeve).sort()).toEqual(['CEX_PERP_FUNDING', 'CEX_STATARB_PAIRS']);
    expect(first.recorded.every((e) => e.liveTradingEnabled === false && e.mode === 'SHADOW_PAPER')).toBe(true);
    expect(first.skippedDuplicates).toBe(0);

    // Within 60m cooldown (including backward clock skew) -> all skipped as duplicates
    const second = recordMultiAssetShadowSignals(scan, ledgerPath, { nowMs: t0 - 5000, cooldownMs: 3600_000 });
    expect(second.recorded).toHaveLength(0);
    expect(second.skippedDuplicates).toBe(2);

    // After 60m cooldown -> recorded again
    const third = recordMultiAssetShadowSignals(scan, ledgerPath, { nowMs: t0 + 61 * 60_000, cooldownMs: 3600_000 });
    expect(third.recorded).toHaveLength(2);

    // Cockpit summary reads latest JSON + shadow count + staleness guard
    expect(readMultiAssetCockpitSummary(dir, t0)).toBeUndefined();
    fs.writeFileSync(latestPath, JSON.stringify({ ...scan, timestampIso: new Date(t0).toISOString() }), 'utf8');

    const fresh = readMultiAssetCockpitSummary(dir, t0 + 60_000);
    expect(fresh?.available).toBe(true);
    expect(fresh?.stale).toBe(false);
    expect(fresh?.shadowTradeCount).toBe(4);
    expect(fresh?.fundingSummary).toContain('BTC-PERP EXECUTE');

    const stale = readMultiAssetCockpitSummary(dir, t0 + 2 * 3600_000);
    expect(stale?.stale).toBe(true);
  });

  it('handles non-actionable scans without creating ledger and guards corrupted/NaN latest JSON', async () => {
    const dir = makeTempDir();
    const ledgerPath = path.join(dir, 'multi-asset-shadow-ledger.jsonl');
    const latestPath = path.join(dir, 'multi-asset-latest.json');

    const quietScan = await runMultiAssetSleeveScan({
      dataMode: 'INPUT_SNAPSHOT',
      totalPaperEquityUsd: 1000,
      dailyRealizedPnlUsd: 0,
      postureMode: 'CHINH_CHIEN',
      recentMarketReturns: [0.001, -0.001, 0.001],
      fundingQuotes: [],
      pairLabel: 'ETH/BTC',
      pairSeries: [],
    });
    const rec = recordMultiAssetShadowSignals(quietScan, ledgerPath);
    expect(rec.recorded).toHaveLength(0);
    expect(fs.existsSync(ledgerPath)).toBe(false);

    // Non-object JSON must return undefined
    fs.writeFileSync(latestPath, '[]', 'utf8');
    expect(readMultiAssetCockpitSummary(dir)).toBeUndefined();

    // Missing/NaN fields must never render NaN% APR or undefined
    fs.writeFileSync(
      latestPath,
      JSON.stringify({
        timestampIso: new Date().toISOString(),
        fundingBasis: { symbol: 'BTC-PERP', status: 'EXECUTE', netAnnualYield: 'bad' },
        statArbPair: { pair: 'ETH/BTC', signal: 'NEUTRAL', zScore: 'bad' },
      }),
      'utf8',
    );
    const sanitized = readMultiAssetCockpitSummary(dir);
    expect(sanitized?.fundingSummary).toBe('BTC-PERP EXECUTE n/a');
    expect(sanitized?.statArbSummary).toBe('ETH/BTC NEUTRAL z=n/a');
  });
});
