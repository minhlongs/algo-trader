import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  DEFAULT_STRATEGY_ARMS,
  closeTradeEarlyLive,
  ensureTournamentStrategies,
  evaluateStrategyTournament,
  evolveStrategyArm,
  runTournamentTick,
} from '../strategy-tournament';
import type { ClobMarketMeta } from '../poly-desk-inspector';

describe('PolyKit v2 Evolutionary Multi-Strategy Bandit Tournament', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 11, 4, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-tournament-test-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeClobMarket = (cid: string, question = 'Will Bank of England hold rates in Dec?'): ClobMarketMeta => ({
    condition_id: cid,
    question,
    tokens: [
      { token_id: `${cid}-yes`, outcome: 'Yes' },
      { token_id: `${cid}-no`, outcome: 'No' },
    ],
  });

  it('seeds all 5 default strategy arms idempotently and isolates shadow trades from active stats', () => {
    const arms = ensureTournamentStrategies(store, t0);
    expect(arms).toHaveLength(DEFAULT_STRATEGY_ARMS.length);
    expect(arms.map((a) => a.name).sort()).toEqual(
      DEFAULT_STRATEGY_ARMS.map((a) => a.name).sort(),
    );

    store.record({
      id: 'act-1',
      marketId: '0xm1',
      side: 'YES',
      sizeUsd: 30,
      entryPrice: 0.4,
      strategy: 'catalyst-news-lag',
      source: 'qwen',
      confidence: 0.78,
      estProb: 0.52,
      theme: 'central-banks',
      mode: 'active',
      createdAt: t0,
    });
    store.record({
      id: 'shd-1',
      marketId: '0xm1',
      side: 'YES',
      sizeUsd: 25,
      entryPrice: 0.4,
      strategy: 'overreaction-fade',
      source: 'qwen',
      confidence: 0.72,
      estProb: 0.5,
      theme: 'central-banks',
      mode: 'shadow',
      createdAt: t0,
    });

    expect(store.countOpen()).toBe(1);
    expect(store.countOpenForTheme('central-banks')).toBe(1);
    expect(store.stats().total).toBe(1);
    expect(store.scorecard(t0).totalOpenExposureUsd).toBe(30);
    expect(store.list({ mode: 'active' })).toHaveLength(1);
    expect(store.list({ mode: 'shadow' })).toHaveLength(1);
    expect(store.list({ mode: 'all' })).toHaveLength(2);
  });

  it('marks live CLOB MTM & CLV (handling reversed CLOB book sorting), auto-exits >=95c, and closes early', async () => {
    store.record({
      id: 'tp-96',
      marketId: '0xtp',
      side: 'YES',
      sizeUsd: 40,
      entryPrice: 0.5,
      strategy: 'endgame-bond',
      source: 'qwen',
      confidence: 0.85,
      estProb: 0.65,
      theme: 'us-fiscal',
      createdAt: t0,
    });
    store.record({
      id: 'manual-exit',
      marketId: '0xman',
      side: 'NO',
      sizeUsd: 30,
      entryPrice: 0.3,
      strategy: 'macro-consensus-arb',
      source: 'qwen',
      confidence: 0.8,
      estProb: 0.55,
      theme: 'central-banks',
      createdAt: t0,
    });

    const clobMarketFetcher = async (cid: string) => makeClobMarket(cid);
    // Polymarket CLOB quirk: bids ascending (worst first, best last), asks descending (0.99 first, best last)
    const clobBookFetcher = async (tokenId: string) => {
      if (tokenId === '0xtp-yes') {
        return {
          bids: [{ price: '0.02', size: '500' }, { price: '0.97', size: '400' }],
          asks: [{ price: '0.99', size: '500' }, { price: '0.98', size: '300' }],
        };
      }
      if (tokenId === '0xman-no') {
        return {
          bids: [{ price: '0.05', size: '100' }, { price: '0.42', size: '300' }],
          asks: [{ price: '0.95', size: '100' }, { price: '0.44', size: '300' }],
        };
      }
      return { bids: [{ price: '0.03', size: '100' }], asks: [{ price: '0.57', size: '100' }] };
    };

    const tick = await runTournamentTick(store, {
      now: t0 + 60_000,
      autoExit: true,
      resolutionFetcher: async () => null,
      clobMarketFetcher,
      clobBookFetcher,
    });

    expect(tick.mtmMarked).toBe(2);
    expect(tick.autoExited).toBe(1);
    const autoClosed = store.get('tp-96')!;
    expect(autoClosed.status).toBe('closed');
    expect(autoClosed.exit_reason).toBe('auto-tp-95c');
    expect(autoClosed.pnl).toBeGreaterThan(35);

    const openMarked = store.get('manual-exit')!;
    expect(openMarked.status).toBe('open');
    // mid = (0.42 + 0.44)/2 = 0.43 vs entry 0.30 => +1300 bps CLV
    expect(openMarked.clv_bps).toBe(1300);
    expect(openMarked.mtm_pnl).toBeGreaterThan(10);

    // Execute manual close-early into live bestBid=0.42
    const closedRes = await closeTradeEarlyLive(store, 'manual-exit', {
      reason: 'take-profit',
      now: t0 + 120_000,
      clobMarketFetcher,
      clobBookFetcher,
    });
    expect(closedRes.trade.status).toBe('closed');
    expect(closedRes.trade.exit_reason).toBe('take-profit');
    expect(closedRes.trade.resolution_source).toBe('clob-early-exit');
    expect(closedRes.pnl).toBeGreaterThan(10);
  });

  it('fast-prunes bleeding arms, records autoresearch TSV lineage, and resurrects proven shadow mutations without ghost re-pruning', () => {
    ensureTournamentStrategies(store, t0);

    // 1. Arm "overreaction-fade" loses 4 active trades (-$12 each => -$48 <= -$35, negative CLV)
    for (let i = 0; i < 4; i++) {
      const id = `bleed-${i}`;
      store.record({
        id,
        marketId: `0xbleed-${i}`,
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.5,
        strategy: 'overreaction-fade',
        source: 'qwen',
        confidence: 0.7,
        estProb: 0.6,
        theme: 'geopolitics',
        mode: 'active',
        createdAt: t0 + i * 1000,
      });
      store.updateTradeMtm(id, {
        mtmPrice: 0.3,
        mtmPnl: -10,
        clvBps: -1800,
        updatedAt: t0 + 5_000,
      });
    }

    // 2. Arm "endgame-bond" wins 3 active trades (+350 bps CLV, +$6 MTM)
    for (let i = 0; i < 3; i++) {
      const id = `win-${i}`;
      store.record({
        id,
        marketId: `0xwin-${i}`,
        side: 'YES',
        sizeUsd: 35,
        entryPrice: 0.82,
        strategy: 'endgame-bond',
        source: 'qwen',
        confidence: 0.88,
        estProb: 0.9,
        theme: 'us-fiscal',
        mode: 'active',
        createdAt: t0 + i * 1000,
      });
      store.updateTradeMtm(id, {
        mtmPrice: 0.87,
        mtmPnl: 2.13,
        clvBps: 500,
        updatedAt: t0 + 5_000,
      });
    }

    const board1 = evaluateStrategyTournament(store, { now: t0 + 10_000 });
    const prunedFade = board1.find((s) => s.name === 'overreaction-fade')!;
    const winningBond = board1.find((s) => s.name === 'endgame-bond')!;

    expect(prunedFade.status).toBe('pruned');
    expect(prunedFade.transition).toBe('PRUNED_NOW');
    expect(prunedFade.kellyMultiplier).toBe(0);
    expect(winningBond.status).toBe('active');
    expect(winningBond.kellyMultiplier).toBeGreaterThan(0.95);

    // 3. Mutate pruned arm via Karpathy autoresearch evolve
    const tsvPath = path.join(tmpDir, 'strategy-evolution.tsv');
    const tEvolve = t0 + 20_000;
    const evolved = evolveStrategyArm(store, {
      strategy: 'overreaction-fade',
      newRule:
        'Only fade >=18% 24h spikes after official legislative/court docket confirms no vote scheduled within 72h; require >=8% net edge.',
      hypothesis: 'Faded genuine breaking geopolitical headlines instead of procedural false-alarms',
      tsvPath,
      now: tEvolve,
    });
    expect(evolved.updated.generation).toBe(2);
    expect(fs.existsSync(tsvPath)).toBe(true);
    const tsvContent = fs.readFileSync(tsvPath, 'utf8');
    expect(tsvContent).toContain('overreaction-fade\t2\tpruned');

    // 4. Record 3 post-mutation shadow trades demonstrating +320bps avg CLV and +$9 virtual PnL
    for (let i = 0; i < 3; i++) {
      const id = `shd-gen2-${i}`;
      store.record({
        id,
        marketId: `0xshd-${i}`,
        side: 'NO',
        sizeUsd: 25,
        entryPrice: 0.4,
        strategy: 'overreaction-fade',
        source: 'qwen',
        confidence: 0.76,
        estProb: 0.48,
        theme: 'us-politics',
        mode: 'shadow',
        createdAt: tEvolve + 1000 + i * 1000,
      });
      store.updateTradeMtm(id, {
        mtmPrice: 0.45,
        mtmPnl: 3.12,
        clvBps: 320,
        updatedAt: tEvolve + 10_000,
      });
    }

    const board2 = evaluateStrategyTournament(store, { now: tEvolve + 20_000 });
    const promoted = board2.find((s) => s.name === 'overreaction-fade')!;
    expect(promoted.status).toBe('active');
    expect(promoted.transition).toBe('PROMOTED_NOW');
    expect(promoted.kellyMultiplier).toBe(0.6);

    // 5. Verify next tournament evaluation does NOT ghost-prune Gen 2 from Gen 1's old active losses!
    const board3 = evaluateStrategyTournament(store, { now: tEvolve + 30_000 });
    const steadyGen2 = board3.find((s) => s.name === 'overreaction-fade')!;
    expect(steadyGen2.status).toBe('active');
    expect(steadyGen2.transition).toBeNull();
    expect(steadyGen2.kellyMultiplier).toBe(0.6);
  });

  it('emits CAPITAL_ROTATION alert for stale held positions on saturated themes', async () => {
    const arms = ensureTournamentStrategies(store, t0);
    expect(arms.map((a) => a.name)).toContain('negrisk-structural-arb');
    expect(arms.map((a) => a.name)).toContain('smart-money-flow');

    for (let i = 0; i < 2; i++) {
      store.record({
        id: `stale-btc-${i}`,
        marketId: `0xstale-btc-${i}`,
        side: 'YES',
        sizeUsd: 30,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'qwen',
        confidence: 0.72,
        estProb: 0.62,
        theme: 'btc',
        mode: 'active',
        createdAt: t0,
      });
    }

    const later = t0 + 20 * 3_600_000; // held 20h with flat CLV in saturated btc theme
    const report = await runTournamentTick(store, {
      now: later,
      clobMarketFetcher: async (cid) => makeClobMarket(cid, 'Will Bitcoin close above $100k?'),
      clobBookFetcher: async () => ({
        bids: [{ price: '0.495', size: '500' }],
        asks: [{ price: '0.505', size: '500' }],
      }),
    });

    expect(report.exitAlerts.some((a) => a.signal === 'CAPITAL_ROTATION')).toBe(true);
  });
});
