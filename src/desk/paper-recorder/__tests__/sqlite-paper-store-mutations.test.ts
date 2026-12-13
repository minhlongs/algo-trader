/**
 * Unit tests for sqlite-paper-store-mutations.ts
 *
 * Deterministic coverage for trade resolution, MTM updates, and early exits.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { markResolved, updateTradeMtm, closeEarly } from '../sqlite-paper-store-mutations';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { PaperTradeResolution, PaperTradeRow } from '../sqlite-paper-store-types';

describe('sqlite-paper-store-mutations', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseSync;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-store-mutations-'));
    dbPath = path.join(tmpDir, 'test.db');

    // Use SqlitePaperStore constructor to apply production schema (SCHEMA_SQL + migrateColumns)
    store = new SqlitePaperStore(dbPath);
    db = new DatabaseSync(dbPath);
  });

  afterEach(() => {
    db.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('markResolved', () => {
    it('closes an open trade with valid resolution', () => {
      // Insert open trade
      store.record({
        id: 'trade-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.45,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 61.11,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      const result = markResolved(db, 'trade-1', resolution);
      expect(result).toBe(true);

      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-1') as PaperTradeRow;
      expect(row.status).toBe('closed');
      expect(row.exit_price).toBe(1.0);
      expect(row.pnl).toBe(61.11);
      expect(row.resolved_outcome).toBe('YES');
      expect(row.exit_reason).toBe('clob-resolved');
      expect(row.closed_at).toBe(1702387200000);
      expect(row.resolution_source).toBe('clob-api');
    });

    it('returns false for unknown trade id', () => {
      const resolution: PaperTradeResolution = {
        exitPrice: 0.0,
        pnl: -50,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      const result = markResolved(db, 'nonexistent', resolution);
      expect(result).toBe(false);
    });

    it('returns false for already-closed trade (idempotent)', () => {
      store.record({
        id: 'trade-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 100,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
      });

      const resolution1: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 66.67,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      const resolution2: PaperTradeResolution = {
        exitPrice: 0.0,
        pnl: -100,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387300000,
      };

      const first = markResolved(db, 'trade-2', resolution1);
      expect(first).toBe(true);

      const second = markResolved(db, 'trade-2', resolution2);
      expect(second).toBe(false);

      // Verify first resolution persisted
      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-2') as PaperTradeRow;
      expect(row.pnl).toBe(66.67);
      expect(row.resolved_outcome).toBe('NO');
    });

    it('accepts boundary exit prices 0 and 1 (inclusive)', () => {
      store.record({
        id: 'trade-boundary-1',
        marketId: 'market-boundary-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.5,
      });

      store.record({
        id: 'trade-boundary-2',
        marketId: 'market-boundary-2',
        side: 'NO',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.5,
      });

      const res0: PaperTradeResolution = {
        exitPrice: 0.0,
        pnl: -10,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      const res1: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 10,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      expect(markResolved(db, 'trade-boundary-1', res0)).toBe(true);
      expect(markResolved(db, 'trade-boundary-2', res1)).toBe(true);
    });

    it('throws on invalid resolution payload (fail-fast)', () => {
      store.record({
        id: 'trade-3',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.6,
      });

      const invalidResolution: any = {
        exitPrice: NaN,
        pnl: 10,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      expect(() => markResolved(db, 'trade-3', invalidResolution)).toThrow(/Invalid resolution exit_price/);

      // Verify row is untouched after throw (fail-fast invariant)
      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-3') as PaperTradeRow;
      expect(row.status).toBe('open');
      expect(row.exit_price).toBeNull();
    });
  });

  describe('updateTradeMtm', () => {
    it('updates MTM price, P&L, and CLV on open trade', () => {
      store.record({
        id: 'trade-mtm-1',
        marketId: 'market-mtm-1',
        side: 'YES',
        sizeUsd: 75,
        entryPrice: 0.55,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.75,
      });

      const mtm = {
        mtmPrice: 0.62,
        mtmPnl: 9.55,
        clvBps: 120,
        updatedAt: 1702387500000,
      };

      const result = updateTradeMtm(db, 'trade-mtm-1', mtm);
      expect(result).toBe(true);

      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-mtm-1') as PaperTradeRow;
      expect(row.mtm_price).toBe(0.62);
      expect(row.mtm_pnl).toBe(9.55);
      expect(row.clv_bps).toBe(120);
      expect(row.mtm_updated_at).toBe(1702387500000);
      expect(row.status).toBe('open'); // Still open
    });

    it('returns false for unknown trade id', () => {
      const mtm = {
        mtmPrice: 0.5,
        mtmPnl: 0,
        clvBps: 0,
        updatedAt: 1702387500000,
      };

      const result = updateTradeMtm(db, 'nonexistent', mtm);
      expect(result).toBe(false);
    });

    it('returns false for closed trade', () => {
      store.record({
        id: 'trade-mtm-2',
        marketId: 'market-mtm-2',
        side: 'NO',
        sizeUsd: 30,
        entryPrice: 0.4,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.65,
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 45,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      markResolved(db, 'trade-mtm-2', resolution);

      const mtm = {
        mtmPrice: 0.45,
        mtmPnl: 3.75,
        clvBps: 50,
        updatedAt: 1702387600000,
      };

      const result = updateTradeMtm(db, 'trade-mtm-2', mtm);
      expect(result).toBe(false);
    });

    it('documents no validation guard (NaN binds as NULL)', () => {
      store.record({
        id: 'trade-mtm-3',
        marketId: 'market-mtm-3',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.6,
      });

      const mtm = {
        mtmPrice: NaN,
        mtmPnl: 5,
        clvBps: 100,
        updatedAt: 1702387500000,
      };

      const result = updateTradeMtm(db, 'trade-mtm-3', mtm);
      expect(result).toBe(true);

      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-mtm-3') as PaperTradeRow;
      expect(row.mtm_price).toBeNull(); // NaN binds as NULL in SQLite
      expect(row.mtm_pnl).toBe(5);
    });
  });

  describe('closeEarly', () => {
    it('closes trade early with valid payload', () => {
      store.record({
        id: 'trade-early-1',
        marketId: 'market-early-1',
        side: 'YES',
        sizeUsd: 40,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      const payload = {
        exitPrice: 0.58,
        pnl: 6.4,
        reason: 'take-profit',
        closedAt: 1702387800000,
      };

      const result = closeEarly(db, 'trade-early-1', payload);
      expect(result).toBe(true);

      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-early-1') as PaperTradeRow;
      expect(row.status).toBe('closed');
      expect(row.exit_price).toBe(0.58);
      expect(row.pnl).toBe(6.4);
      expect(row.exit_reason).toBe('take-profit');
      expect(row.resolution_source).toBe('clob-early-exit');
      expect(row.mtm_price).toBe(0.58);
      expect(row.mtm_pnl).toBe(6.4);
    });

    it('returns false for unknown trade id', () => {
      const payload = {
        exitPrice: 0.5,
        pnl: 0,
        reason: 'stop-loss',
        closedAt: 1702387800000,
      };

      const result = closeEarly(db, 'nonexistent', payload);
      expect(result).toBe(false);
    });

    it('returns false for already-closed trade', () => {
      store.record({
        id: 'trade-early-2',
        marketId: 'market-early-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.55,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
      });

      const payload1 = {
        exitPrice: 0.48,
        pnl: -7.64,
        reason: 'stop-loss',
        closedAt: 1702387800000,
      };

      const payload2 = {
        exitPrice: 0.52,
        pnl: -3.27,
        reason: 'take-profit',
        closedAt: 1702387900000,
      };

      const first = closeEarly(db, 'trade-early-2', payload1);
      expect(first).toBe(true);

      const second = closeEarly(db, 'trade-early-2', payload2);
      expect(second).toBe(false);

      // Verify first payload persisted
      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-early-2') as PaperTradeRow;
      expect(row.pnl).toBe(-7.64);
      expect(row.exit_reason).toBe('stop-loss');
    });

    it('throws on invalid early-exit payload (fail-fast)', () => {
      store.record({
        id: 'trade-early-3',
        marketId: 'market-early-3',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.45,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.6,
      });

      const invalidPayload: any = {
        exitPrice: 1.5, // Invalid: >= 1
        pnl: 10,
        reason: 'invalid',
        closedAt: 1702387800000,
      };

      expect(() => closeEarly(db, 'trade-early-3', invalidPayload)).toThrow(/Invalid early-exit price/);

      // Verify row is untouched after throw (fail-fast invariant)
      const row = db.prepare('SELECT * FROM paper_trades_v3 WHERE id = ?').get('trade-early-3') as PaperTradeRow;
      expect(row.status).toBe('open');
      expect(row.exit_price).toBeNull();
    });

    it('rejects boundary exit prices 0 and 1 (exclusive)', () => {
      store.record({
        id: 'trade-early-boundary-1',
        marketId: 'market-early-boundary-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.5,
      });

      store.record({
        id: 'trade-early-boundary-2',
        marketId: 'market-early-boundary-2',
        side: 'NO',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.5,
      });

      const payload0 = {
        exitPrice: 0.0,
        pnl: -10,
        reason: 'stop-loss',
        closedAt: 1702387800000,
      };

      const payload1 = {
        exitPrice: 1.0,
        pnl: 10,
        reason: 'take-profit',
        closedAt: 1702387800000,
      };

      expect(() => closeEarly(db, 'trade-early-boundary-1', payload0)).toThrow(/Invalid early-exit price/);
      expect(() => closeEarly(db, 'trade-early-boundary-2', payload1)).toThrow(/Invalid early-exit price/);
    });
  });
});