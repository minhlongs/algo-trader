/**
 * Invariant test suite for `src/desk/paper-recorder/strategy-tournament-bandit.ts`.
 *
 * Locks:
 *   SB1  Export contract & barrel re-export parity
 *   SB2  Leaderboard entry shape, seeding defaults & clock fallback
 *   SB3  Beta-posterior Kelly multiplier math, monotonicity & [0.5, 1.35] clamping
 *   SB4  Pos/Neg counting thresholds, deadzone, precedence & case-insensitive arm matching
 *   SB5  Generation windowing (gen 1 / gen 2 / gen >= 3) & probation Kelly caps (0.60 / 0.45)
 *   SB6  Brier score & Brier skill eligibility, NO-side inversion & near-zero denominator guard
 *   SB7  CLV aggregation, rounding & non-finite (Infinity / null) filtering
 *   SB8  Standard prune thresholds (minTrades, maxLossUsd, minClvBps, brierSkill) & multi-reason join
 *   SB9  Repeat-offender (gen >= 3) live circuit breaker & brierSkill branch precedence
 *   SB10 Cumulative realized-history auto-prune & fresh post-bump recovery guard
 *   SB11 Shadow resurrection / promotion (gen 1 block, gen 2 bar, gen >= 3 Zombie-Resurrection Guard)
 *   SB12 Leaderboard sorting (active > pruned, kellyMultiplier DESC, combinedPnl DESC)
 *   SB13 SQLite persistence, updated_at stability on no-op, idempotency & determinism
 *   SB14 Input purity (frozen opts) & NaN / zero / negative option edge cases
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as banditMod from '../strategy-tournament-bandit';
import * as tournamentBarrel from '../strategy-tournament';
import { evaluateStrategyTournament } from '../strategy-tournament-bandit';
import { DEFAULT_STRATEGY_ARMS, type StrategyLeaderboardEntry, type TournamentOptions } from '../strategy-tournament-types';
import { SqlitePaperStore } from '../sqlite-paper-store';

const BASE_NOW = 1_750_000_000_000;

interface TradeSeed {
  id: string;
  strategy: string;
  mode?: 'active' | 'shadow';
  side?: 'YES' | 'NO';
  entryPrice?: number;
  sizeUsd?: number;
  status?: 'open' | 'closed';
  pnl?: number | null;
  mtmPnl?: number | null;
  clvBps?: number | null;
  estProb?: number | null;
  resolvedOutcome?: 'YES' | 'NO' | null;
  createdAt?: number;
}

function createTempStore(): { tmpDir: string; store: SqlitePaperStore } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-invariant-'));
  const dbPath = path.join(tmpDir, 'paper.db');
  return { tmpDir, store: new SqlitePaperStore(dbPath) };
}

function seedTrade(store: SqlitePaperStore, t: TradeSeed): void {
  const createdAt = t.createdAt ?? BASE_NOW - 10_000;
  store.record({
    id: t.id,
    marketId: `mkt-${t.id}`,
    side: t.side ?? 'YES',
    sizeUsd: t.sizeUsd ?? 25,
    entryPrice: t.entryPrice ?? 0.5,
    strategy: t.strategy,
    source: 'invariant-test',
    confidence: 0.7,
    mode: t.mode ?? 'active',
    createdAt,
  });

  const db = store.getDb();
  const status = t.status ?? 'open';
  const closedAt = status === 'closed' ? createdAt + 1_000 : null;
  db.prepare(
    `UPDATE paper_trades_v3
     SET status = ?, pnl = ?, mtm_pnl = ?, clv_bps = ?, est_prob = ?, resolved_outcome = ?, closed_at = ?
     WHERE id = ?`,
  ).run(
    status,
    t.pnl ?? null,
    t.mtmPnl ?? null,
    t.clvBps ?? null,
    t.estProb ?? null,
    t.resolvedOutcome ?? null,
    closedAt,
    t.id,
  );
}

function setArmState(
  store: SqlitePaperStore,
  name: string,
  patch: {
    status?: 'active' | 'pruned';
    generation?: number;
    updatedAt?: number;
    pruneReason?: string | null;
    kellyMultiplier?: number;
  },
): void {
  store.seedStrategies(DEFAULT_STRATEGY_ARMS, BASE_NOW - 100_000);
  const existing = store.getStrategy(name);
  if (!existing) throw new Error(`Unknown strategy arm: ${name}`);
  store
    .getDb()
    .prepare(
      `UPDATE poly_strategies
       SET status = ?, generation = ?, updated_at = ?, prune_reason = ?, kelly_multiplier = ?
       WHERE name = ?`,
    )
    .run(
      patch.status ?? existing.status,
      patch.generation ?? existing.generation,
      patch.updatedAt ?? existing.updated_at,
      patch.pruneReason !== undefined ? patch.pruneReason : existing.prune_reason,
      patch.kellyMultiplier ?? existing.kelly_multiplier,
      name,
    );
}

function getArm(board: StrategyLeaderboardEntry[], name: string): StrategyLeaderboardEntry {
  const found = board.find((e) => e.name === name);
  if (!found) throw new Error(`Arm not found in leaderboard: ${name}`);
  return found;
}

describe('strategy-tournament-bandit invariants', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    const created = createTempStore();
    tmpDir = created.tmpDir;
    store = created.store;
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── SB1: Export contract & barrel parity ──────────────────────────────────

  describe('SB1: export contract & barrel parity', () => {
    it('exports exactly [evaluateStrategyTournament] with no default export', () => {
      expect(Object.keys(banditMod).sort()).toEqual(['evaluateStrategyTournament']);
      expect('default' in banditMod).toBe(false);
    });

    it('barrel re-export is reference-identical to bandit module export', () => {
      expect(tournamentBarrel.evaluateStrategyTournament).toBe(banditMod.evaluateStrategyTournament);
    });
  });

  // ── SB2: Entry shape, seeding defaults & clock fallback ───────────────────

  describe('SB2: leaderboard entry shape, seeding defaults & clock fallback', () => {
    it('seeds all DEFAULT_STRATEGY_ARMS and returns exact 18-key entry shape', () => {
      const board = evaluateStrategyTournament(store, { now: BASE_NOW });
      expect(board).toHaveLength(DEFAULT_STRATEGY_ARMS.length);

      const expectedKeys = [
        'name',
        'status',
        'kellyMultiplier',
        'generation',
        'alpha',
        'beta',
        'activeTrades',
        'evaluatedTrades',
        'shadowGenTrades',
        'combinedPnl',
        'shadowGenPnl',
        'avgClvBps',
        'shadowGenAvgClvBps',
        'brierScore',
        'brierSkill',
        'pruneReason',
        'ruleDirective',
        'transition',
      ];

      for (const entry of board) {
        expect(Object.keys(entry)).toEqual(expectedKeys);
        expect(entry.status).toBe('active');
        expect(entry.generation).toBe(1);
        expect(entry.alpha).toBe(2);
        expect(entry.beta).toBe(2);
        expect(entry.kellyMultiplier).toBe(0.71);
        expect(entry.activeTrades).toBe(0);
        expect(entry.evaluatedTrades).toBe(0);
        expect(entry.shadowGenTrades).toBe(0);
        expect(entry.combinedPnl).toBe(0);
        expect(entry.shadowGenPnl).toBe(0);
        expect(entry.avgClvBps).toBeNull();
        expect(entry.shadowGenAvgClvBps).toBeNull();
        expect(entry.brierScore).toBeNull();
        expect(entry.brierSkill).toBeNull();
        expect(entry.pruneReason).toBeNull();
        expect(entry.transition).toBeNull();
      }
    });

    it('falls back to Date.now() when opts.now is omitted', () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_760_123_456_000);

      evaluateStrategyTournament(store);
      const row = store.getStrategy('catalyst-news-lag');
      expect(row?.updated_at).toBe(1_760_123_456_000);
    });
  });

  // ── SB3: Beta-posterior Kelly multiplier math & clamping ──────────────────

  describe('SB3: Beta-posterior Kelly multiplier math, monotonicity & clamping', () => {
    it('computes exact baseMult across interior and boundary posteriorWin points', () => {
      // pos=0, neg=2 -> alpha=2, beta=4, p=1/3 < 0.35 -> clamped to 0.50
      for (let i = 0; i < 2; i++) {
        seedTrade(store, { id: `l-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: -1 });
      }
      // pos=1, neg=2 -> alpha=3, beta=4, p=3/7 -> 0.5 + 1.4*(3/7 - 0.35) = 0.61
      seedTrade(store, { id: 'm-w0', strategy: 'barrier-vol-quant', status: 'closed', pnl: 1 });
      seedTrade(store, { id: 'm-l0', strategy: 'barrier-vol-quant', status: 'closed', pnl: -1 });
      seedTrade(store, { id: 'm-l1', strategy: 'barrier-vol-quant', status: 'closed', pnl: -1 });

      // pos=30, neg=0 -> alpha=32, beta=2, p=32/34 -> 0.5 + 1.4*(32/34 - 0.35) = 1.327647 -> 1.33
      for (let i = 0; i < 30; i++) {
        seedTrade(store, { id: `hi-${i}`, strategy: 'endgame-bond', status: 'closed', pnl: 1 });
      }

      // pos=60, neg=0 -> alpha=62, beta=2, p=62/64=0.96875 -> 1.36625 -> clamped to 1.35
      for (let i = 0; i < 60; i++) {
        seedTrade(store, { id: `cap-${i}`, strategy: 'overreaction-fade', status: 'closed', pnl: 1 });
      }

      const board = evaluateStrategyTournament(store, { now: BASE_NOW });
      expect(getArm(board, 'catalyst-news-lag').kellyMultiplier).toBe(0.5);
      expect(getArm(board, 'barrier-vol-quant').kellyMultiplier).toBe(0.61);
      expect(getArm(board, 'endgame-bond').kellyMultiplier).toBe(1.33);
      expect(getArm(board, 'overreaction-fade').kellyMultiplier).toBe(1.35);
    });

    it('is monotonically non-decreasing in posCount and stays inside [0.5, 1.35]', () => {
      let prev = 0.5;
      for (let wins = 0; wins <= 50; wins += 5) {
        const sub = createTempStore();
        try {
          for (let i = 0; i < wins; i++) {
            seedTrade(sub.store, { id: `w-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: 2 });
          }
          const mult = getArm(evaluateStrategyTournament(sub.store, { now: BASE_NOW }), 'catalyst-news-lag').kellyMultiplier;
          expect(mult).toBeGreaterThanOrEqual(prev);
          expect(mult).toBeGreaterThanOrEqual(0.5);
          expect(mult).toBeLessThanOrEqual(1.35);
          prev = mult;
        } finally {
          sub.store.close();
          fs.rmSync(sub.tmpDir, { recursive: true, force: true });
        }
      }
      expect(prev).toBe(1.35);
    });

    it('forces kellyMultiplier = 0 for pruned arms regardless of positive alpha/beta', () => {
      setArmState(store, 'catalyst-news-lag', { status: 'pruned', generation: 1, pruneReason: 'manual' });
      for (let i = 0; i < 10; i++) {
        seedTrade(store, { id: `pw-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: 10 });
      }
      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.status).toBe('pruned');
      expect(arm.alpha).toBe(12);
      expect(arm.beta).toBe(2);
      expect(arm.kellyMultiplier).toBe(0);
    });
  });

  // ── SB4: Pos/Neg thresholds, deadzone, precedence & case-insensitivity ────

  describe('SB4: pos/neg counting thresholds, deadzone, precedence & strategy matching', () => {
    it('enforces strict +/-0.25 PnL boundaries and ignores CLV on closed trades', () => {
      // Closed deadzone boundaries: +0.25 and -0.25 must NOT increment alpha/beta even with extreme CLV
      seedTrade(store, { id: 'c-pos-eq', strategy: 'catalyst-news-lag', status: 'closed', pnl: 0.25, clvBps: 500 });
      seedTrade(store, { id: 'c-neg-eq', strategy: 'catalyst-news-lag', status: 'closed', pnl: -0.25, clvBps: -500 });
      seedTrade(store, { id: 'c-null-pnl', strategy: 'catalyst-news-lag', status: 'closed', pnl: null, clvBps: 400 });
      // Strictly outside deadzone
      seedTrade(store, { id: 'c-pos-in', strategy: 'catalyst-news-lag', status: 'closed', pnl: 0.26 });
      seedTrade(store, { id: 'c-neg-in', strategy: 'catalyst-news-lag', status: 'closed', pnl: -0.26 });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.evaluatedTrades).toBe(5);
      expect(arm.alpha).toBe(3); // 2 + 1
      expect(arm.beta).toBe(3); // 2 + 1
      expect(arm.combinedPnl).toBe(0);
    });

    it('enforces inclusive +/-150 bps CLV boundaries on open trades and positive-branch precedence', () => {
      // Open CLV exact boundaries
      seedTrade(store, { id: 'o-pos-eq', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: 0, clvBps: 150 });
      seedTrade(store, { id: 'o-pos-below', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: 0, clvBps: 149 });
      seedTrade(store, { id: 'o-neg-eq', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: 0, clvBps: -150 });
      seedTrade(store, { id: 'o-neg-above', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: 0, clvBps: -149 });
      // Positive branch precedence over negative branch when signals conflict
      seedTrade(store, { id: 'o-conflict-1', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: 1.0, clvBps: -300 });
      seedTrade(store, { id: 'o-conflict-2', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: -1.0, clvBps: 300 });
      // Unevaluated open trade (both mtm_pnl and clv_bps null) -> activeTrades only, not evaluatedTrades
      seedTrade(store, { id: 'o-uneval', strategy: 'barrier-vol-quant', status: 'open', mtmPnl: null, clvBps: null });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'barrier-vol-quant');
      expect(arm.activeTrades).toBe(7);
      expect(arm.evaluatedTrades).toBe(6);
      expect(arm.alpha).toBe(5); // 2 + o-pos-eq + o-conflict-1 + o-conflict-2
      expect(arm.beta).toBe(3); // 2 + o-neg-eq
    });

    it('matches strategy names case-insensitively', () => {
      seedTrade(store, { id: 'upper-1', strategy: 'CATALYST-NEWS-LAG', status: 'closed', pnl: 5 });
      seedTrade(store, { id: 'mixed-2', strategy: 'Catalyst-News-Lag', status: 'closed', pnl: 5 });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.activeTrades).toBe(2);
      expect(arm.evaluatedTrades).toBe(2);
      expect(arm.combinedPnl).toBe(10);
      expect(arm.alpha).toBe(4);
    });
  });

  // ── SB5: Generation windowing & probation Kelly caps ──────────────────────

  describe('SB5: generation windowing & probation Kelly multipliers', () => {
    const BUMP_AT = BASE_NOW - 50_000;

    it('gen >= 2 filters active trades strictly by created_at >= arm.updated_at', () => {
      setArmState(store, 'catalyst-news-lag', { generation: 2, updatedAt: BUMP_AT });
      // Pre-bump (excluded)
      seedTrade(store, { id: 'pre', strategy: 'catalyst-news-lag', status: 'closed', pnl: -10, createdAt: BUMP_AT - 1 });
      // Exact boundary (included)
      seedTrade(store, { id: 'eq', strategy: 'catalyst-news-lag', status: 'closed', pnl: 4, createdAt: BUMP_AT });
      // Post-bump (included)
      seedTrade(store, { id: 'post', strategy: 'catalyst-news-lag', status: 'closed', pnl: 6, createdAt: BUMP_AT + 1 });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.activeTrades).toBe(2);
      expect(arm.evaluatedTrades).toBe(2);
      expect(arm.combinedPnl).toBe(10);
    });

    it('gen === 2 caps Kelly at 0.60 during probation (< pruneMinTrades) and allows lower baseMult', () => {
      // 0 evaluated trades -> 0.60 probation
      setArmState(store, 'catalyst-news-lag', { generation: 2, updatedAt: BUMP_AT });
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag').kellyMultiplier).toBe(0.6);

      // 3 winning trades (< 4) -> min(0.60, baseMult=1.01) = 0.60
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `g2w-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: 5, createdAt: BUMP_AT + i });
      }
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag').kellyMultiplier).toBe(0.6);

      // 4th winning trade (>= 4) -> graduates off probation to full baseMult = round2(0.5 + 1.4*(6/8 - 0.35)) = 1.06
      seedTrade(store, { id: 'g2w-3', strategy: 'catalyst-news-lag', status: 'closed', pnl: 5, createdAt: BUMP_AT + 3 });
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag').kellyMultiplier).toBe(1.06);

      // 2 losing trades (< 4) -> baseMult = 0.50 < 0.60 -> min(0.60, 0.50) = 0.50
      setArmState(store, 'barrier-vol-quant', { generation: 2, updatedAt: BUMP_AT });
      seedTrade(store, { id: 'g2l-0', strategy: 'barrier-vol-quant', status: 'closed', pnl: -1, createdAt: BUMP_AT });
      seedTrade(store, { id: 'g2l-1', strategy: 'barrier-vol-quant', status: 'closed', pnl: -1, createdAt: BUMP_AT + 1 });
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'barrier-vol-quant').kellyMultiplier).toBe(0.5);
    });

    it('gen >= 3 caps Kelly at 0.45 during probation and graduates at pruneMinTrades', () => {
      setArmState(store, 'endgame-bond', { generation: 3, updatedAt: BUMP_AT });
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'endgame-bond').kellyMultiplier).toBe(0.45);

      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `g3w-${i}`, strategy: 'endgame-bond', status: 'closed', pnl: 5, createdAt: BUMP_AT + i });
      }
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'endgame-bond').kellyMultiplier).toBe(0.45);

      seedTrade(store, { id: 'g3w-3', strategy: 'endgame-bond', status: 'closed', pnl: 5, createdAt: BUMP_AT + 3 });
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'endgame-bond').kellyMultiplier).toBe(1.06);
    });
  });

  // ── SB6: Brier score & Brier skill ────────────────────────────────────────

  describe('SB6: Brier score & Brier skill invariants', () => {
    it('computes exact round4 Brier score & skill with NO-side inversion and n >= 3 skill gate', () => {
      // 2 eligible trades -> brierScore computed, brierSkill remains null
      seedTrade(store, {
        id: 'b-1',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        side: 'YES',
        entryPrice: 0.4, // mktYes = 0.4
        estProb: 0.8,
        resolvedOutcome: 'YES', // y = 1 -> arm=(0.2)^2=0.04, mkt=(0.6)^2=0.36
        pnl: 5,
      });
      seedTrade(store, {
        id: 'b-2',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        side: 'NO',
        entryPrice: 0.6, // mktYes = 1 - 0.6 = 0.4
        estProb: 0.2,
        resolvedOutcome: 'NO', // y = 0 -> arm=(0.2)^2=0.04, mkt=(0.4)^2=0.16
        pnl: 5,
      });

      let arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.brierScore).toBe(0.04);
      expect(arm.brierSkill).toBeNull();

      // Add ineligible rows (open, est_prob=0, est_prob=1, resolved_outcome=null) -> must NOT change brierN
      seedTrade(store, {
        id: 'b-open',
        strategy: 'catalyst-news-lag',
        status: 'open',
        mtmPnl: 1,
        estProb: 0.5,
        resolvedOutcome: 'YES',
      });
      seedTrade(store, {
        id: 'b-zero',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        pnl: 1,
        estProb: 0,
        resolvedOutcome: 'NO',
      });
      seedTrade(store, {
        id: 'b-one',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        pnl: 1,
        estProb: 1,
        resolvedOutcome: 'YES',
      });
      seedTrade(store, {
        id: 'b-unres',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        pnl: 1,
        estProb: 0.5,
        resolvedOutcome: null,
      });

      arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.brierSkill).toBeNull();

      // 3rd eligible trade -> unlocks brierSkill
      seedTrade(store, {
        id: 'b-3',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        side: 'YES',
        entryPrice: 0.5, // mktYes = 0.5
        estProb: 0.7,
        resolvedOutcome: 'YES', // y = 1 -> arm=0.09, mkt=0.25
        pnl: 5,
      });

      // armSum = 0.04 + 0.04 + 0.09 = 0.17 -> brierScore = round4(0.17 / 3) = 0.0567
      // mktSum = 0.36 + 0.16 + 0.25 = 0.77 -> brierSkill = round4(1 - 0.17 / 0.77) = 0.7792
      arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.brierScore).toBe(0.0567);
      expect(arm.brierSkill).toBe(0.7792);
    });

    it('returns brierSkill = null when mktBrierSum <= 1e-6 (divide-by-zero guard)', () => {
      for (let i = 0; i < 3; i++) {
        seedTrade(store, {
          id: `perf-${i}`,
          strategy: 'endgame-bond',
          status: 'closed',
          side: 'YES',
          entryPrice: 0.5,
          estProb: 0.5,
          resolvedOutcome: 'YES',
          pnl: 1,
        });
        // Set exact entry_price = 1.0 in SQLite so mktBrierSum = 0 <= 1e-6
        store.getDb().prepare('UPDATE paper_trades_v3 SET entry_price = 1.0 WHERE id = ?').run(`perf-${i}`);
      }

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'endgame-bond');
      expect(arm.brierScore).toBe(0.25);
      expect(arm.brierSkill).toBeNull();
    });
  });

  // ── SB7: CLV aggregation & non-finite filtering ───────────────────────────

  describe('SB7: CLV aggregation, rounding & non-finite filtering', () => {
    it('ignores non-finite Infinity/-Infinity/null CLV values in active and shadow averages', () => {
      setArmState(store, 'overreaction-fade', { status: 'pruned', generation: 2, updatedAt: BASE_NOW - 20_000 });
      seedTrade(store, { id: 'a-1', strategy: 'overreaction-fade', status: 'closed', pnl: 1, clvBps: 100 });
      seedTrade(store, { id: 'a-2', strategy: 'overreaction-fade', status: 'closed', pnl: 1, clvBps: 201 });
      seedTrade(store, { id: 'a-inf', strategy: 'overreaction-fade', status: 'closed', pnl: 1, clvBps: 0 });
      store.getDb().prepare('UPDATE paper_trades_v3 SET clv_bps = 9e999 WHERE id = ?').run('a-inf');

      seedTrade(store, { id: 's-1', strategy: 'overreaction-fade', mode: 'shadow', status: 'closed', pnl: 1, clvBps: 300 });
      seedTrade(store, { id: 's-ninf', strategy: 'overreaction-fade', mode: 'shadow', status: 'closed', pnl: 1, clvBps: 0 });
      store.getDb().prepare('UPDATE paper_trades_v3 SET clv_bps = -9e999 WHERE id = ?').run('s-ninf');

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'overreaction-fade');
      // (100 + 201) / 2 = 150.5 -> Math.round = 151 (Infinity excluded)
      expect(arm.avgClvBps).toBe(151);
      // Only s-1 is finite -> 300 (-Infinity excluded)
      expect(arm.shadowGenAvgClvBps).toBe(300);
    });
  });

  // ── SB8: Standard prune thresholds & multi-reason join ────────────────────

  describe('SB8: standard prune branch thresholds & multi-reason formatting', () => {
    it('does not prune below pruneMinTrades even with severe bleed', () => {
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `sub-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: -50, clvBps: -600 });
      }
      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.status).toBe('active');
      expect(arm.transition).toBeNull();
    });

    it('enforces exact inclusive <= -Math.abs(pruneMaxLossUsd) and negative option normalization', () => {
      // -34.99 across 4 trades -> NOT pruned
      for (let i = 0; i < 4; i++) {
        seedTrade(store, { id: `ok-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: i === 0 ? -8.74 : -8.75 });
      }
      expect(getArm(evaluateStrategyTournament(store, { now: BASE_NOW, pruneMaxLossUsd: -35 }), 'catalyst-news-lag').status).toBe('active');

      // -35.00 across 4 trades with negative pruneMaxLossUsd: -35 -> PRUNED via -Math.abs(-35)
      for (let i = 0; i < 4; i++) {
        seedTrade(store, { id: `pr-${i}`, strategy: 'barrier-vol-quant', status: 'closed', pnl: -8.75 });
      }
      const pruned = getArm(evaluateStrategyTournament(store, { now: BASE_NOW, pruneMaxLossUsd: -35 }), 'barrier-vol-quant');
      expect(pruned.status).toBe('pruned');
      expect(pruned.kellyMultiplier).toBe(0);
      expect(pruned.transition).toBe('PRUNED_NOW');
      expect(pruned.pruneReason).toContain('combinedPnL $-35.00');
    });

    it('enforces exact inclusive <= pruneMinClvBps (-349 stays active, -350 prunes)', () => {
      for (let i = 0; i < 4; i++) {
        seedTrade(store, { id: `c-ok-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: -1, clvBps: -349 });
        seedTrade(store, { id: `c-pr-${i}`, strategy: 'barrier-vol-quant', status: 'closed', pnl: -1, clvBps: -350 });
      }
      const board = evaluateStrategyTournament(store, { now: BASE_NOW });
      expect(getArm(board, 'catalyst-news-lag').status).toBe('active');
      const pruned = getArm(board, 'barrier-vol-quant');
      expect(pruned.status).toBe('pruned');
      expect(pruned.transition).toBe('PRUNED_NOW');
      expect(pruned.pruneReason).toBe('avgCLV -350bps <= -350bps');
    });

    it('enforces strict < -0.05 brierSkill boundary (-0.05 stays active, -0.0541 prunes)', () => {
      // Exact brierSkill = 1 - (0.49 + 0.36 + 0.16 + 0.04) / 1.00 = -0.05 -> NOT pruned
      const exactProbs = [0.7, 0.6, 0.4, 0.2];
      exactProbs.forEach((p, i) => {
        seedTrade(store, {
          id: `bs-eq-${i}`,
          strategy: 'catalyst-news-lag',
          status: 'closed',
          side: 'YES',
          entryPrice: 0.5,
          estProb: p,
          resolvedOutcome: 'NO',
          pnl: 1,
        });
      });

      // brierSkill = 1 - (0.49 + 0.36 + 0.16 + 0.0441) / 1.00 = -0.0541 < -0.05 -> PRUNED
      const worseProbs = [0.7, 0.6, 0.4, 0.21];
      worseProbs.forEach((p, i) => {
        seedTrade(store, {
          id: `bs-lt-${i}`,
          strategy: 'barrier-vol-quant',
          status: 'closed',
          side: 'YES',
          entryPrice: 0.5,
          estProb: p,
          resolvedOutcome: 'NO',
          pnl: 1,
        });
      });

      const board = evaluateStrategyTournament(store, { now: BASE_NOW });
      const activeArm = getArm(board, 'catalyst-news-lag');
      expect(activeArm.brierSkill).toBe(-0.05);
      expect(activeArm.status).toBe('active');

      const prunedArm = getArm(board, 'barrier-vol-quant');
      expect(prunedArm.brierSkill).toBe(-0.0541);
      expect(prunedArm.status).toBe('pruned');
      expect(prunedArm.transition).toBe('PRUNED_NOW');
      expect(prunedArm.pruneReason).toBe('brierSkill -0.054 < -0.05');
    });

    it('joins all simultaneous prune reasons with "; "', () => {
      const worseProbs = [0.7, 0.6, 0.4, 0.21];
      worseProbs.forEach((p, i) => {
        seedTrade(store, {
          id: `multi-${i}`,
          strategy: 'macro-consensus-arb',
          status: 'closed',
          side: 'YES',
          entryPrice: 0.5,
          estProb: p,
          resolvedOutcome: 'NO',
          pnl: -10,
          clvBps: -400,
        });
      });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'macro-consensus-arb');
      expect(arm.status).toBe('pruned');
      expect(arm.pruneReason).toBe(
        'combinedPnL $-40.00 <= -$35; avgCLV -400bps <= -350bps; brierSkill -0.054 < -0.05',
      );
    });
  });

  // ── SB9: Repeat-offender live circuit breaker (gen >= 3) ──────────────────

  describe('SB9: repeat-offender (gen >= 3) live circuit breaker', () => {
    const BUMP_AT = BASE_NOW - 20_000;

    it('prunes immediately on a single bleeding trade without waiting for pruneMinTrades', () => {
      setArmState(store, 'catalyst-news-lag', { generation: 3, updatedAt: BUMP_AT });
      seedTrade(store, {
        id: 'ro-1',
        strategy: 'catalyst-news-lag',
        status: 'closed',
        pnl: -35,
        clvBps: -350,
        createdAt: BUMP_AT + 100,
      });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.status).toBe('pruned');
      expect(arm.kellyMultiplier).toBe(0);
      expect(arm.transition).toBe('PRUNED_NOW');
      expect(arm.pruneReason).toBe(
        'combinedPnL $-35.00 <= -$35 (repeat-offender circuit); avgCLV -350bps <= -350bps (repeat-offender circuit)',
      );
    });

    it('takes precedence over standard branch so gen >= 3 is not pruned on brierSkill alone', () => {
      setArmState(store, 'barrier-vol-quant', { generation: 3, updatedAt: BUMP_AT });
      [0.7, 0.6, 0.4, 0.21].forEach((p, i) => {
        seedTrade(store, {
          id: `ro-bs-${i}`,
          strategy: 'barrier-vol-quant',
          status: 'closed',
          side: 'YES',
          entryPrice: 0.5,
          estProb: p,
          resolvedOutcome: 'NO',
          pnl: 1,
          clvBps: 50,
          createdAt: BUMP_AT + i,
        });
      });

      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'barrier-vol-quant');
      expect(arm.brierSkill).toBe(-0.0541);
      expect(arm.status).toBe('active');
      expect(arm.transition).toBeNull();
    });
  });

  // ── SB10: Cumulative realized-history auto-prune & recovery guard ─────────

  describe('SB10: cumulative realized-history auto-prune & post-bump recovery guard', () => {
    const BUMP_AT = BASE_NOW - 20_000;

    it('enforces exact boundaries: n >= 15, realizedPnl < -25, avgClv < -100', () => {
      // 14 trades -> NOT pruned
      for (let i = 0; i < 14; i++) {
        seedTrade(store, { id: `c14-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: -2, clvBps: -150 });
      }
      // 15 trades, pnl = -25.00 exactly (not < -25) -> NOT pruned (keep standard prune off via custom opts)
      for (let i = 0; i < 15; i++) {
        seedTrade(store, {
          id: `c15p-${i}`,
          strategy: 'barrier-vol-quant',
          status: 'closed',
          pnl: i === 0 ? -11 : -1,
          clvBps: -150,
        });
      }
      // 15 trades, avgClv = -100 exactly (not < -100) -> NOT pruned
      for (let i = 0; i < 15; i++) {
        seedTrade(store, { id: `c15c-${i}`, strategy: 'endgame-bond', status: 'closed', pnl: -2, clvBps: -100 });
      }
      // 15 trades, pnl = -25.01, avgClv = -101 -> PRUNED
      for (let i = 0; i < 15; i++) {
        seedTrade(store, {
          id: `c15x-${i}`,
          strategy: 'overreaction-fade',
          status: 'closed',
          pnl: i === 0 ? -11.01 : -1,
          clvBps: -101,
        });
      }

      const board = evaluateStrategyTournament(store, { now: BASE_NOW, pruneMaxLossUsd: 500, pruneMinClvBps: -900 });
      expect(getArm(board, 'catalyst-news-lag').status).toBe('active');
      expect(getArm(board, 'barrier-vol-quant').status).toBe('active');
      expect(getArm(board, 'endgame-bond').status).toBe('active');

      const pruned = getArm(board, 'overreaction-fade');
      expect(pruned.status).toBe('pruned');
      expect(pruned.transition).toBe('PRUNED_NOW');
      expect(pruned.pruneReason).toBe('cumulative realized bleed (n=15, pnl=$-25.01, avgCLV=-101bps)');
    });

    it('skips cumulative bleed prune for gen >= 2 when fresh post-bump recovery exists, but never for gen 1', () => {
      // Gen 1 with positive shadow PnL -> still pruned (gen >= 2 required for recovery guard)
      for (let i = 0; i < 15; i++) {
        seedTrade(store, { id: `g1b-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: -2, clvBps: -150, createdAt: BUMP_AT - 1000 });
      }
      seedTrade(store, { id: 'g1-sh', strategy: 'catalyst-news-lag', mode: 'shadow', status: 'closed', pnl: 50, createdAt: BASE_NOW });

      // Gen 2 with positive shadowGenPnl -> spared
      setArmState(store, 'barrier-vol-quant', { generation: 2, updatedAt: BUMP_AT });
      for (let i = 0; i < 15; i++) {
        seedTrade(store, { id: `g2s-${i}`, strategy: 'barrier-vol-quant', status: 'closed', pnl: -2, clvBps: -150, createdAt: BUMP_AT - 1000 });
      }
      seedTrade(store, { id: 'g2-sh', strategy: 'barrier-vol-quant', mode: 'shadow', status: 'closed', pnl: 0.01, createdAt: BUMP_AT + 10 });

      // Gen 2 with 3 post-bump active trades & combinedPnl > 0 -> spared
      setArmState(store, 'endgame-bond', { generation: 2, updatedAt: BUMP_AT });
      for (let i = 0; i < 15; i++) {
        seedTrade(store, { id: `g2a-${i}`, strategy: 'endgame-bond', status: 'closed', pnl: -2, clvBps: -150, createdAt: BUMP_AT - 1000 });
      }
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `g2r-${i}`, strategy: 'endgame-bond', status: 'closed', pnl: 1, createdAt: BUMP_AT + 10 + i });
      }

      // Gen 2 with only 2 post-bump active trades (combinedPnl > 0, allRealizedPnl = -28 < -25) -> NOT spared
      setArmState(store, 'overreaction-fade', { generation: 2, updatedAt: BUMP_AT });
      for (let i = 0; i < 15; i++) {
        seedTrade(store, { id: `g2n-${i}`, strategy: 'overreaction-fade', status: 'closed', pnl: -2, clvBps: -150, createdAt: BUMP_AT - 1000 });
      }
      for (let i = 0; i < 2; i++) {
        seedTrade(store, { id: `g2nr-${i}`, strategy: 'overreaction-fade', status: 'closed', pnl: 1, createdAt: BUMP_AT + 10 + i });
      }

      const board = evaluateStrategyTournament(store, { now: BASE_NOW, pruneMaxLossUsd: 500, pruneMinClvBps: -900 });
      expect(getArm(board, 'catalyst-news-lag').status).toBe('pruned');
      expect(getArm(board, 'barrier-vol-quant').status).toBe('active');
      expect(getArm(board, 'endgame-bond').status).toBe('active');
      expect(getArm(board, 'overreaction-fade').status).toBe('pruned');
    });
  });

  // ── SB11: Shadow resurrection / promotion ─────────────────────────────────

  describe('SB11: shadow resurrection / promotion & Zombie-Resurrection Guard', () => {
    const BUMP_AT = BASE_NOW - 20_000;

    it('never promotes a gen 1 pruned arm even with strong shadow proof', () => {
      setArmState(store, 'catalyst-news-lag', { status: 'pruned', generation: 1, updatedAt: BUMP_AT, pruneReason: 'bleed' });
      for (let i = 0; i < 5; i++) {
        seedTrade(store, { id: `g1p-${i}`, strategy: 'catalyst-news-lag', mode: 'shadow', status: 'closed', pnl: 20, clvBps: 500, createdAt: BUMP_AT + i });
      }
      const arm = getArm(evaluateStrategyTournament(store, { now: BASE_NOW }), 'catalyst-news-lag');
      expect(arm.status).toBe('pruned');
      expect(arm.transition).toBeNull();
    });

    it('promotes gen 2 pruned arm at exact bar (>=3 shadow trades with CLV, avgClv >= 250, shadowPnl > 0) to 0.60x', () => {
      // Fails when shadowGenPnl === 0 (strict > 0)
      setArmState(store, 'catalyst-news-lag', { status: 'pruned', generation: 2, updatedAt: BUMP_AT, pruneReason: 'bleed' });
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `s0-${i}`, strategy: 'catalyst-news-lag', mode: 'shadow', status: 'closed', pnl: 0, clvBps: 300, createdAt: BUMP_AT + i });
      }

      // Fails when 1 of 3 shadow trades lacks clv_bps (shadowClvs.length < reqShadowTrades)
      setArmState(store, 'barrier-vol-quant', { status: 'pruned', generation: 2, updatedAt: BUMP_AT, pruneReason: 'bleed' });
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `sn-${i}`, strategy: 'barrier-vol-quant', mode: 'shadow', status: 'closed', pnl: 5, clvBps: i === 2 ? null : 400, createdAt: BUMP_AT + i });
      }

      // Fails when shadow trades predate arm.updated_at
      setArmState(store, 'endgame-bond', { status: 'pruned', generation: 2, updatedAt: BUMP_AT, pruneReason: 'bleed' });
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `sp-${i}`, strategy: 'endgame-bond', mode: 'shadow', status: 'closed', pnl: 5, clvBps: 400, createdAt: BUMP_AT - 1 });
      }

      // Passes exact bar -> PROMOTED_NOW at 0.60x probation
      setArmState(store, 'overreaction-fade', { status: 'pruned', generation: 2, updatedAt: BUMP_AT, pruneReason: 'bleed' });
      for (let i = 0; i < 3; i++) {
        seedTrade(store, { id: `sok-${i}`, strategy: 'overreaction-fade', mode: 'shadow', status: 'closed', pnl: 0.01, clvBps: 250, createdAt: BUMP_AT + i });
      }

      const board = evaluateStrategyTournament(store, { now: BASE_NOW });
      expect(getArm(board, 'catalyst-news-lag').status).toBe('pruned');
      expect(getArm(board, 'barrier-vol-quant').status).toBe('pruned');
      expect(getArm(board, 'endgame-bond').status).toBe('pruned');

      const promoted = getArm(board, 'overreaction-fade');
      expect(promoted.status).toBe('active');
      expect(promoted.kellyMultiplier).toBe(0.6);
      expect(promoted.pruneReason).toBeNull();
      expect(promoted.transition).toBe('PROMOTED_NOW');
    });

    it('enforces Zombie-Resurrection Guard for gen >= 3 (>=5 shadow trades, >=350bps CLV, 0.45x probation)', () => {
      // 4 shadow trades at 400bps -> NOT enough for gen 3 (even when opts asks for 3 / 250)
      setArmState(store, 'catalyst-news-lag', { status: 'pruned', generation: 3, updatedAt: BUMP_AT, pruneReason: 'repeat' });
      for (let i = 0; i < 4; i++) {
        seedTrade(store, { id: `z4-${i}`, strategy: 'catalyst-news-lag', mode: 'shadow', status: 'closed', pnl: 10, clvBps: 400, createdAt: BUMP_AT + i });
      }

      // 5 shadow trades at 349bps -> NOT enough
      setArmState(store, 'barrier-vol-quant', { status: 'pruned', generation: 3, updatedAt: BUMP_AT, pruneReason: 'repeat' });
      for (let i = 0; i < 5; i++) {
        seedTrade(store, { id: `zclv-${i}`, strategy: 'barrier-vol-quant', mode: 'shadow', status: 'closed', pnl: 10, clvBps: 349, createdAt: BUMP_AT + i });
      }

      // 5 shadow trades at 350bps, pnl > 0 -> PROMOTED_NOW at 0.45x
      setArmState(store, 'endgame-bond', { status: 'pruned', generation: 3, updatedAt: BUMP_AT, pruneReason: 'repeat' });
      for (let i = 0; i < 5; i++) {
        seedTrade(store, { id: `zok-${i}`, strategy: 'endgame-bond', mode: 'shadow', status: 'closed', pnl: 1, clvBps: 350, createdAt: BUMP_AT + i });
      }

      const board = evaluateStrategyTournament(store, {
        now: BASE_NOW,
        promoteShadowTrades: 3,
        promoteMinClvBps: 250,
      });
      expect(getArm(board, 'catalyst-news-lag').status).toBe('pruned');
      expect(getArm(board, 'barrier-vol-quant').status).toBe('pruned');

      const promoted = getArm(board, 'endgame-bond');
      expect(promoted.status).toBe('active');
      expect(promoted.kellyMultiplier).toBe(0.45);
      expect(promoted.pruneReason).toBeNull();
      expect(promoted.transition).toBe('PROMOTED_NOW');
    });
  });

  // ── SB12: Leaderboard sorting ─────────────────────────────────────────────

  describe('SB12: leaderboard sorting order', () => {
    it('sorts active before pruned, then kellyMultiplier DESC, then combinedPnl DESC', () => {
      // Active high kelly (10 wins)
      for (let i = 0; i < 10; i++) {
        seedTrade(store, { id: `top-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: 2 });
      }
      // Two active arms tied on kellyMultiplier (1 win each) with different combinedPnl
      seedTrade(store, { id: 'tie-hi', strategy: 'barrier-vol-quant', status: 'closed', pnl: 20 });
      seedTrade(store, { id: 'tie-lo', strategy: 'endgame-bond', status: 'closed', pnl: 5 });

      // Two pruned arms with different combinedPnl
      setArmState(store, 'overreaction-fade', { status: 'pruned', generation: 1, pruneReason: 'p1' });
      seedTrade(store, { id: 'p-hi', strategy: 'overreaction-fade', status: 'closed', pnl: -5 });
      setArmState(store, 'macro-consensus-arb', { status: 'pruned', generation: 1, pruneReason: 'p2' });
      seedTrade(store, { id: 'p-lo', strategy: 'macro-consensus-arb', status: 'closed', pnl: -25 });

      const board = evaluateStrategyTournament(store, { now: BASE_NOW });
      const activeIdxMax = Math.max(...board.map((e, idx) => (e.status === 'active' ? idx : -1)));
      const prunedIdxMin = Math.min(...board.map((e, idx) => (e.status === 'pruned' ? idx : Number.POSITIVE_INFINITY)));
      expect(activeIdxMax).toBeLessThan(prunedIdxMin);

      expect(board[0].name).toBe('catalyst-news-lag');
      expect(board[1].name).toBe('barrier-vol-quant');
      expect(board[2].name).toBe('endgame-bond');

      const prunedSlice = board.filter((e) => e.status === 'pruned');
      expect(prunedSlice.map((e) => e.name)).toEqual(['overreaction-fade', 'macro-consensus-arb']);
    });
  });

  // ── SB13: Persistence, updated_at stability, idempotency & determinism ────

  describe('SB13: persistence, updated_at stability, idempotency & determinism', () => {
    it('preserves updated_at in SQLite when no transition occurs and updates it on transition', () => {
      const INIT_TS = BASE_NOW - 80_000;
      setArmState(store, 'catalyst-news-lag', { updatedAt: INIT_TS });
      setArmState(store, 'barrier-vol-quant', { updatedAt: INIT_TS });

      // Trigger prune on barrier-vol-quant only
      for (let i = 0; i < 4; i++) {
        seedTrade(store, { id: `tr-${i}`, strategy: 'barrier-vol-quant', status: 'closed', pnl: -10 });
      }

      evaluateStrategyTournament(store, { now: BASE_NOW });
      expect(store.getStrategy('catalyst-news-lag')?.updated_at).toBe(INIT_TS);
      expect(store.getStrategy('barrier-vol-quant')?.updated_at).toBe(BASE_NOW);
      expect(store.getStrategy('barrier-vol-quant')?.status).toBe('pruned');
    });

    it('is idempotent on repeat evaluation and deterministic across independent stores', () => {
      const other = createTempStore();
      try {
        for (const s of [store, other.store]) {
          seedTrade(s, { id: 'd-1', strategy: 'catalyst-news-lag', status: 'closed', pnl: 12.34, clvBps: 180 });
          seedTrade(s, { id: 'd-2', strategy: 'barrier-vol-quant', status: 'closed', pnl: -4.56, clvBps: -90 });
        }

        const first = evaluateStrategyTournament(store, { now: BASE_NOW });
        const second = evaluateStrategyTournament(store, { now: BASE_NOW + 5_000 });
        const fromOther = evaluateStrategyTournament(other.store, { now: BASE_NOW });

        expect(first).toEqual(fromOther);
        expect(second).toEqual(first);
      } finally {
        other.store.close();
        fs.rmSync(other.tmpDir, { recursive: true, force: true });
      }
    });
  });

  // ── SB14: Input purity & NaN / zero / negative option edge cases ──────────

  describe('SB14: input purity & NaN / zero / negative option edge cases', () => {
    it('does not mutate frozen opts object', () => {
      const opts: Pick<
        TournamentOptions,
        'now' | 'pruneMinTrades' | 'pruneMaxLossUsd' | 'pruneMinClvBps' | 'promoteShadowTrades' | 'promoteMinClvBps'
      > = Object.freeze({
        now: BASE_NOW,
        pruneMinTrades: 4,
        pruneMaxLossUsd: 35,
        pruneMinClvBps: -350,
        promoteShadowTrades: 3,
        promoteMinClvBps: 250,
      });

      expect(() => evaluateStrategyTournament(store, opts)).not.toThrow();
    });

    it('fails closed on NaN prune/promote thresholds without spurious transitions', () => {
      // Bleeding active arm with NaN prune thresholds -> does NOT prune
      for (let i = 0; i < 4; i++) {
        seedTrade(store, { id: `nan-p-${i}`, strategy: 'catalyst-news-lag', status: 'closed', pnl: -100, clvBps: -900 });
      }
      // Strong shadow proof on pruned gen 2 arm with NaN promote thresholds -> does NOT promote
      setArmState(store, 'barrier-vol-quant', { status: 'pruned', generation: 2, updatedAt: BASE_NOW - 20_000, pruneReason: 'bleed' });
      for (let i = 0; i < 5; i++) {
        seedTrade(store, { id: `nan-s-${i}`, strategy: 'barrier-vol-quant', mode: 'shadow', status: 'closed', pnl: 50, clvBps: 800, createdAt: BASE_NOW - 10_000 + i });
      }

      const board = evaluateStrategyTournament(store, {
        now: BASE_NOW,
        pruneMaxLossUsd: Number.NaN,
        pruneMinClvBps: Number.NaN,
        promoteShadowTrades: Number.NaN,
        promoteMinClvBps: Number.NaN,
      });
      expect(getArm(board, 'catalyst-news-lag').status).toBe('active');
      expect(getArm(board, 'barrier-vol-quant').status).toBe('pruned');
    });

    it('handles pruneMinTrades = 0 and pruneMaxLossUsd = 0 deterministically', () => {
      // With 0 trades (combinedPnl = 0 <= -0), standard prune triggers on active arms
      const board = evaluateStrategyTournament(store, {
        now: BASE_NOW,
        pruneMinTrades: 0,
        pruneMaxLossUsd: 0,
      });
      for (const entry of board) {
        expect(entry.status).toBe('pruned');
        expect(entry.kellyMultiplier).toBe(0);
        expect(entry.transition).toBe('PRUNED_NOW');
      }
    });
  });
});
