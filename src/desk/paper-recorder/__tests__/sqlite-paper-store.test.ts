/**
 * SQLite Paper Store Regression Tests
 *
 * Validates modularization of sqlite-paper-store.ts into companion modules:
 * - Schema & migrations (sqlite-paper-store-schema.ts)
 * - Types & interfaces (sqlite-paper-store-types.ts)
 * - Validation guards (sqlite-paper-store-validation.ts)
 * - Analytics helpers (sqlite-paper-store-analytics.ts)
 * - Strategy arms operations (sqlite-paper-store-strategy-arms.ts)
 * - Fair values operations (sqlite-paper-store-fair-values.ts)
 *
 * All public exports remain unchanged; these tests ensure 100% behavioral parity.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  SqlitePaperStore,
  getPaperDbPath,
  getPaperStore,
  __setPaperStoreForTests,
} from '../sqlite-paper-store';
import type { PaperTradeRecordInput } from '../sqlite-paper-store-types';
import { SCHEMA_SQL, migrateColumns } from '../sqlite-paper-store-schema';
import { validateTradeRecord, validateResolution, validateEarlyExit } from '../sqlite-paper-store-validation';
import { computeBrierScorecard, aggregateThemeExposure, computeStats } from '../sqlite-paper-store-analytics';
import { seedStrategies, listStrategies, getStrategy, updateStrategyBandit, evolveStrategyRule } from '../sqlite-paper-store-strategy-arms';
import { upsertFairValue, listFairValues, getFairValue } from '../sqlite-paper-store-fair-values';
import { insertTrade, normalizeTradeRecordInput } from '../sqlite-paper-store-record';
import { buildScorecard, selectScoredClosedRows } from '../sqlite-paper-store-scorecard';

describe('SQLite Paper Store Modularization', () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-store-test-'));
    dbPath = path.join(tmpDir, 'test-trades.db');
  });

  afterEach(() => {
    __setPaperStoreForTests(null);
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('Schema Module (sqlite-paper-store-schema.ts)', () => {
    it('exports SCHEMA_SQL with all three tables', () => {
      expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS paper_trades_v3');
      expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS poly_strategies');
      expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS poly_fair_values');
    });

    it('exports migrateColumns function', () => {
      expect(typeof migrateColumns).toBe('function');
    });

    it('migrateColumns adds all calibration columns idempotently', () => {
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);

      // Second call should be idempotent (no errors)
      migrateColumns(db);

      const info = db.prepare('PRAGMA table_info(paper_trades_v3)').all() as Array<{ name: string }>;
      const columns = info.map((c) => c.name);
      expect(columns).toContain('est_prob');
      expect(columns).toContain('thesis');
      expect(columns).toContain('theme');
      expect(columns).toContain('taker_fee');
      expect(columns).toContain('slippage_bps');
      expect(columns).toContain('venue');
      expect(columns).toContain('mode');
      expect(columns).toContain('mtm_price');
      expect(columns).toContain('mtm_pnl');
      expect(columns).toContain('clv_bps');
      expect(columns).toContain('mtm_updated_at');
      expect(columns).toContain('exit_reason');
      db.close();
    });
  });

  describe('Validation Module (sqlite-paper-store-validation.ts)', () => {
    it('validateTradeRecord rejects invalid side', () => {
      const trade: PaperTradeRecordInput = {
        id: 'test-1',
        marketId: 'market-1',
        side: 'INVALID' as any,
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid side/);
    });

    it('validateTradeRecord rejects empty marketId', () => {
      const trade: PaperTradeRecordInput = {
        id: 'test-2',
        marketId: '',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid market_id/);
    });

    it('validateTradeRecord rejects entryPrice >= 1', () => {
      const trade: PaperTradeRecordInput = {
        id: 'test-3',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 1.0,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid entry_price/);
    });

    it('validateTradeRecord rejects confidence > 1', () => {
      const trade: PaperTradeRecordInput = {
        id: 'test-4',
        marketId: 'market-4',
        side: 'NO',
        sizeUsd: 100,
        entryPrice: 0.3,
        strategy: 'test',
        source: 'test',
        confidence: 80, // percent-scale bug
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid confidence/);
    });

    it('validateTradeRecord accepts valid trade', () => {
      const trade: PaperTradeRecordInput = {
        id: 'test-5',
        marketId: 'market-5',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.65,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.75,
      };
      expect(() => validateTradeRecord(trade)).not.toThrow();
    });

    it('validateResolution rejects exitPrice > 1', () => {
      const res = {
        exitPrice: 1.5,
        pnl: 10,
        outcome: 'YES' as const,
        resolutionSource: 'clob-api',
        resolvedAt: Date.now(),
      };
      expect(() => validateResolution('test-id', res)).toThrow(/Invalid resolution exit_price/);
    });

    it('validateResolution rejects invalid outcome', () => {
      const res = {
        exitPrice: 0.5,
        pnl: 10,
        outcome: 'MAYBE' as any,
        resolutionSource: 'clob-api',
        resolvedAt: Date.now(),
      };
      expect(() => validateResolution('test-id', res)).toThrow(/Invalid resolution outcome/);
    });

    it('validateEarlyExit rejects exitPrice <= 0', () => {
      const payload = {
        exitPrice: 0,
        pnl: -5,
        reason: 'stop-loss',
        closedAt: Date.now(),
      };
      expect(() => validateEarlyExit('test-id', payload)).toThrow(/Invalid early-exit price/);
    });

    it('validateEarlyExit accepts valid payload', () => {
      const payload = {
        exitPrice: 0.45,
        pnl: -5.5,
        reason: 'stop-loss',
        closedAt: Date.now(),
      };
      expect(() => validateEarlyExit('test-id', payload)).not.toThrow();
    });
  });

  describe('Analytics Module (sqlite-paper-store-analytics.ts)', () => {
    it('computeBrierScorecard handles empty rows', () => {
      const result = computeBrierScorecard([]);
      expect(result.scoredCount).toBe(0);
      expect(result.brierScore).toBeNull();
      expect(result.buckets).toEqual([]);
    });

    it('computeBrierScorecard computes Brier score and buckets', () => {
      const rows = [
        { est_prob: 0.15, resolved_outcome: 'YES' as const },
        { est_prob: 0.25, resolved_outcome: 'NO' as const },
        { est_prob: 0.85, resolved_outcome: 'YES' as const },
      ];
      const result = computeBrierScorecard(rows);
      expect(result.scoredCount).toBe(3);
      // Brier score: ((0.15-1)^2 + (0.25-0)^2 + (0.85-1)^2) / 3 = (0.7225 + 0.0625 + 0.0225) / 3 = 0.2692
      expect(result.brierScore).toBeCloseTo(0.2692, 3);
      expect(result.buckets.length).toBeGreaterThan(0);
    });

    it('computeBrierScorecard skips invalid est_prob', () => {
      const rows = [
        { est_prob: null, resolved_outcome: 'YES' as const },
        { est_prob: 0, resolved_outcome: 'NO' as const },
        { est_prob: 1, resolved_outcome: 'YES' as const },
        { est_prob: 0.5, resolved_outcome: 'YES' as const },
      ];
      const result = computeBrierScorecard(rows);
      expect(result.scoredCount).toBe(1);
    });

    it('aggregateThemeExposure groups by theme', () => {
      const rows = [
        { theme: 'btc', size_usd: 100 },
        { theme: 'BTC', size_usd: 50 },
        { theme: null, size_usd: 75 },
        { theme: '  ', size_usd: 25 },
      ];
      const result = aggregateThemeExposure(rows);
      expect(result.btc.count).toBe(2);
      expect(result.btc.exposureUsd).toBe(150);
      expect(result.untagged.count).toBe(2);
      expect(result.untagged.exposureUsd).toBe(100);
    });

    it('computeStats aggregates open/closed/wins/losses', () => {
      const rows = [
        { status: 'open', pnl: null, source: 'qwen' },
        { status: 'closed', pnl: 10, source: 'qwen' },
        { status: 'closed', pnl: -5, source: 'polymarket' },
      ];
      const result = computeStats(rows);
      expect(result.total).toBe(3);
      expect(result.open).toBe(1);
      expect(result.closed).toBe(2);
      expect(result.wins).toBe(1);
      expect(result.losses).toBe(1);
      expect(result.totalPnl).toBe(5);
      expect(result.winRate).toBe(0.5);
    });
  });

  describe('SqlitePaperStore Integration', () => {
    it('record() uses validation guard and inserts trade', () => {
      const store = new SqlitePaperStore(dbPath);
      const trade: PaperTradeRecordInput = {
        id: 'trade-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.55,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.7,
        estProb: 0.6,
        theme: 'btc',
      };
      store.record(trade);
      const row = store.get('trade-1');
      expect(row).not.toBeNull();
      expect(row!.id).toBe('trade-1');
      expect(row!.side).toBe('YES');
      expect(row!.entry_price).toBe(0.55);
      store.close();
    });

    it('record() throws on invalid trade (validation guard)', () => {
      const store = new SqlitePaperStore(dbPath);
      const trade: PaperTradeRecordInput = {
        id: 'trade-2',
        marketId: 'market-2',
        side: 'INVALID' as any,
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      };
      expect(() => store.record(trade)).toThrow(/Invalid side/);
      store.close();
    });

    it('markResolved() uses validation guard and updates row', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-3',
        marketId: 'market-3',
        side: 'NO',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'mean-reversion',
        source: 'qwen',
        confidence: 0.6,
      });
      const updated = store.markResolved('trade-3', {
        exitPrice: 0.9,
        pnl: -25,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: Date.now(),
      });
      expect(updated).toBe(true);
      const row = store.get('trade-3');
      expect(row!.status).toBe('closed');
      expect(row!.exit_price).toBe(0.9);
      expect(row!.pnl).toBe(-25);
      store.close();
    });

    it('markResolved() throws on invalid resolution (validation guard)', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-4',
        marketId: 'market-4',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      });
      expect(() =>
        store.markResolved('trade-4', {
          exitPrice: 1.5,
          pnl: 10,
          outcome: 'YES',
          resolutionSource: 'clob-api',
          resolvedAt: Date.now(),
        }),
      ).toThrow(/Invalid resolution exit_price/);
      store.close();
    });

    it('closeEarly() uses validation guard and updates row', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-5',
        marketId: 'market-5',
        side: 'YES',
        sizeUsd: 75,
        entryPrice: 0.6,
        strategy: 'breakout',
        source: 'qwen',
        confidence: 0.65,
      });
      const updated = store.closeEarly('trade-5', {
        exitPrice: 0.55,
        pnl: -3.75,
        reason: 'stop-loss',
        closedAt: Date.now(),
      });
      expect(updated).toBe(true);
      const row = store.get('trade-5');
      expect(row!.status).toBe('closed');
      expect(row!.exit_price).toBe(0.55);
      expect(row!.exit_reason).toBe('stop-loss');
      store.close();
    });

    it('closeEarly() throws on invalid payload (validation guard)', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-6',
        marketId: 'market-6',
        side: 'NO',
        sizeUsd: 50,
        entryPrice: 0.3,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      });
      expect(() =>
        store.closeEarly('trade-6', {
          exitPrice: 0,
          pnl: -10,
          reason: 'stop-loss',
          closedAt: Date.now(),
        }),
      ).toThrow(/Invalid early-exit price/);
      store.close();
    });

    it('stats() uses computeStats helper', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-7',
        marketId: 'market-7',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
      });
      store.markResolved('trade-7', {
        exitPrice: 1,
        pnl: 100,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: Date.now(),
      });
      const stats = store.stats();
      expect(stats.total).toBe(1);
      expect(stats.closed).toBe(1);
      expect(stats.wins).toBe(1);
      expect(stats.totalPnl).toBe(100);
      store.close();
    });

    it('getOpenByTheme() uses aggregateThemeExposure helper', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-8',
        marketId: 'market-8',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: 'btc',
      });
      store.record({
        id: 'trade-9',
        marketId: 'market-9',
        side: 'NO',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: 'eth',
      });
      const byTheme = store.getOpenByTheme();
      expect(byTheme.btc.count).toBe(1);
      expect(byTheme.btc.exposureUsd).toBe(100);
      expect(byTheme.eth.count).toBe(1);
      expect(byTheme.eth.exposureUsd).toBe(50);
      store.close();
    });

    it('scorecard() uses computeBrierScorecard helper', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'trade-10',
        marketId: 'market-10',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        estProb: 0.7,
      });
      store.markResolved('trade-10', {
        exitPrice: 1,
        pnl: 100,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: Date.now(),
      });
      const scorecard = store.scorecard();
      expect(scorecard.scoredCount).toBe(1);
      expect(scorecard.brierScore).toBeCloseTo(0.09, 2);
      expect(scorecard.buckets.length).toBeGreaterThan(0);
      store.close();
    });
  });

  describe('Legacy Migration & NaN Boundaries', () => {
    it('migrateColumns adds columns to legacy v3 table missing PolyKit fields', () => {
      // Simulate a pre-PolyKit ledger: raw v3 table without the 12 calibration columns
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS paper_trades_v3 (
          id                TEXT PRIMARY KEY,
          market_id         TEXT NOT NULL,
          side              TEXT NOT NULL CHECK (side IN ('BUY','SELL','YES','NO')),
          size_usd          REAL NOT NULL,
          entry_price       REAL NOT NULL,
          exit_price        REAL,
          pnl               REAL,
          strategy          TEXT NOT NULL,
          source            TEXT NOT NULL DEFAULT 'legacy',
          confidence        REAL NOT NULL DEFAULT 0,
          status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
          created_at        INTEGER NOT NULL,
          closed_at         INTEGER,
          resolution_source TEXT,
          resolved_outcome  TEXT
        );
        INSERT INTO paper_trades_v3 (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at)
        VALUES ('legacy-1', 'market-legacy', 'YES', 100, 0.5, 'old-strategy', 'legacy', 0.6, 'open', 1700000000000);
      `);

      // Run migration (adds 12 PolyKit columns)
      migrateColumns(db);

      // Verify legacy row survived with defaults
      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('legacy-1') as any;
      expect(row).not.toBeNull();
      expect(row.venue).toBe('polymarket');
      expect(row.mode).toBe('active');
      expect(row.est_prob).toBeNull();
      expect(row.theme).toBeNull();
      expect(row.mtm_price).toBeNull();
      db.close();
    });

    it('validateTradeRecord rejects NaN entry_price', () => {
      const trade: PaperTradeRecordInput = {
        id: 'nan-1',
        marketId: 'market-nan',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: NaN,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid entry_price/);
    });

    it('validateTradeRecord rejects Infinity size_usd', () => {
      const trade: PaperTradeRecordInput = {
        id: 'inf-1',
        marketId: 'market-inf',
        side: 'NO',
        sizeUsd: Infinity,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid size_usd/);
    });

    it('validateTradeRecord rejects NaN confidence', () => {
      const trade: PaperTradeRecordInput = {
        id: 'nan-2',
        marketId: 'market-nan-2',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'test',
        confidence: NaN,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid confidence/);
    });

    it('validateTradeRecord rejects NaN est_prob', () => {
      const trade: PaperTradeRecordInput = {
        id: 'nan-3',
        marketId: 'market-nan-3',
        side: 'NO',
        sizeUsd: 75,
        entryPrice: 0.3,
        strategy: 'test',
        source: 'test',
        confidence: 0.5,
        estProb: NaN,
      };
      expect(() => validateTradeRecord(trade)).toThrow(/Invalid est_prob/);
    });

    it('validateResolution rejects NaN exit_price', () => {
      const res = {
        exitPrice: NaN,
        pnl: 10,
        outcome: 'YES' as const,
        resolutionSource: 'clob-api',
        resolvedAt: Date.now(),
      };
      expect(() => validateResolution('test-nan', res)).toThrow(/Invalid resolution exit_price/);
    });

    it('validateEarlyExit rejects Infinity pnl', () => {
      const payload = {
        exitPrice: 0.5,
        pnl: Infinity,
        reason: 'stop-loss',
        closedAt: Date.now(),
      };
      expect(() => validateEarlyExit('test-inf', payload)).toThrow(/Invalid early-exit pnl/);
    });
  });

  describe('Strategy Arms Module (sqlite-paper-store-strategy-arms.ts)', () => {
    let db: DatabaseSync;

    beforeEach(() => {
      db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);
    });

    afterEach(() => {
      db.close();
    });

    it('seedStrategies inserts arms idempotently', () => {
      const arms = [
        { name: 'momentum', ruleDirective: 'Buy breakouts' },
        { name: 'mean-reversion', ruleDirective: 'Fade extremes' },
      ];
      seedStrategies(db, arms, 1700000000000);
      const rows = listStrategies(db);
      expect(rows.length).toBe(2);
      expect(rows[0].name).toBe('mean-reversion'); // sorted by name ASC
      expect(rows[1].name).toBe('momentum');

      // Second call is idempotent (INSERT OR IGNORE)
      seedStrategies(db, arms, 1700000001000);
      expect(listStrategies(db).length).toBe(2);
    });

    it('getStrategy returns arm by name (case-insensitive)', () => {
      seedStrategies(db, [{ name: 'breakout', ruleDirective: 'Buy momentum' }], 1700000000000);
      const arm = getStrategy(db, 'BREAKOUT');
      expect(arm).not.toBeNull();
      expect(arm!.name).toBe('breakout');
      expect(arm!.kelly_multiplier).toBe(1.0);
    });

    it('updateStrategyBandit updates status and kelly_multiplier', () => {
      seedStrategies(db, [{ name: 'test-arm', ruleDirective: 'Test' }], 1700000000000);
      updateStrategyBandit(db, 'test-arm', {
        status: 'pruned',
        kellyMultiplier: 0.5,
        alpha: 1.0,
        beta: 3.0,
        pruneReason: 'poor-performance',
        updatedAt: 1700000002000,
      });
      const arm = getStrategy(db, 'test-arm');
      expect(arm!.status).toBe('pruned');
      expect(arm!.kelly_multiplier).toBe(0.5);
      expect(arm!.prune_reason).toBe('poor-performance');
    });

    it('evolveStrategyRule increments generation and updates rule', () => {
      seedStrategies(db, [{ name: 'evolve-me', ruleDirective: 'Old rule' }], 1700000000000);
      const evolved = evolveStrategyRule(db, 'evolve-me', 'New rule', 1700000003000);
      expect(evolved.generation).toBe(2);
      expect(evolved.rule_directive).toBe('New rule');
    });

    it('evolveStrategyRule creates new arm as pruned if not found', () => {
      const created = evolveStrategyRule(db, 'new-arm', 'Fresh rule', 1700000004000);
      expect(created.name).toBe('new-arm');
      expect(created.status).toBe('pruned');
      expect(created.generation).toBe(2);
      expect(created.prune_reason).toBe('evolved-new-arm-awaiting-shadow-proof');
    });
  });

  describe('Fair Values Module (sqlite-paper-store-fair-values.ts)', () => {
    let db: DatabaseSync;

    beforeEach(() => {
      db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);
    });

    afterEach(() => {
      db.close();
    });

    it('upsertFairValue inserts and updates on conflict', () => {
      const fv1 = {
        condition_id: 'cond-1',
        question: 'Will BTC hit 100k?',
        yes_token_id: 'yes-1',
        no_token_id: 'no-1',
        fair_prob_yes: 0.6,
        confidence: 0.8,
        strategy_arm: 'momentum',
        theme: 'btc',
        thesis: 'Bull run',
        calibrated_mid: 0.58,
        updated_at: 1700000000000,
        expires_at: 1700086400000,
      };
      upsertFairValue(db, fv1);
      const fetched = getFairValue(db, 'cond-1');
      expect(fetched).not.toBeNull();
      expect(fetched!.fair_prob_yes).toBe(0.6);

      // Upsert with new value
      const fv2 = { ...fv1, fair_prob_yes: 0.7, updated_at: 1700000001000 };
      upsertFairValue(db, fv2);
      const updated = getFairValue(db, 'cond-1');
      expect(updated!.fair_prob_yes).toBe(0.7);
      expect(updated!.updated_at).toBe(1700000001000);
    });

    it('listFairValues returns all when activeOnly=false', () => {
      const nowMs = 1700000000000;
      upsertFairValue(db, {
        condition_id: 'exp-1',
        question: 'Expired?',
        yes_token_id: 'y1',
        no_token_id: 'n1',
        fair_prob_yes: 0.5,
        confidence: 0.9,
        strategy_arm: 'test',
        theme: 'test',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: nowMs,
        expires_at: nowMs - 1000, // expired
      });
      upsertFairValue(db, {
        condition_id: 'active-1',
        question: 'Active?',
        yes_token_id: 'y2',
        no_token_id: 'n2',
        fair_prob_yes: 0.6,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'test',
        thesis: 'test',
        calibrated_mid: 0.55,
        updated_at: nowMs,
        expires_at: nowMs + 10000, // active
      });
      const all = listFairValues(db, { activeOnly: false, nowMs, limit: 10 });
      expect(all.length).toBe(2);
    });

    it('listFairValues filters to active when activeOnly=true', () => {
      const nowMs = 1700000000000;
      upsertFairValue(db, {
        condition_id: 'exp-2',
        question: 'Expired?',
        yes_token_id: 'y1',
        no_token_id: 'n1',
        fair_prob_yes: 0.5,
        confidence: 0.9,
        strategy_arm: 'test',
        theme: 'test',
        thesis: 'test',
        calibrated_mid: 0.5,
        updated_at: nowMs,
        expires_at: nowMs - 1000, // expired
      });
      upsertFairValue(db, {
        condition_id: 'active-2',
        question: 'Active?',
        yes_token_id: 'y2',
        no_token_id: 'n2',
        fair_prob_yes: 0.6,
        confidence: 0.8,
        strategy_arm: 'test',
        theme: 'test',
        thesis: 'test',
        calibrated_mid: 0.55,
        updated_at: nowMs,
        expires_at: nowMs + 10000, // active
      });
      const activeOnly = listFairValues(db, { activeOnly: true, nowMs, limit: 10 });
      expect(activeOnly.length).toBe(1);
      expect(activeOnly[0].condition_id).toBe('active-2');
    });
  });

  describe('Record Module (sqlite-paper-store-record.ts)', () => {
    it('normalizeTradeRecordInput lowercases theme and trims thesis', () => {
      const n = normalizeTradeRecordInput({
        id: 'r-1',
        marketId: 'm-1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: '  BTC  ',
        thesis: '  Bull run  ',
      });
      expect(n.normTheme).toBe('btc');
      expect(n.normThesis).toBe('Bull run');
    });

    it('normalizeTradeRecordInput collapses blank theme/thesis to null', () => {
      const n = normalizeTradeRecordInput({
        id: 'r-2',
        marketId: 'm-2',
        side: 'NO',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: '   ',
        thesis: '',
      });
      expect(n.normTheme).toBeNull();
      expect(n.normThesis).toBeNull();
    });

    it('normalizeTradeRecordInput defaults venue to polymarket and mode to active', () => {
      const n = normalizeTradeRecordInput({
        id: 'r-3',
        marketId: 'm-3',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
      });
      expect(n.venue).toBe('polymarket');
      expect(n.mode).toBe('active');
      expect(n.createdAt).toBeGreaterThan(0);
    });

    it('normalizeTradeRecordInput preserves shadow mode and explicit venue', () => {
      const n = normalizeTradeRecordInput({
        id: 'r-4',
        marketId: 'm-4',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        venue: '  CLOB  ',
        mode: 'shadow',
        createdAt: 1700000000000,
      });
      expect(n.venue).toBe('clob');
      expect(n.mode).toBe('shadow');
      expect(n.createdAt).toBe(1700000000000);
    });

    it('normalizeTradeRecordInput nulls non-finite optional economics', () => {
      const n = normalizeTradeRecordInput({
        id: 'r-5',
        marketId: 'm-5',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        takerFee: NaN,
        slippageBps: Infinity,
        estProb: null,
      });
      expect(n.takerFee).toBeNull();
      expect(n.slippageBps).toBeNull();
      expect(n.estProb).toBeNull();
    });

    it('insertTrade writes an open row with normalized fields', () => {
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);
      insertTrade(db, {
        id: 'ins-1',
        marketId: 'm-ins',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.55,
        strategy: 'momentum',
        source: 'qwen',
        confidence: 0.7,
        theme: 'BTC',
        mode: 'active',
        createdAt: 1700000000000,
      });
      const row = db
        .prepare('SELECT * FROM paper_trades_v3 WHERE id = ?')
        .get('ins-1') as { status: string; theme: string; venue: string; mode: string };
      expect(row.status).toBe('open');
      expect(row.theme).toBe('btc');
      expect(row.venue).toBe('polymarket');
      expect(row.mode).toBe('active');
      db.close();
    });

    it('insertTrade is idempotent on duplicate id (INSERT OR IGNORE)', () => {
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);
      const trade: PaperTradeRecordInput = {
        id: 'ins-2',
        marketId: 'm-ins2',
        side: 'NO',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
      };
      insertTrade(db, trade);
      insertTrade(db, { ...trade, sizeUsd: 999 });
      const rows = db.prepare('SELECT * FROM paper_trades_v3').all() as Array<{ size_usd: number }>;
      expect(rows.length).toBe(1);
      expect(rows[0].size_usd).toBe(50); // first write wins
      db.close();
    });

    it('insertTrade throws before writing on invalid economics', () => {
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);
      expect(() =>
        insertTrade(db, {
          id: 'ins-3',
          marketId: 'm-ins3',
          side: 'YES',
          sizeUsd: 100,
          entryPrice: 1.5,
          strategy: 'test',
          source: 'qwen',
          confidence: 0.5,
        }),
      ).toThrow(/Invalid entry_price/);
      const rows = db.prepare('SELECT * FROM paper_trades_v3').all();
      expect(rows.length).toBe(0);
      db.close();
    });
  });

  describe('Scorecard Module (sqlite-paper-store-scorecard.ts)', () => {
    it('selectScoredClosedRows excludes unresolved and shadow rows', () => {
      const db = new DatabaseSync(dbPath);
      db.exec(SCHEMA_SQL);
      migrateColumns(db);
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'sc-1',
        marketId: 'm-sc1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        estProb: 0.7,
      });
      store.markResolved('sc-1', {
        exitPrice: 1,
        pnl: 100,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1700000000000,
      });
      // Shadow-mode resolved row must NOT enter the Brier set.
      store.record({
        id: 'sc-2',
        marketId: 'm-sc2',
        side: 'NO',
        sizeUsd: 50,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        estProb: 0.3,
        mode: 'shadow',
      });
      store.markResolved('sc-2', {
        exitPrice: 1,
        pnl: 50,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1700000000000,
      });
      const rows = selectScoredClosedRows(db);
      expect(rows.length).toBe(1);
      expect(rows[0].resolved_outcome).toBe('YES');
      store.close();
      db.close();
    });

    it('buildScorecard flags saturated themes and never saturates untagged', () => {
      const store = new SqlitePaperStore(dbPath);
      // Two open positions in 'btc' -> saturated at themeCap=2.
      store.record({
        id: 'sat-1',
        marketId: 'm-sat1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: 'btc',
      });
      store.record({
        id: 'sat-2',
        marketId: 'm-sat2',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: 'btc',
      });
      const card = store.scorecard(1700000000000, 2);
      expect(card.saturatedThemes).toEqual(['btc']);
      expect(card.totalOpenExposureUsd).toBe(200);
      expect(card.openByTheme.btc.count).toBe(2);
      store.close();
    });

    it('buildScorecard respects a raised themeCap', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'cap-1',
        marketId: 'm-cap1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: 'eth',
      });
      store.record({
        id: 'cap-2',
        marketId: 'm-cap2',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
        theme: 'eth',
      });
      expect(store.scorecard(1700000000000, 2).saturatedThemes).toEqual(['eth']);
      // Same ledger, cap of 3 -> nothing saturated.
      expect(store.scorecard(1700000000000, 3).saturatedThemes).toEqual([]);
      store.close();
    });

    it('buildScorecard rounds daily and total realized P&L to 2 decimals', () => {
      const store = new SqlitePaperStore(dbPath);
      store.record({
        id: 'pnl-1',
        marketId: 'm-pnl1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'qwen',
        confidence: 0.5,
      });
      store.markResolved('pnl-1', {
        exitPrice: 1,
        pnl: 12.3456,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1700000000000,
      });
      const card = store.scorecard(1700000000000, 2);
      expect(card.totalRealizedPnl).toBe(12.35);
      expect(card.dailyRealizedPnl).toBe(12.35);
      store.close();
    });

    it('buildScorecard returns null brierScore on an empty ledger', () => {
      const store = new SqlitePaperStore(dbPath);
      const card = store.scorecard(1700000000000, 2);
      expect(card.scoredCount).toBe(0);
      expect(card.brierScore).toBeNull();
      expect(card.buckets).toEqual([]);
      expect(card.totalOpenExposureUsd).toBe(0);
      store.close();
    });
  });

  describe('Default Store Singleton', () => {
    it('getPaperDbPath() returns env override or default', () => {
      const original = process.env.PAPER_TRADES_DB;
      try {
        process.env.PAPER_TRADES_DB = '/tmp/custom-trades.db';
        expect(getPaperDbPath()).toBe('/tmp/custom-trades.db');
        delete process.env.PAPER_TRADES_DB;
        expect(getPaperDbPath()).toContain('paper-trades.db');
      } finally {
        if (original) {
          process.env.PAPER_TRADES_DB = original;
        } else {
          delete process.env.PAPER_TRADES_DB;
        }
      }
    });

    it('__setPaperStoreForTests() replaces singleton', () => {
      const store = new SqlitePaperStore(dbPath);
      __setPaperStoreForTests(store);
      const retrieved = getPaperStore();
      expect(retrieved).toBe(store);
      __setPaperStoreForTests(null);
      store.close();
    });
  });
});