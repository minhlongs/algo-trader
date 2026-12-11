/**
 * poly-d1-mirror-exporter.test.ts — ALPHA-06 Read-Only D1 Mirror Snapshot Exporter tests.
 * Verifies: zero writes (readOnly store + query_only), zero fabricated numbers,
 * settled realized PnL vs open MTM aggregation, shadow-mode exclusion, fail-fast guards.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildD1MirrorPayload,
  exportD1MirrorSnapshot,
  type D1MirrorPayload,
} from '../poly-d1-mirror-exporter';
import { SqlitePaperStore } from '../sqlite-paper-store';

const NOW = 1_765_000_000_000;

describe('ALPHA-06 D1 mirror snapshot exporter', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd1-mirror-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store?.close();
    store = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedLedger(): void {
    // Closed winner: +$12 realized
    store.record({
      id: 't-win', marketId: 'm-1', side: 'YES', sizeUsd: 50, entryPrice: 0.4,
      strategy: 'cross-venue', source: 'scout', confidence: 0.7, mode: 'active',
      createdAt: NOW - 86_400_000,
    });
    store.markResolved('t-win', {
      exitPrice: 1, pnl: 12, outcome: 'YES', resolutionSource: 'clob-api', resolvedAt: NOW - 3_600_000,
    });
    // Closed loser: -$7 realized
    store.record({
      id: 't-loss', marketId: 'm-2', side: 'NO', sizeUsd: 30, entryPrice: 0.55,
      strategy: 'news-catalyst', source: 'scout', confidence: 0.6, mode: 'active',
      createdAt: NOW - 172_800_000,
    });
    store.markResolved('t-loss', {
      exitPrice: 0, pnl: -7, outcome: 'NO', resolutionSource: 'clob-api', resolvedAt: NOW - 7_200_000,
    });
    // Open with MTM: +$3.98 est
    store.record({
      id: 't-open', marketId: 'm-3', side: 'YES', sizeUsd: 25, entryPrice: 0.48,
      strategy: 'endgame-bond', source: 'ambush', confidence: 0.8, mode: 'active',
      createdAt: NOW - 43_200_000,
    });
    store.updateTradeMtm('t-open', { mtmPrice: 0.56, mtmPnl: 3.98, clvBps: 210, updatedAt: NOW });
    // Open WITHOUT MTM yet: contributes 0 to openMtmEst
    store.record({
      id: 't-open-nomtm', marketId: 'm-4', side: 'NO', sizeUsd: 20, entryPrice: 0.62,
      strategy: 'macro-consensus', source: 'scout', confidence: 0.5, mode: 'active',
      createdAt: NOW - 21_600_000,
    });
    // Shadow trade: excluded entirely
    store.record({
      id: 't-shadow', marketId: 'm-5', side: 'YES', sizeUsd: 10, entryPrice: 0.3,
      strategy: 'shadow-hypothesis', source: 'scout', confidence: 0.4, mode: 'shadow',
      createdAt: NOW - 10_800_000,
    });
  }

  it('aggregates settled realized PnL vs open MTM estimate from real rows only', () => {
    seedLedger();
    const payload = buildD1MirrorPayload(store as SqlitePaperStore, NOW);

    expect(payload.settledRealizedPnlUsd).toBe(5); // +12 - 7
    expect(payload.openMtmEstUsd).toBe(3.98);
    expect(payload.settledTrades).toBe(2);
    expect(payload.openTrades).toBe(2);
    expect(payload.wins).toBe(1);
    expect(payload.losses).toBe(1);
    expect(payload.winRate).toBe(0.5);
    expect(payload.snapshotAtMs).toBe(NOW);
    expect(payload.sourceDbPath).toBe(store.dbPath);
  });

  it('excludes shadow-mode trades and rows without MTM from aggregates', () => {
    seedLedger();
    const payload = buildD1MirrorPayload(store as SqlitePaperStore, NOW);

    expect(payload.settled.some((t) => t.id === 't-shadow')).toBe(false);
    expect(payload.open.some((t) => t.id === 't-shadow')).toBe(false);
    const noMtm = payload.open.find((t) => t.id === 't-open-nomtm');
    expect(noMtm?.mtmPnl).toBeNull();
    expect(noMtm?.mtmPrice).toBeNull();
    expect(noMtm?.clvBps).toBeNull();
  });

  it('mirrors full row detail for settled and open trades', () => {
    seedLedger();
    const payload = buildD1MirrorPayload(store as SqlitePaperStore, NOW);

    const win = payload.settled.find((t) => t.id === 't-win');
    expect(win).toMatchObject({
      marketId: 'm-1', side: 'YES', strategy: 'cross-venue', source: 'scout',
      sizeUsd: 50, entryPrice: 0.4, exitPrice: 1, pnl: 12, resolvedOutcome: 'YES',
    });
    const open = payload.open.find((t) => t.id === 't-open');
    expect(open).toMatchObject({
      marketId: 'm-3', side: 'YES', strategy: 'endgame-bond', source: 'ambush',
      sizeUsd: 25, entryPrice: 0.48, mtmPrice: 0.56, mtmPnl: 3.98, clvBps: 210,
    });
  });

  it('exportD1MirrorSnapshot opens READ-ONLY and never mutates the DB file', () => {
    seedLedger();
    store?.close();
    store = null;
    const before = fs.statSync(dbPath);

    const payload = exportD1MirrorSnapshot(dbPath, NOW);
    expect(payload.settledRealizedPnlUsd).toBe(5);
    expect(payload.openMtmEstUsd).toBe(3.98);

    // Zero writes: file mtime and size unchanged after export
    const after = fs.statSync(dbPath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('exportD1MirrorSnapshot fails fast on missing DB or invalid args', () => {
    expect(() => exportD1MirrorSnapshot(path.join(tmpDir, 'nope.db'), NOW)).toThrow();
    expect(() => exportD1MirrorSnapshot('', NOW)).toThrow(/non-empty/);
    expect(() => buildD1MirrorPayload(store as SqlitePaperStore, 0)).toThrow(/positive epoch ms/);
    expect(() => buildD1MirrorPayload(store as SqlitePaperStore, Number.NaN)).toThrow(/positive epoch ms/);
  });

  it('empty ledger yields zero payload, never fabricated numbers', () => {
    const payload = buildD1MirrorPayload(store as SqlitePaperStore, NOW);
    expect(payload).toEqual({
      snapshotAtMs: NOW,
      sourceDbPath: (store as SqlitePaperStore).dbPath,
      settledRealizedPnlUsd: 0,
      openMtmEstUsd: 0,
      settledTrades: 0,
      openTrades: 0,
      wins: 0,
      losses: 0,
      pnlUnknown: 0,
      winRate: 0,
      settled: [],
      open: [],
    } satisfies D1MirrorPayload);
  });

  it('closed row with missing pnl is surfaced as pnlUnknown, never counted as a win', () => {
    // Seed a legacy null-pnl closed row through the store's own writable API surface:
    // record() then markResolved() would force a pnl, so we close via raw SQL on the
    // fixture DB (test-owned tmp file — never the live data/paper-trades.db).
    store.record({
      id: 't-nullpnl', marketId: 'm-9', side: 'YES', sizeUsd: 15, entryPrice: 0.5,
      strategy: 'edge-case', source: 'scout', confidence: 0.5, mode: 'active',
      createdAt: NOW - 5_000,
    });
    store.close();
    store = null;
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE paper_trades_v3 SET status = 'closed', pnl = NULL, closed_at = ? WHERE id = 't-nullpnl'").run(NOW - 1_000);
    raw.close();
    store = new SqlitePaperStore(dbPath);

    const payload = buildD1MirrorPayload(store, NOW);
    expect(payload.pnlUnknown).toBe(1);
    expect(payload.wins).toBe(0);
    expect(payload.losses).toBe(0);
    expect(payload.settledRealizedPnlUsd).toBe(0);
    expect(payload.settled.find((t) => t.id === 't-nullpnl')?.pnl).toBe(0);
  });
});