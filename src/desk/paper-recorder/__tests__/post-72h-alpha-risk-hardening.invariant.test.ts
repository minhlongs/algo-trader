import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDevilReview } from '../poly-devil-review';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer';
import { isValidConditionIdHex, writePolySessionHandoff } from '../poly-realtime-streamer-handoff';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { evaluateStrategyTournament } from '../strategy-tournament-bandit';
import { EVOLVE_COOLDOWN_MS, evolveStrategyArm } from '../strategy-tournament-exit';

describe('Post-72h Sprint Alpha & Risk Hardening Invariants (PR #316)', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr316-inv-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects obvious pYes/pNo side inversion on NO orders with PROB_SIDE_INVERSION before writing DB', async () => {
    await expect(
      runDevilReview({
        dbPath,
        marketId: '0x' + 'a'.repeat(64),
        side: 'NO',
        priorProbYes: 0.93,
        forceArm: 'inline',
        inspectFn: async () =>
          ({
            question: 'Will BTC drop below $60k tonight?',
            yes: { microPrice: 0.08, vwapPrice: 0.08, bestAsk: 0.09, bestBid: 0.07, effectiveCostWithFee: 0.09 },
            no: { microPrice: 0.92, vwapPrice: 0.92, bestAsk: 0.93, bestBid: 0.91, effectiveCostWithFee: 0.93 },
            uma: { flags: [] },
            tape: null,
          }) as never,
        newsFn: async () => [],
      }),
    ).rejects.toThrow(/PROB_SIDE_INVERSION/);
  });

  it('validates skipMarkets against ^0x[0-9a-f]{64}$ in strict mode and drops malformed long hex always', () => {
    const validCid = '0x' + 'ab'.repeat(32);
    const truncatedHex = '0x02fe78d67baa3ba0288f333ab8e0efaba6001e000000000000000d00';
    expect(isValidConditionIdHex(validCid)).toBe(true);
    expect(isValidConditionIdHex(truncatedHex)).toBe(false);

    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    const saved = writePolySessionHandoff(
      {
        lastMode: 'deep-tournament',
        lastSummary: 'checked candidates',
        skipMarketIds: [validCid, truncatedHex, 'not-a-hex-id'],
        strictHexSkipIds: true,
        firstSafeStep: 'watch',
      },
      handoffFile,
      1_797_170_000_000,
    );
    expect(Object.keys(saved.skipMarkets)).toEqual([validCid]);
  });

  it('rate-limits evolveStrategyArm to <= 1 mutation per 24h per strategy arm', () => {
    const t0 = 1_797_170_000_000;
    const tsvPath = path.join(tmpDir, 'strategy-evolution.tsv');
    const first = evolveStrategyArm(store, {
      strategy: 'barrier-vol-quant',
      newRule: 'Gen 2 rule: tighten ETH vol haircut to 50%',
      hypothesis: 'ETH jump tails caused SL churn',
      tsvPath,
      now: t0,
    });
    expect(first.updated.generation).toBe(2);

    expect(() =>
      evolveStrategyArm(store, {
        strategy: 'barrier-vol-quant',
        newRule: 'Gen 3 rule: rapid mutation within 1h',
        hypothesis: 'Trying to mutate too soon',
        tsvPath,
        now: t0 + 3_600_000,
      }),
    ).toThrow(/EVOLVE_RATE_LIMITED/);

    const after24h = evolveStrategyArm(store, {
      strategy: 'barrier-vol-quant',
      newRule: 'Gen 3 rule: allowed after 24h cooldown elapsed',
      hypothesis: 'Observed 24h post-mutation data',
      tsvPath,
      now: t0 + EVOLVE_COOLDOWN_MS + 1000,
    });
    expect(after24h.updated.generation).toBe(3);
  });

  it('auto-prunes active arm on cumulative realized bleed (n>=15, pnl<-25, avgClv<-100) even with 0 resolved', () => {
    const t0 = 1_797_100_000_000;
    for (let i = 0; i < 15; i += 1) {
      const id = `bleed-${i}`;
      store.record({
        id,
        marketId: `0x${String(i).padStart(64, '0')}`,
        side: 'NO',
        sizeUsd: 20,
        entryPrice: 0.4,
        strategy: 'barrier-vol-quant',
        source: 'test',
        confidence: 0.7,
        theme: 'eth-crypto',
        mode: 'active',
        createdAt: t0 + i * 1000,
      });
      store.closeEarly(id, {
        exitPrice: 0.36,
        pnl: -2.0,
        reason: 'stop-loss',
        closedAt: t0 + i * 1000 + 500,
        mid: 0.38,
      });
    }

    // Seed active arm first, then bump generation >= 2 right before evaluation to prove cumulative bleed still prunes post-bump
    store.seedStrategies([{ name: 'barrier-vol-quant', ruleDirective: 'initial' }], t0 - 1000);
    store.evolveStrategyRule('barrier-vol-quant', 'Gen 2 prose rule that must not reset cumulative bleed', t0 + 99_000);
    const board = evaluateStrategyTournament(store, { now: t0 + 100_000 });
    const arm = board.find((s) => s.name === 'barrier-vol-quant')!;
    expect(arm.status).toBe('pruned');
    expect(arm.kellyMultiplier).toBe(0);
    expect(arm.pruneReason).toMatch(/cumulative realized bleed/);
  });

  it('excludes calibration-hold and shadow positions from watch adverseAlerts while keeping active non-calib alerts', async () => {
    const now = 1_797_200_000_000;
    const cidCalib = `0x${'a'.repeat(64)}`;
    const cidShadow = `0x${'b'.repeat(64)}`;
    const cidActive = `0x${'c'.repeat(64)}`;

    store.record({
      id: 'calib-adv-1',
      marketId: cidCalib,
      side: 'YES',
      sizeUsd: 15,
      entryPrice: 0.45,
      strategy: 'calibration-hold',
      source: 'test',
      confidence: 0.7,
      theme: 'politics',
      mode: 'active',
      createdAt: now - 3_600_000,
    });
    store.updateTradeMtm('calib-adv-1', { mtmPrice: 0.28, mtmPnl: -5.6, clvBps: -1700, updatedAt: now });

    store.record({
      id: 'shadow-adv-1',
      marketId: cidShadow,
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.5,
      strategy: 'barrier-vol-quant',
      source: 'test',
      confidence: 0.7,
      theme: 'eth-crypto',
      mode: 'shadow',
      createdAt: now - 3_600_000,
    });
    store.updateTradeMtm('shadow-adv-1', { mtmPrice: 0.3, mtmPnl: -10, clvBps: -2000, updatedAt: now });

    store.record({
      id: 'active-adv-1',
      marketId: cidActive,
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.55,
      strategy: 'catalyst-news-lag',
      source: 'test',
      confidence: 0.75,
      theme: 'macro',
      mode: 'active',
      createdAt: now - 3_600_000,
    });
    store.updateTradeMtm('active-adv-1', { mtmPrice: 0.4, mtmPnl: -6.8, clvBps: -1500, updatedAt: now });

    const streamer = new PolyRealtimeStreamer(store, {
      gammaFetcher: async () => [],
    });
    const report = await streamer.runWatchWindow({
      noWs: true,
      timeoutSec: 0.5,
      warmupMs: 0,
      now,
      resolutionFetcher: async () => null,
      enableNews: false,
      handoffPath: path.join(tmpDir, 'handoff.json'),
    });

    const ids = report.adverseAlerts.map((a) => a.tradeId);
    expect(ids).toEqual(['active-adv-1']);
    expect(ids).not.toContain('calib-adv-1');
    expect(ids).not.toContain('shadow-adv-1');
  });
});
