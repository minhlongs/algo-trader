/**
 * Unit tests for strategy-tournament-seeding.ts
 *
 * Deterministic coverage for `ensureTournamentStrategies`:
 * - Happy path: seeds all 8 DEFAULT_STRATEGY_ARMS into poly_strategies
 * - Idempotency: repeated calls do not duplicate or mutate existing arms
 * - Return value: listStrategies ordering (status ASC, kelly_multiplier DESC, name ASC)
 * - Default values: kelly=1.0, alpha=2.0, beta=2.0, generation=1, status='active'
 * - Timestamp propagation: nowMs flows into updated_at
 * - Default timestamp: when nowMs omitted, uses Date.now()
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { ensureTournamentStrategies } from '../strategy-tournament-seeding';
import { DEFAULT_STRATEGY_ARMS } from '../strategy-tournament-types';

describe('strategy-tournament-seeding', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 12, 10, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tournament-seeding-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('ensureTournamentStrategies — happy path', () => {
    it('seeds all 8 default strategy arms', () => {
      const arms = ensureTournamentStrategies(store, t0);
      expect(arms).toHaveLength(DEFAULT_STRATEGY_ARMS.length);
      expect(arms).toHaveLength(8);

      const names = arms.map((a) => a.name);
      for (const arm of DEFAULT_STRATEGY_ARMS) {
        expect(names).toContain(arm.name);
      }
    });

    it('returns arms with correct default bandit values', () => {
      const arms = ensureTournamentStrategies(store, t0);
      for (const arm of arms) {
        expect(arm.status).toBe('active');
        expect(arm.kelly_multiplier).toBe(1.0);
        expect(arm.alpha).toBe(2.0);
        expect(arm.beta).toBe(2.0);
        expect(arm.generation).toBe(1);
        expect(arm.prune_reason).toBeNull();
      }
    });

    it('propagates rule_directive from DEFAULT_STRATEGY_ARMS', () => {
      const arms = ensureTournamentStrategies(store, t0);
      const byName = new Map(arms.map((a) => [a.name, a]));
      for (const arm of DEFAULT_STRATEGY_ARMS) {
        const row = byName.get(arm.name);
        expect(row).toBeDefined();
        expect(row!.rule_directive).toBe(arm.ruleDirective);
      }
    });

    it('sets updated_at to provided nowMs', () => {
      const arms = ensureTournamentStrategies(store, t0);
      for (const arm of arms) {
        expect(arm.updated_at).toBe(t0);
      }
    });
  });

  describe('ensureTournamentStrategies — idempotency', () => {
    it('does not duplicate arms on repeated calls', () => {
      ensureTournamentStrategies(store, t0);
      ensureTournamentStrategies(store, t0);
      ensureTournamentStrategies(store, t0);

      const arms = ensureTournamentStrategies(store, t0);
      expect(arms).toHaveLength(DEFAULT_STRATEGY_ARMS.length);

      const names = arms.map((a) => a.name);
      const uniqueNames = new Set(names);
      expect(uniqueNames.size).toBe(names.length);
    });

    it('preserves existing arm state on re-seed (bandit updates not overwritten)', () => {
      ensureTournamentStrategies(store, t0);

      store.updateStrategyBandit('catalyst-news-lag', {
        status: 'pruned',
        kellyMultiplier: 0.5,
        alpha: 5.0,
        beta: 3.0,
        pruneReason: 'test-prune',
      });

      const t1 = t0 + 1000;
      const arms = ensureTournamentStrategies(store, t1);

      const catalystArm = arms.find((a) => a.name === 'catalyst-news-lag');
      expect(catalystArm).toBeDefined();
      expect(catalystArm!.status).toBe('pruned');
      expect(catalystArm!.kelly_multiplier).toBe(0.5);
      expect(catalystArm!.alpha).toBe(5.0);
      expect(catalystArm!.beta).toBe(3.0);
      expect(catalystArm!.generation).toBe(1);
      expect(catalystArm!.prune_reason).toBe('test-prune');
      expect(catalystArm!.updated_at).toBe(t0);
    });
  });

  describe('ensureTournamentStrategies — return value ordering', () => {
    it('returns arms ordered by status ASC, kelly_multiplier DESC, name ASC', () => {
      ensureTournamentStrategies(store, t0);

      store.updateStrategyBandit('endgame-bond', {
        status: 'pruned',
        kellyMultiplier: 0.0,
        alpha: 2.0,
        beta: 2.0,
        pruneReason: 'ordering-test',
      });
      store.updateStrategyBandit('smart-money-flow', {
        status: 'pruned',
        kellyMultiplier: 0.0,
        alpha: 2.0,
        beta: 2.0,
        pruneReason: 'ordering-test',
      });
      store.updateStrategyBandit('macro-consensus-arb', {
        status: 'active',
        kellyMultiplier: 2.0,
        alpha: 2.0,
        beta: 2.0,
        pruneReason: null,
      });

      const arms = ensureTournamentStrategies(store, t0);

      expect(arms).toHaveLength(8);

      const activeArms = arms.filter((a) => a.status === 'active');
      const prunedArms = arms.filter((a) => a.status === 'pruned');

      expect(activeArms).toHaveLength(6);
      expect(prunedArms).toHaveLength(2);

      expect(activeArms[0].name).toBe('macro-consensus-arb');
      expect(activeArms[0].kelly_multiplier).toBe(2.0);

      const activeNames = activeArms.map((a) => a.name);
      expect(activeNames[0]).toBe('macro-consensus-arb');
      expect(activeNames.slice(1)).toEqual([...activeNames.slice(1)].sort());

      const prunedNames = prunedArms.map((a) => a.name);
      expect(prunedNames).toEqual([...prunedNames].sort());

      const expectedOrder = ['macro-consensus-arb', ...activeNames.slice(1).sort(), ...prunedNames.sort()];
      expect(arms.map((a) => a.name)).toEqual(expectedOrder);
    });
  });

  describe('ensureTournamentStrategies — default timestamp', () => {
    it('uses Date.now() when nowMs omitted', () => {
      const before = Date.now();
      const arms = ensureTournamentStrategies(store);
      const after = Date.now();

      for (const arm of arms) {
        expect(arm.updated_at).toBeGreaterThanOrEqual(before);
        expect(arm.updated_at).toBeLessThanOrEqual(after);
      }
    });
  });

  describe('ensureTournamentStrategies — edge cases', () => {
    it('preserves all arm names in lowercase', () => {
      const arms = ensureTournamentStrategies(store, t0);
      for (const arm of arms) {
        expect(arm.name).toBe(arm.name.toLowerCase());
        expect(arm.name).toMatch(/^[a-z0-9-]+$/);
      }
    });

    it('returns all arms even if some already exist with different timestamps', () => {
      const t1 = t0 - 5000;
      ensureTournamentStrategies(store, t1);

      const t2 = t0 + 5000;
      const arms = ensureTournamentStrategies(store, t2);

      expect(arms).toHaveLength(8);
      for (const arm of arms) {
        expect(arm.updated_at).toBe(t1);
      }
    });

    it('preserves rule_directive of pre-existing arm even if DEFAULT_STRATEGY_ARMS changes', () => {
      ensureTournamentStrategies(store, t0);

      store.updateStrategyBandit('catalyst-news-lag', {
        status: 'active',
        kellyMultiplier: 1.0,
        alpha: 2.0,
        beta: 2.0,
        pruneReason: null,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const db = (store as any).db;
      db.prepare(`UPDATE poly_strategies SET rule_directive = 'stale-directive-v1' WHERE name = 'catalyst-news-lag'`).run();

      const arms = ensureTournamentStrategies(store, t0 + 1000);
      const catalystArm = arms.find((a) => a.name === 'catalyst-news-lag');
      expect(catalystArm).toBeDefined();
      expect(catalystArm!.rule_directive).toBe('stale-directive-v1');
    });
  });
});