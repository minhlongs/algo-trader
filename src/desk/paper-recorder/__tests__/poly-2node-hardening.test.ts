import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cancelPrunedArmAmbushes,
  placeMakerAmbush,
  sweepAndFillMakerAmbushes,
} from '../poly-binh-phap-ambush';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer-engine';
import { matchesMarketShard } from '../poly-realtime-streamer-engine-universe';
import { SqlitePaperStore } from '../sqlite-paper-store';

const tempDirs: string[] = [];

function makeTempStore(): SqlitePaperStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-2node-hardening-'));
  tempDirs.push(dir);
  return new SqlitePaperStore(path.join(dir, 'paper.db'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PolyKit 2-node hardening (sharding, Binance WS watchdog, pruned-arm ambush cancel)', () => {
  it('matchesMarketShard partitions conditionIds deterministically with 0% overlap', () => {
    const ids = [
      '0x01e1389735cb0001',
      '0x01e1389735cb0002',
      '0x01e1389735cb0003',
      '0x01e1389735cb0004',
      '0xe4f4b614a6c2a10a',
      '0xe4f4b614a6c2a10b',
      'non-hex-market-alpha',
      'non-hex-market-beta',
    ];
    const shard0 = ids.filter((id) => matchesMarketShard(id, 0, 2));
    const shard1 = ids.filter((id) => matchesMarketShard(id, 1, 2));

    expect(shard0.length).toBeGreaterThan(0);
    expect(shard1.length).toBeGreaterThan(0);
    expect(shard0.length + shard1.length).toBe(ids.length);
    for (const id of shard0) {
      expect(shard1).not.toContain(id);
    }
    // Single-node default (shardTotal <= 1) admits all markets
    expect(ids.every((id) => matchesMarketShard(id, 0, 1))).toBe(true);
  });

  it('checkBinanceWatchdog marks Binance spot stale and forces reconnect after silence > threshold', () => {
    const store = makeTempStore();
    let reconnectCalls = 0;
    class TestStreamer extends PolyRealtimeStreamer {
      protected override triggerBinanceReconnect(): void {
        reconnectCalls += 1;
      }
      public setLastBinanceTickForTest(ts: number): void {
        this.lastBinanceTickAt = ts;
      }
    }

    const streamer = new TestStreamer(store, {
      disableBinanceWs: false,
      binanceWatchdogMs: 30_000,
      silentLogs: true,
    });
    const t0 = 1_750_000_000_000;
    streamer.setLastBinanceTickForTest(t0);

    // Within 30s -> healthy
    expect(streamer.isBinanceSpotStale(t0 + 15_000)).toBe(false);
    expect(streamer.checkBinanceWatchdog(t0 + 15_000)).toBe(false);
    expect(reconnectCalls).toBe(0);

    // Past 30s -> stale + watchdog triggers forced reconnect
    expect(streamer.isBinanceSpotStale(t0 + 35_000)).toBe(true);
    expect(streamer.checkBinanceWatchdog(t0 + 35_000)).toBe(true);
    expect(reconnectCalls).toBe(1);
    store.close();
  });

  it('sweepAndFillMakerAmbushes cancels resting active ambush when its strategy arm is pruned', async () => {
    const store = makeTempStore();
    const now = 1_750_000_000_000;

    // Seed an active strategy, place a resting active ambush, then prune the arm
    store.seedStrategies(
      [
        { name: 'catalyst-news-lag', ruleDirective: 'test' },
        { name: 'overreaction-fade', ruleDirective: 'test2' },
      ],
      now,
    );

    const ambush = placeMakerAmbush(store, {
      conditionId: '0xabc1234567890001',
      question: 'Will BTC exceed $95k?',
      tokenId: 'tok-yes-1',
      side: 'YES',
      limitPrice: 0.42,
      sizeUsd: 20,
      estProbYes: 0.6,
      confidence: 0.75,
      strategyArm: 'catalyst-news-lag',
      theme: 'crypto',
      thesis: 'test resting ambush',
      currentBestAsk: 0.45,
      nowMs: now,
    });
    expect(ambush.status).toBe('resting');

    // Prune the arm after ambush placement
    store.updateStrategyBandit('catalyst-news-lag', {
      status: 'pruned',
      kellyMultiplier: 0.0,
      alpha: 2,
      beta: 6,
      pruneReason: 'negative CLV',
      updatedAt: now + 1000,
    });

    // Sweep with a fillable ask (0.40 <= 0.42): MUST cancel and NEVER fill!
    const filled = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 5000,
      quoteProbe: async () => ({
        bestAsk: 0.4,
        lowestPrintSincePlacement: 0.39,
      }),
    });
    expect(filled).toHaveLength(0);
    expect(store.list({ status: 'open' })).toHaveLength(0);

    // Also verify direct cancelPrunedArmAmbushes helper
    placeMakerAmbush(store, {
      conditionId: '0xabc1234567890002',
      question: 'Will ETH exceed $4k?',
      tokenId: 'tok-yes-2',
      side: 'YES',
      limitPrice: 0.42,
      sizeUsd: 20,
      estProbYes: 0.6,
      confidence: 0.75,
      strategyArm: 'overreaction-fade',
      theme: 'crypto',
      thesis: 'test direct cancel helper',
      currentBestAsk: 0.45,
      nowMs: now,
    });
    store.updateStrategyBandit('overreaction-fade', {
      status: 'pruned',
      kellyMultiplier: 0.0,
      alpha: 2,
      beta: 6,
      pruneReason: 'negative CLV',
      updatedAt: now + 1000,
    });
    expect(cancelPrunedArmAmbushes(store)).toBe(1);
    store.close();
  });
});
