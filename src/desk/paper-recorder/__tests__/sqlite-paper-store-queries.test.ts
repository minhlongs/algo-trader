/**
 * Unit tests for sqlite-paper-store-queries.ts
 *
 * Deterministic coverage for trade listing, filtering, counting, and aggregation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  listTrades,
  getTrade,
  hasOpenTradeForMarket,
  hasOpenTradeForStrategy,
  countOpen,
  countOpenForTheme,
  getOpenByTheme,
  getDailyRealizedPnl,
} from '../sqlite-paper-store-queries';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { PaperTradeResolution } from '../sqlite-paper-store-types';

describe('sqlite-paper-store-queries', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DatabaseSync;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-store-queries-'));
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

  describe('listTrades', () => {
    it('returns empty array when no trades exist', () => {
      const result = listTrades(db);
      expect(result).toEqual([]);
    });

    it('returns trades newest first by default (mode=active)', () => {
      store.record({
        id: 'trade-old',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: 1702387200000,
      });

      store.record({
        id: 'trade-new',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: 1702387300000,
      });

      const result = listTrades(db);
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('trade-new'); // Newest first
      expect(result[1].id).toBe('trade-old');
    });

    it('filters by status (open/closed)', () => {
      store.record({
        id: 'trade-open',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-closed',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 40,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387400000,
      };

      store.markResolved('trade-closed', resolution);

      const openTrades = listTrades(db, { status: 'open' });
      expect(openTrades).toHaveLength(1);
      expect(openTrades[0].id).toBe('trade-open');

      const closedTrades = listTrades(db, { status: 'closed' });
      expect(closedTrades).toHaveLength(1);
      expect(closedTrades[0].id).toBe('trade-closed');
    });

    it('filters by source', () => {
      store.record({
        id: 'trade-source-a',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'source-a',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-source-b',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'source-b',
        confidence: 0.8,
      });

      const result = listTrades(db, { source: 'source-a' });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('trade-source-a');
    });

    it('filters by strategy', () => {
      store.record({
        id: 'trade-strategy-x',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'strategy-x',
        source: 'unit-test',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-strategy-y',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'strategy-y',
        source: 'unit-test',
        confidence: 0.8,
      });

      const result = listTrades(db, { strategy: 'strategy-x' });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('trade-strategy-x');
    });

    it('filters by mode (active/shadow/all)', () => {
      store.record({
        id: 'trade-active',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'active',
      });

      store.record({
        id: 'trade-shadow',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        mode: 'shadow',
      });

      const activeOnly = listTrades(db, { mode: 'active' });
      expect(activeOnly).toHaveLength(1);
      expect(activeOnly[0].id).toBe('trade-active');

      const shadowOnly = listTrades(db, { mode: 'shadow' });
      expect(shadowOnly).toHaveLength(1);
      expect(shadowOnly[0].id).toBe('trade-shadow');

      const allModes = listTrades(db, { mode: 'all' });
      expect(allModes).toHaveLength(2);
    });

    it('respects limit and offset for pagination', () => {
      // Insert 5 trades
      for (let i = 0; i < 5; i++) {
        store.record({
          id: `trade-${i}`,
          marketId: `market-${i}`,
          side: 'YES',
          sizeUsd: 50,
          entryPrice: 0.5,
          strategy: 'test',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
      }

      const page1 = listTrades(db, { limit: 2, offset: 0 });
      expect(page1).toHaveLength(2);
      expect(page1[0].id).toBe('trade-4'); // Newest first

      const page2 = listTrades(db, { limit: 2, offset: 2 });
      expect(page2).toHaveLength(2);
      expect(page2[0].id).toBe('trade-2');
    });

    it('combines multiple filters (status + source + strategy)', () => {
      store.record({
        id: 'trade-match',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'strategy-a',
        source: 'source-a',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-no-match',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'strategy-b',
        source: 'source-b',
        confidence: 0.8,
      });

      const result = listTrades(db, {
        status: 'open',
        source: 'source-a',
        strategy: 'strategy-a',
      });

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('trade-match');
    });

    it('falls back to limit=100 when limit is 0 or negative', () => {
      // Insert 101 trades
      for (let i = 0; i < 101; i++) {
        store.record({
          id: `trade-bulk-${i}`,
          marketId: `market-bulk-${i}`,
          side: 'YES',
          sizeUsd: 50,
          entryPrice: 0.5,
          strategy: 'test',
          source: 'unit-test',
          confidence: 0.7,
          createdAt: 1702387200000 + i * 1000,
        });
      }

      // limit=0 should fall back to 100
      const resultZero = listTrades(db, { limit: 0 });
      expect(resultZero).toHaveLength(100);

      // limit=-1 should also fall back to 100
      const resultNegative = listTrades(db, { limit: -1 });
      expect(resultNegative).toHaveLength(100);
    });

    it('returns empty array when offset is beyond row count', () => {
      store.record({
        id: 'trade-offset-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      const result = listTrades(db, { limit: 10, offset: 100 });
      expect(result).toEqual([]);
    });
  });

  describe('getTrade', () => {
    it('returns trade by id', () => {
      store.record({
        id: 'trade-get-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      const result = getTrade(db, 'trade-get-1');
      expect(result).not.toBeNull();
      expect(result!.id).toBe('trade-get-1');
      expect(result!.market_id).toBe('market-1');
    });

    it('returns null for unknown trade id', () => {
      const result = getTrade(db, 'nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('hasOpenTradeForMarket', () => {
    it('returns true when open active trade exists for market', () => {
      store.record({
        id: 'trade-market-1',
        marketId: 'market-dup',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'active',
      });

      expect(hasOpenTradeForMarket(db, 'market-dup')).toBe(true);
    });

    it('returns false when no open trade for market', () => {
      expect(hasOpenTradeForMarket(db, 'market-nonexistent')).toBe(false);
    });

    it('returns false when trade is closed', () => {
      store.record({
        id: 'trade-market-closed',
        marketId: 'market-closed',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 50,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      store.markResolved('trade-market-closed', resolution);

      expect(hasOpenTradeForMarket(db, 'market-closed')).toBe(false);
    });

    it('returns false for shadow-mode trades (only checks active)', () => {
      store.record({
        id: 'trade-shadow-only',
        marketId: 'market-shadow',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'shadow',
      });

      expect(hasOpenTradeForMarket(db, 'market-shadow')).toBe(false);
    });
  });

  describe('hasOpenTradeForStrategy', () => {
    it('returns true when open active trade exists for (marketId, strategy, mode)', () => {
      store.record({
        id: 'trade-strategy-dup',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'strategy-a',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'active',
      });

      expect(hasOpenTradeForStrategy(db, 'market-1', 'strategy-a', 'active')).toBe(true);
    });

    it('returns false for different strategy', () => {
      store.record({
        id: 'trade-strategy-1',
        marketId: 'market-2',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'strategy-a',
        source: 'unit-test',
        confidence: 0.7,
      });

      expect(hasOpenTradeForStrategy(db, 'market-2', 'strategy-b', 'active')).toBe(false);
    });

    it('returns false for different mode', () => {
      store.record({
        id: 'trade-mode-1',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'strategy-a',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'active',
      });

      expect(hasOpenTradeForStrategy(db, 'market-3', 'strategy-a', 'shadow')).toBe(false);
    });

    it('returns false when trade is closed', () => {
      store.record({
        id: 'trade-closed-strategy',
        marketId: 'market-4',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'strategy-a',
        source: 'unit-test',
        confidence: 0.7,
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 50,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      store.markResolved('trade-closed-strategy', resolution);

      expect(hasOpenTradeForStrategy(db, 'market-4', 'strategy-a', 'active')).toBe(false);
    });
  });

  describe('countOpen', () => {
    it('returns 0 when no open trades', () => {
      expect(countOpen(db)).toBe(0);
    });

    it('counts only active-mode open trades', () => {
      store.record({
        id: 'trade-count-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        mode: 'active',
      });

      store.record({
        id: 'trade-count-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        mode: 'active',
      });

      store.record({
        id: 'trade-count-shadow',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 70,
        entryPrice: 0.7,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.9,
        mode: 'shadow',
      });

      expect(countOpen(db)).toBe(2); // Only active-mode trades counted
    });

    it('excludes closed trades', () => {
      store.record({
        id: 'trade-count-open',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-count-closed',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 40,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      store.markResolved('trade-count-closed', resolution);

      expect(countOpen(db)).toBe(1);
    });
  });

  describe('countOpenForTheme', () => {
    it('returns 0 for empty theme string', () => {
      expect(countOpenForTheme(db, '')).toBe(0);
      expect(countOpenForTheme(db, '   ')).toBe(0);
    });

    it('counts open active trades with matching theme (case-insensitive)', () => {
      store.record({
        id: 'trade-theme-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        theme: 'BTC',
      });

      store.record({
        id: 'trade-theme-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        theme: 'btc', // Same theme, different case
      });

      expect(countOpenForTheme(db, 'btc')).toBe(2);
      expect(countOpenForTheme(db, 'BTC')).toBe(2);
    });

    it('excludes shadow-mode and closed trades', () => {
      store.record({
        id: 'trade-theme-active',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        theme: 'eth',
      });

      store.record({
        id: 'trade-theme-shadow',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        theme: 'eth',
        mode: 'shadow',
      });

      store.record({
        id: 'trade-theme-closed',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 70,
        entryPrice: 0.7,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.9,
        theme: 'eth',
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 30,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      store.markResolved('trade-theme-closed', resolution);

      expect(countOpenForTheme(db, 'eth')).toBe(1); // Only active + open
    });
  });

  describe('getOpenByTheme', () => {
    it('returns empty object when no open trades', () => {
      const result = getOpenByTheme(db);
      expect(result).toEqual({});
    });

    it('groups open active trades by theme (case-insensitive)', () => {
      store.record({
        id: 'trade-group-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        theme: 'BTC',
      });

      store.record({
        id: 'trade-group-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 150,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        theme: 'btc', // Same theme, different case
      });

      store.record({
        id: 'trade-group-3',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 200,
        entryPrice: 0.7,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.9,
        theme: 'ETH',
      });

      const result = getOpenByTheme(db);
      expect(result).toEqual({
        btc: { count: 2, exposureUsd: 250 },
        eth: { count: 1, exposureUsd: 200 },
      });
    });

    it('groups untagged trades under "untagged"', () => {
      store.record({
        id: 'trade-untagged-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        theme: null,
      });

      store.record({
        id: 'trade-untagged-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 150,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        theme: '   ', // Whitespace-only theme
      });

      const result = getOpenByTheme(db);
      expect(result).toEqual({
        untagged: { count: 2, exposureUsd: 250 },
      });
    });

    it('excludes shadow-mode and closed trades', () => {
      store.record({
        id: 'trade-exclude-active',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 100,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        theme: 'btc',
      });

      store.record({
        id: 'trade-exclude-shadow',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 150,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        theme: 'btc',
        mode: 'shadow',
      });

      store.record({
        id: 'trade-exclude-closed',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 200,
        entryPrice: 0.7,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.9,
        theme: 'btc',
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 50,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: 1702387200000,
      };

      store.markResolved('trade-exclude-closed', resolution);

      const result = getOpenByTheme(db);
      expect(result).toEqual({
        btc: { count: 1, exposureUsd: 100 },
      });
    });
  });

  describe('getDailyRealizedPnl', () => {
    it('returns 0 when no closed trades', () => {
      expect(getDailyRealizedPnl(db)).toBe(0);
    });

    it('sums realized P&L for trades closed since UTC day start', () => {
      const nowMs = Date.UTC(2025, 11, 12, 12, 0, 0); // 2025-12-12 12:00 UTC
      const utcDayStart = Date.UTC(2025, 11, 12, 0, 0, 0); // 2025-12-12 00:00 UTC

      store.record({
        id: 'trade-pnl-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
        createdAt: utcDayStart - 1000, // Created before day start
      });

      store.record({
        id: 'trade-pnl-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
        createdAt: utcDayStart - 1000,
      });

      // Close trade-pnl-1 today
      const resolution1: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 50,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: utcDayStart + 1000, // Closed after day start
      };

      // Close trade-pnl-2 yesterday (before day start)
      const resolution2: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: -30,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: utcDayStart - 1000, // Closed before day start
      };

      store.markResolved('trade-pnl-1', resolution1);
      store.markResolved('trade-pnl-2', resolution2);

      const result = getDailyRealizedPnl(db, nowMs);
      expect(result).toBe(50); // Only trade-pnl-1 counted (closed today)
    });

    it('excludes open trades and shadow-mode trades', () => {
      const nowMs = Date.UTC(2025, 11, 12, 12, 0, 0);
      const utcDayStart = Date.UTC(2025, 11, 12, 0, 0, 0);

      store.record({
        id: 'trade-pnl-closed-active',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-pnl-open',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
      });

      store.record({
        id: 'trade-pnl-shadow',
        marketId: 'market-3',
        side: 'YES',
        sizeUsd: 70,
        entryPrice: 0.7,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.9,
        mode: 'shadow',
      });

      const resolution: PaperTradeResolution = {
        exitPrice: 1.0,
        pnl: 40,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: utcDayStart + 1000,
      };

      store.markResolved('trade-pnl-closed-active', resolution);

      const result = getDailyRealizedPnl(db, nowMs);
      expect(result).toBe(40); // Only closed active trade counted
    });

    it('handles negative P&L correctly', () => {
      const nowMs = Date.UTC(2025, 11, 12, 12, 0, 0);
      const utcDayStart = Date.UTC(2025, 11, 12, 0, 0, 0);

      store.record({
        id: 'trade-pnl-loss-1',
        marketId: 'market-1',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.5,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.7,
      });

      store.record({
        id: 'trade-pnl-loss-2',
        marketId: 'market-2',
        side: 'NO',
        sizeUsd: 60,
        entryPrice: 0.6,
        strategy: 'test',
        source: 'unit-test',
        confidence: 0.8,
      });

      const resolution1: PaperTradeResolution = {
        exitPrice: 0.0,
        pnl: -50,
        outcome: 'NO',
        resolutionSource: 'clob-api',
        resolvedAt: utcDayStart + 1000,
      };

      const resolution2: PaperTradeResolution = {
        exitPrice: 0.0,
        pnl: -60,
        outcome: 'YES',
        resolutionSource: 'clob-api',
        resolvedAt: utcDayStart + 2000,
      };

      store.markResolved('trade-pnl-loss-1', resolution1);
      store.markResolved('trade-pnl-loss-2', resolution2);

      const result = getDailyRealizedPnl(db, nowMs);
      expect(result).toBe(-110); // Sum of both losses
    });
  });
});