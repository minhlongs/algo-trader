/**
 * Unit tests for strategy-tournament-bandit.ts
 *
 * Deterministic coverage for Beta-posterior bandit math (Kelly multiplier, CLV aggregation,
 * Brier skill) and autoresearch ratchet (prune bleeding arms, resurrect proven shadow mutations).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateStrategyTournament } from '../strategy-tournament-bandit';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { PaperTradeRow } from '../sqlite-paper-store-types';

describe('strategy-tournament-bandit', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseSync;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-bandit-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new SqlitePaperStore(dbPath);
    db = new DatabaseSync(dbPath);
  });

  afterEach(() => {
    db.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('evaluateStrategyTournament — Kelly multiplier computation', () => {
    it('returns base multiplier for unproven arm with no trades (alpha=2, beta=2)', () => {
      const leaderboard = evaluateStrategyTournament(store, { now: 1702387200000 });

      expect(leaderboard.length).toBeGreaterThan(0);
      const arm = leaderboard[0];
      expect(arm.alpha).toBe(2);
      expect(arm.beta).toBe(2);
      // posteriorWin = 2/(2+2) = 0.5, baseMult = 0.5 + 1.4*(0.5-0.35) = 0.71
      expect(arm.kellyMultiplier).toBe(0.71);
      expect(arm.status).toBe('active');
    });

    it('increases Kelly multiplier for winning arm (alpha > beta)', () => {
      // Insert 5 winning trades (pnl > 0)
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `win-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 50,
          entryPrice: 0.5,
          strategy: 'catalyst-news-lag',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=10.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`win-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'catalyst-news-lag')!;

      expect(arm.alpha).toBe(7); // 2 + 5 wins
      expect(arm.beta).toBe(2); // 2 + 0 losses
      expect(arm.kellyMultiplier).toBeGreaterThan(0.5); // posteriorWin > 0.5
      expect(arm.combinedPnl).toBe(50.0); // 5 trades × $10
      expect(arm.evaluatedTrades).toBe(5);
    });

    it('decreases Kelly multiplier for losing arm (beta > alpha)', () => {
      // Insert 5 small losing trades (below prune threshold to avoid prune zeroing)
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `loss-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 30,
          entryPrice: 0.6,
          strategy: 'barrier-vol-quant',
          source: 'unit-test',
          confidence: 0.8,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-1.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`loss-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'barrier-vol-quant')!;

      expect(arm.alpha).toBe(2); // 2 + 0 wins
      expect(arm.beta).toBe(7); // 2 + 5 losses
      // posteriorWin = 2/9 = 0.222, baseMult = max(0.5, 0.5 + 1.4*(0.222-0.35)) = 0.5 (clamped)
      expect(arm.kellyMultiplier).toBe(0.5);
      expect(arm.combinedPnl).toBe(-5.0); // 5 trades × -$1
    });

    it('clamps Kelly multiplier to [0.5, 1.35] range', () => {
      // Insert 20 winning trades to push posteriorWin high
      for (let i = 0; i < 20; i++) {
        store.record({
          id: `win-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 10,
          entryPrice: 0.5,
          strategy: 'endgame-bond',
          source: 'unit-test',
          confidence: 0.9,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`win-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'endgame-bond')!;

      expect(arm.kellyMultiplier).toBeLessThanOrEqual(1.35);
      expect(arm.kellyMultiplier).toBeGreaterThanOrEqual(0.5);
    });
  });

  describe('evaluateStrategyTournament — CLV aggregation', () => {
    it('computes avgClvBps from closed trades with CLV data', () => {
      // Insert 3 trades with CLV values
      const clvValues = [150, -100, 200];
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `clv-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 20,
          entryPrice: 0.55,
          strategy: 'overreaction-fade',
          source: 'unit-test',
          confidence: 0.75,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, clv_bps=?, closed_at=1702387210000 WHERE id=?`
          )
          .run(clvValues[i], `clv-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'overreaction-fade')!;

      expect(arm.avgClvBps).toBe(83); // (150 - 100 + 200) / 3 = 83.33 -> round to 83
      expect(arm.evaluatedTrades).toBe(3);
    });

    it('returns null avgClvBps when no CLV data exists', () => {
      store.record({
        id: 'no-clv',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'macro-consensus-arb',
        source: 'unit-test',
        confidence: 0.6,
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db
        .prepare(`UPDATE paper_trades_v3 SET status='closed', pnl=3.0, closed_at=1702387210000 WHERE id='no-clv'`)
        .run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'macro-consensus-arb')!;

      expect(arm.avgClvBps).toBe(null);
    });

    it('includes open trades with CLV in aggregation', () => {
      store.record({
        id: 'open-clv',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 15,
        entryPrice: 0.6,
        strategy: 'negrisk-structural-arb',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db.prepare(`UPDATE paper_trades_v3 SET clv_bps=120, mtm_pnl=2.5 WHERE id='open-clv'`).run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'negrisk-structural-arb')!;

      expect(arm.avgClvBps).toBe(120);
      expect(arm.evaluatedTrades).toBe(1);
    });
  });

  describe('evaluateStrategyTournament — Brier skill computation', () => {
    it('computes brierScore and brierSkill for resolved trades', () => {
      // Insert 3 resolved trades with est_prob
      const trades = [
        { estProb: 0.7, outcome: 'YES', side: 'YES', entryPrice: 0.65, pnl: 10 },
        { estProb: 0.3, outcome: 'NO', side: 'NO', entryPrice: 0.7, pnl: -5 },
        { estProb: 0.8, outcome: 'YES', side: 'YES', entryPrice: 0.75, pnl: 8 },
      ];

      for (let i = 0; i < trades.length; i++) {
        const t = trades[i];
        store.record({
          id: `brier-${i}`,
          marketId: `market-${i}`,
          side: t.side,
          sizeUsd: 25,
          entryPrice: t.entryPrice,
          strategy: 'smart-money-flow',
          source: 'unit-test',
          confidence: 0.8,
          estProb: t.estProb,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=?, resolved_outcome=?, closed_at=1702387210000 WHERE id=?`
          )
          .run(t.pnl, t.outcome, `brier-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'smart-money-flow')!;

      expect(arm.brierScore).toBeGreaterThan(0);
      expect(arm.brierScore).toBeLessThan(1);
      expect(arm.brierSkill).toBeGreaterThan(-1);
      expect(arm.brierSkill).toBeLessThanOrEqual(1);
    });

    it('computes brierScore with 1 resolved trade but brierSkill remains null (needs >=3)', () => {
      store.record({
        id: 'brier-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'cross-venue-price-transfer',
        source: 'unit-test',
        confidence: 0.65,
        estProb: 0.6,
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db
        .prepare(
          `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, resolved_outcome='YES', closed_at=1702387210000 WHERE id='brier-1'`
        )
        .run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'cross-venue-price-transfer')!;

      // brierScore computed with 1 trade, but brierSkill requires >=3
      expect(arm.brierScore).not.toBe(null);
      expect(arm.brierSkill).toBe(null);
    });

    it('ignores trades with null est_prob in Brier computation', () => {
      store.record({
        id: 'null-prob',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        estProb: null, // No probability estimate
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db
        .prepare(
          `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, resolved_outcome='YES', closed_at=1702387210000 WHERE id='null-prob'`
        )
        .run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'catalyst-news-lag')!;

      // Trade excluded from Brier computation due to null est_prob
      expect(arm.brierScore).toBe(null);
    });
  });

  describe('evaluateStrategyTournament — prune transitions', () => {
    it('prunes arm when combinedPnl <= -$35 and minTrades reached', () => {
      // Insert 5 losing trades totaling -$40
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `prune-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 40,
          entryPrice: 0.6,
          strategy: 'barrier-vol-quant',
          source: 'unit-test',
          confidence: 0.75,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-8.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`prune-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 4,
        pruneMaxLossUsd: 35,
      });
      const arm = leaderboard.find((a) => a.name === 'barrier-vol-quant')!;

      expect(arm.status).toBe('pruned');
      expect(arm.transition).toBe('PRUNED_NOW');
      expect(arm.kellyMultiplier).toBe(0);
      expect(arm.pruneReason).toContain('combinedPnL');
      expect(arm.pruneReason).toContain('$-40.00');
    });

    it('prunes arm when avgClvBps <= -350 bps', () => {
      // Insert 4 trades with very negative CLV
      const clvValues = [-400, -450, -500, -350];
      for (let i = 0; i < 4; i++) {
        store.record({
          id: `clv-prune-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 20,
          entryPrice: 0.55,
          strategy: 'overreaction-fade',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=2.0, clv_bps=?, closed_at=1702387210000 WHERE id=?`
          )
          .run(clvValues[i], `clv-prune-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 4,
        pruneMinClvBps: -350,
      });
      const arm = leaderboard.find((a) => a.name === 'overreaction-fade')!;

      expect(arm.status).toBe('pruned');
      expect(arm.transition).toBe('PRUNED_NOW');
      expect(arm.pruneReason).toContain('avgCLV');
    });

    it('does NOT prune when minTrades not reached', () => {
      // Insert only 3 losing trades (below pruneMinTrades=4)
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `short-loss-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 30,
          entryPrice: 0.6,
          strategy: 'endgame-bond',
          source: 'unit-test',
          confidence: 0.8,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-15.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`short-loss-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 4,
      });
      const arm = leaderboard.find((a) => a.name === 'endgame-bond')!;

      expect(arm.status).toBe('active');
      expect(arm.transition).toBe(null);
      expect(arm.evaluatedTrades).toBe(3); // All 3 trades evaluated
      expect(arm.combinedPnl).toBe(-45.0); // 3 × -$15
    });
  });

  describe('evaluateStrategyTournament — shadow promotion', () => {
    it('promotes pruned arm to active when shadow trades show positive CLV and PnL', () => {
      // First, prune the arm with active losses
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `active-loss-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 25,
          entryPrice: 0.6,
          strategy: 'macro-consensus-arb',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-10.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`active-loss-${i}`);
      }

      // Prune it
      evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 4,
        pruneMaxLossUsd: 35,
      });

      // Evolve to generation 2 BEFORE inserting shadow trades (sets updated_at timestamp)
      store.evolveStrategyRule('macro-consensus-arb', 'Updated rule', 1702387225000);

      // Insert shadow trades AFTER evolve (created_at > updated_at) with good CLV and PnL
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `shadow-win-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 15,
          entryPrice: 0.5,
          strategy: 'macro-consensus-arb',
          source: 'unit-test',
          confidence: 0.75,
          mode: 'shadow',
          createdAt: 1702387230000 + i * 1000, // After updated_at=1702387225000
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, clv_bps=300, closed_at=1702387240000 WHERE id=?`
          )
          .run(`shadow-win-${i}`);
      }

      // Re-evaluate — should promote shadow trades to active
      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387260000,
        promoteShadowTrades: 3,
        promoteMinClvBps: 250,
      });
      const arm = leaderboard.find((a) => a.name === 'macro-consensus-arb')!;

      expect(arm.status).toBe('active');
      expect(arm.transition).toBe('PROMOTED_NOW');
      expect(arm.kellyMultiplier).toBe(0.6);
      expect(arm.pruneReason).toBe(null);
      expect(arm.shadowGenTrades).toBe(3);
      expect(arm.shadowGenPnl).toBe(15.0); // 3 × $5
      expect(arm.shadowGenAvgClvBps).toBe(300);
    });

    it('does NOT promote when shadow trades have negative PnL', () => {
      // Prune the arm
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `prune-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 20,
          entryPrice: 0.6,
          strategy: 'negrisk-structural-arb',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-10.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`prune-${i}`);
      }

      evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 4,
      });

      // Evolve to generation 2 BEFORE inserting shadow trades
      store.evolveStrategyRule('negrisk-structural-arb', 'Updated rule', 1702387225000);

      // Insert shadow trades with negative PnL (created AFTER evolve)
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `shadow-loss-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 10,
          entryPrice: 0.5,
          strategy: 'negrisk-structural-arb',
          source: 'unit-test',
          confidence: 0.75,
          mode: 'shadow',
          createdAt: 1702387230000 + i * 1000, // After updated_at=1702387225000
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-3.0, clv_bps=300, closed_at=1702387240000 WHERE id=?`
          )
          .run(`shadow-loss-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387260000,
        promoteShadowTrades: 3,
      });
      const arm = leaderboard.find((a) => a.name === 'negrisk-structural-arb')!;

      expect(arm.status).toBe('pruned');
      expect(arm.transition).toBe(null);
    });
  });

  describe('evaluateStrategyTournament — generation filtering', () => {
    // Shadow promotion requires generation >= 2, which is tested in the promotion section above
    it('filters active trades by updated_at for generation >= 2', () => {
      // Create generation 2 arm
      store.evolveStrategyRule('catalyst-news-lag', 'Gen 2 rule', 1702387200000);

      // Insert trade BEFORE arm update (should be filtered out)
      store.record({
        id: 'old-trade',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: 1702387190000,
      });
      const db = store as any;
      db.db
        .prepare(`UPDATE paper_trades_v3 SET status='closed', pnl=5.0, closed_at=1702387195000 WHERE id='old-trade'`)
        .run();

      // Insert trade AFTER arm update (should be included)
      store.record({
        id: 'new-trade',
        marketId: 'market-2',
        side: 'YES',
        sizeUsd: 15,
        entryPrice: 0.55,
        strategy: 'catalyst-news-lag',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: 1702387210000,
      });
      db.db
        .prepare(
          `UPDATE paper_trades_v3 SET status='closed', pnl=8.0, closed_at=1702387215000 WHERE id='new-trade'`
        )
        .run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'catalyst-news-lag')!;

      expect(arm.generation).toBe(2);
      expect(arm.evaluatedTrades).toBe(1); // Only new-trade counted
      expect(arm.combinedPnl).toBe(8.0);
    });

    it('includes all active trades for generation < 2', () => {
      // Generation 1 arm (default)
      // Insert trades from different times
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `gen1-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 10,
          entryPrice: 0.5,
          strategy: 'endgame-bond',
          source: 'unit-test',
          confidence: 0.8,
          createdAt: 1702387100000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=3.0, closed_at=1702387105000 WHERE id=?`
          )
          .run(`gen1-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'endgame-bond')!;

      expect(arm.generation).toBe(1);
      expect(arm.evaluatedTrades).toBe(3); // All trades counted
      expect(arm.combinedPnl).toBe(9.0);
    });
  });

  describe('evaluateStrategyTournament — leaderboard sorting', () => {
    it('sorts active arms before pruned arms', () => {
      // Create one active arm with trades
      store.record({
        id: 'active-trade',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'smart-money-flow',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db
        .prepare(`UPDATE paper_trades_v3 SET status='closed', pnl=5.0, closed_at=1702387210000 WHERE id='active-trade'`)
        .run();

      // Create one pruned arm
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `pruned-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 20,
          entryPrice: 0.6,
          strategy: 'barrier-vol-quant',
          source: 'unit-test',
          confidence: 0.75,
          createdAt: 1702387200000 + i * 1000,
        });
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-10.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`pruned-${i}`);
      }

      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 4,
        pruneMaxLossUsd: 35,
      });

      expect(leaderboard[0].status).toBe('active');
      expect(leaderboard[leaderboard.length - 1].status).toBe('pruned');
    });

    it('sorts by kellyMultiplier descending within same status', () => {
      // Create two active arms with different performance
      // Arm 1: 3 wins
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `win-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 10,
          entryPrice: 0.5,
          strategy: 'catalyst-news-lag',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`win-${i}`);
      }

      // Arm 2: 1 win, 1 loss
      store.record({
        id: 'mixed-win',
        marketId: 'market-10',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: 1702387200000,
      });
      store.record({
        id: 'mixed-loss',
        marketId: 'market-11',
        side: 'NO',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'endgame-bond',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: 1702387201000,
      });
      const db = store as any;
      db.db
        .prepare(`UPDATE paper_trades_v3 SET status='closed', pnl=5.0, closed_at=1702387210000 WHERE id='mixed-win'`)
        .run();
      db.db
        .prepare(`UPDATE paper_trades_v3 SET status='closed', pnl=-5.0, closed_at=1702387210000 WHERE id='mixed-loss'`)
        .run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const catalyst = leaderboard.find((a) => a.name === 'catalyst-news-lag')!;
      const endgame = leaderboard.find((a) => a.name === 'endgame-bond')!;

      expect(catalyst.kellyMultiplier).toBeGreaterThan(endgame.kellyMultiplier);
      expect(leaderboard.findIndex((a) => a.name === 'catalyst-news-lag')).toBeLessThan(
        leaderboard.findIndex((a) => a.name === 'endgame-bond')
      );
    });
  });

  describe('evaluateStrategyTournament — edge cases', () => {
    it('handles empty store gracefully', () => {
      const leaderboard = evaluateStrategyTournament(store, { now: 1702387200000 });

      expect(leaderboard.length).toBeGreaterThan(0);
      leaderboard.forEach((arm) => {
        expect(arm.activeTrades).toBe(0);
        expect(arm.evaluatedTrades).toBe(0);
        expect(arm.combinedPnl).toBe(0);
        expect(arm.avgClvBps).toBe(null);
        expect(arm.brierScore).toBe(null);
      });
    });

    it('ignores shadow trades in active evaluation', () => {
      store.record({
        id: 'shadow-only',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'overreaction-fade',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'shadow',
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db
        .prepare(
          `UPDATE paper_trades_v3 SET status='closed', pnl=5.0, clv_bps=200, closed_at=1702387210000 WHERE id='shadow-only'`
        )
        .run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'overreaction-fade')!;

      expect(arm.activeTrades).toBe(0);
      expect(arm.evaluatedTrades).toBe(0);
      expect(arm.combinedPnl).toBe(0);
    });

    it('counts open trades with mtm_pnl in evaluatedTrades', () => {
      store.record({
        id: 'open-mtm',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 15,
        entryPrice: 0.55,
        strategy: 'macro-consensus-arb',
        source: 'unit-test',
        confidence: 0.75,
        createdAt: 1702387200000,
      });
      const db = store as any;
      db.db.prepare(`UPDATE paper_trades_v3 SET mtm_pnl=3.5, clv_bps=150 WHERE id='open-mtm'`).run();

      const leaderboard = evaluateStrategyTournament(store, { now: 1702387220000 });
      const arm = leaderboard.find((a) => a.name === 'macro-consensus-arb')!;

      expect(arm.evaluatedTrades).toBe(1);
      expect(arm.combinedPnl).toBe(3.5);
    });

    it('uses custom prune/promote thresholds from options', () => {
      // Insert 3 trades with -$15 each (below default $35 threshold)
      for (let i = 0; i < 3; i++) {
        store.record({
          id: `custom-${i}`,
          marketId: `market-${i}`,
          side: 'NO',
          sizeUsd: 20,
          entryPrice: 0.6,
          strategy: 'cross-venue-price-transfer',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
        const db = store as any;
        db.db
          .prepare(
            `UPDATE paper_trades_v3 SET status='closed', pnl=-5.0, closed_at=1702387210000 WHERE id=?`
          )
          .run(`custom-${i}`);
      }

      // With custom threshold of $10, should prune
      const leaderboard = evaluateStrategyTournament(store, {
        now: 1702387220000,
        pruneMinTrades: 3,
        pruneMaxLossUsd: 10,
      });
      const arm = leaderboard.find((a) => a.name === 'cross-venue-price-transfer')!;

      expect(arm.status).toBe('pruned');
      expect(arm.pruneReason).toContain('$-15.00');
    });
  });
});