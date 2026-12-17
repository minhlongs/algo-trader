import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { runDaemonAnchorScanners } from '../poly-quant-daemon-anchor-scanners';
import { matchesMarketShard } from '../poly-realtime-streamer-engine-universe';
import { StreamerCore } from '../poly-realtime-streamer-engine-core';
import type { TrackedMarket } from '../poly-realtime-streamer-watch-types';
import { SqlitePaperStore } from '../sqlite-paper-store';

function makeTrackedMarket(conditionId: string, question: string): TrackedMarket {
  return {
    conditionId,
    question,
    description: question,
    endDateIso: new Date(Date.now() + 48 * 3600_000).toISOString(),
    yesTokenId: `${conditionId}-yes`,
    noTokenId: `${conditionId}-no`,
    yesBestBid: 0.40,
    yesBestAsk: 0.42,
    noBestBid: 0.57,
    noBestAsk: 0.59,
    liquidity: 15_000,
    volume24hr: 25_000,
    lastBookAt: Date.now(),
  };
}

describe('PolyKit 2-node anchor sharding & blotter mode', () => {
  it('partitions weather-metar and cross-venue-price-transfer disjointly across shard 0/2 and 1/2', async () => {
    const condShard0 = '0x02b671aa717d912f7cfaebfd9138c716f9000b00000000000000000000000900';
    const condShard1 = '0x0286280ecd3f3078fc74b621c236eeb78b000b00000000000000000000000500';
    expect(matchesMarketShard(condShard0, 0, 2)).toBe(true);
    expect(matchesMarketShard(condShard0, 1, 2)).toBe(false);
    expect(matchesMarketShard(condShard1, 0, 2)).toBe(false);
    expect(matchesMarketShard(condShard1, 1, 2)).toBe(true);
    expect(matchesMarketShard(condShard0, 0, 1)).toBe(true);
    expect(matchesMarketShard(condShard1, 0, 1)).toBe(true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-shard-test-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.now();
    const markets = new Map<string, TrackedMarket>([
      [condShard0, makeTrackedMarket(condShard0, 'Will Federal Reserve cut interest rates in March 2027?')],
      [condShard1, makeTrackedMarket(condShard1, 'Will Bank of England cut interest rates in April 2027?')],
    ]);

    const weatherSignals = [condShard0, condShard1].map((conditionId, idx) => ({
      conditionId,
      question: `Weather bucket ${idx}`,
      city: idx === 0 ? 'Buenos Aires' : 'Seoul',
      icao: idx === 0 ? 'SAEZ' : 'RKSI',
      targetDateIso: '2026-12-18',
      utcOffsetSeconds: 0,
      bucketLabel: '20-21C',
      edgeKind: 'ENSEMBLE_EDGE' as const,
      yesTokenId: `${conditionId}-yes`,
      noTokenId: `${conditionId}-no`,
      modelProbYes: 0.72,
      ensembleMean: 20.5,
      unit: 'C',
      edgeBps: 900,
      leadDays: 1,
    }));

    const kalshiMarkets = [
      {
        ticker: 'FED-MAR-2027',
        title: 'Will Federal Reserve cut interest rates in March 2027?',
        yesBid: 0.64,
        yesAsk: 0.66,
        yesMid: 0.65,
        closeTime: new Date(now + 48 * 3600_000).toISOString(),
        observedAtMs: now,
      },
      {
        ticker: 'BOE-APR-2027',
        title: 'Will Bank of England cut interest rates in April 2027?',
        yesBid: 0.64,
        yesAsk: 0.66,
        yesMid: 0.65,
        closeTime: new Date(now + 48 * 3600_000).toISOString(),
        observedAtMs: now,
      },
    ];

    const deps = {
      weatherScanner: async () => ({ signals: weatherSignals }),
      westernScanner: async () => ({ signals: [] }),
      kalshiLoader: async () => kalshiMarkets,
    } as unknown as NonNullable<Parameters<typeof runDaemonAnchorScanners>[4]>['deps'];

    const shard0Hits: string[] = [];
    const shard1Hits: string[] = [];
    const singleNodeHits: string[] = [];

    await runDaemonAnchorScanners(
      store,
      markets,
      new Map(),
      async (c) => {
        shard0Hits.push(`${c.strategyArm}:${c.conditionId}`);
        return { entered: true };
      },
      { nowMs: now, deps, shardIndex: 0, shardTotal: 2 },
    );

    await runDaemonAnchorScanners(
      store,
      markets,
      new Map(),
      async (c) => {
        shard1Hits.push(`${c.strategyArm}:${c.conditionId}`);
        return { entered: true };
      },
      { nowMs: now, deps, shardIndex: 1, shardTotal: 2 },
    );

    await runDaemonAnchorScanners(
      store,
      markets,
      new Map(),
      async (c) => {
        singleNodeHits.push(`${c.strategyArm}:${c.conditionId}`);
        return { entered: true };
      },
      { nowMs: now, deps, shardIndex: 0, shardTotal: 1 },
    );

    // Zero overlap between shard 0/2 and shard 1/2
    const overlap = shard0Hits.filter((k) => shard1Hits.includes(k));
    expect(overlap).toEqual([]);
    expect(shard0Hits.some((k) => k === `weather-metar:${condShard0}`)).toBe(true);
    expect(shard1Hits.some((k) => k === `weather-metar:${condShard1}`)).toBe(true);
    expect(shard0Hits.some((k) => k === `cross-venue-price-transfer:${condShard0}`)).toBe(true);
    expect(shard1Hits.some((k) => k === `cross-venue-price-transfer:${condShard1}`)).toBe(true);
    // Single-node default (shardTotal <= 1) admits union of both shards
    expect(new Set(singleNodeHits)).toEqual(new Set([...shard0Hits, ...shard1Hits]));

    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes mode on poly-blotter.json openTrades and sorts active before shadow', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-blotter-test-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const heartbeatFile = path.join(tmpDir, 'poly-heartbeat.json');
    const now = Date.now();

    const engine = new StreamerCore(store, {
      heartbeatFile,
      disableBinanceWs: true,
    }) as unknown as {
      openTrades: Map<string, ReturnType<SqlitePaperStore['list']>[number]>;
      writeHeartbeat: (now?: number) => void;
    };

    engine.openTrades.set('0xshadow1', {
      id: 'shadow-big-mtm',
      market_id: '0xshadow1',
      side: 'YES',
      size_usd: 100,
      entry_price: 0.5,
      exit_price: null,
      pnl: null,
      mtm_price: 0.925,
      mtm_pnl: 42.5,
      status: 'open',
      strategy: 'sports-flb-passive-maker',
      mode: 'shadow',
      created_at: now - 10_000,
      closed_at: null,
      notes: null,
      clv_bps: null,
    } as ReturnType<SqlitePaperStore['list']>[number]);

    engine.openTrades.set('0xactive1', {
      id: 'active-small-mtm',
      market_id: '0xactive1',
      side: 'NO',
      size_usd: 25,
      entry_price: 0.45,
      exit_price: null,
      pnl: null,
      mtm_price: 0.5,
      mtm_pnl: 1.25,
      status: 'open',
      strategy: 'weather-metar',
      mode: 'active',
      created_at: now - 5_000,
      closed_at: null,
      notes: null,
      clv_bps: null,
    } as ReturnType<SqlitePaperStore['list']>[number]);

    engine.writeHeartbeat(now);

    const blotterPath = path.join(tmpDir, 'poly-blotter.json');
    const blotter = JSON.parse(fs.readFileSync(blotterPath, 'utf8')) as {
      openTrades: Array<{ id: string; mode: string }>;
    };

    expect(blotter.openTrades).toHaveLength(2);
    expect(blotter.openTrades[0]).toMatchObject({ id: 'active-small-mtm', mode: 'active' });
    expect(blotter.openTrades[1]).toMatchObject({ id: 'shadow-big-mtm', mode: 'shadow' });

    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
