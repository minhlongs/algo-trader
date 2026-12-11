/**
 * SQLite Paper Store — unit tests.
 * Every test runs against a fresh temp DB file (never the real data/paper-trades.db).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SqlitePaperStore,
  getPaperDbPath,
  type PaperTradeRecordInput,
} from '../sqlite-paper-store';

let tmpDir: string;
let dbPath: string;
let store: SqlitePaperStore;

function makeTrade(overrides: Partial<PaperTradeRecordInput> = {}): PaperTradeRecordInput {
  return {
    id: `paper-test-${Math.random().toString(36).slice(2, 8)}`,
    marketId: '0xmarket-alpha',
    side: 'YES',
    sizeUsd: 100,
    entryPrice: 0.4,
    strategy: 'endgame-v2',
    source: 'qwen',
    confidence: 0.8,
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-store-test-'));
  dbPath = path.join(tmpDir, 'paper-trades.db');
  store = new SqlitePaperStore(dbPath);
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('SqlitePaperStore', () => {
  it('creates the DB file and schema on first open', () => {
    expect(fs.existsSync(dbPath)).toBe(true);
    const tables = store.list();
    expect(tables).toEqual([]);
  });

  it('records and reads back a trade', () => {
    const trade = makeTrade({ id: 'paper-1' });
    store.record(trade);
    const row = store.get('paper-1');
    expect(row).not.toBeNull();
    expect(row!.id).toBe('paper-1');
    expect(row!.market_id).toBe('0xmarket-alpha');
    expect(row!.side).toBe('YES');
    expect(row!.size_usd).toBe(100);
    expect(row!.entry_price).toBe(0.4);
    expect(row!.source).toBe('qwen');
    expect(row!.status).toBe('open');
    expect(row!.exit_price).toBeNull();
    expect(row!.pnl).toBeNull();
    expect(row!.closed_at).toBeNull();
    expect(row!.created_at).toBeGreaterThan(0);
  });

  it('rejects non-positive or non-finite entry_price at record() boundary', () => {
    expect(() => store.record(makeTrade({ id: 'bad-ep-0', entryPrice: 0 }))).toThrow(/entry_price/);
    expect(() => store.record(makeTrade({ id: 'bad-ep-neg', entryPrice: -0.4 }))).toThrow(/entry_price/);
    expect(() => store.record(makeTrade({ id: 'bad-ep-nan', entryPrice: NaN }))).toThrow(/entry_price/);
    expect(() => store.record(makeTrade({ id: 'bad-ep-inf', entryPrice: Infinity }))).toThrow(/entry_price/);
    expect(() => store.record(makeTrade({ id: 'bad-ep-gt1', entryPrice: 1.2 }))).toThrow(/entry_price/);
    expect(() => store.record(makeTrade({ id: 'bad-ep-1', entryPrice: 1 }))).toThrow(/entry_price/);
    expect(store.get('bad-ep-0')).toBeNull();
    expect(store.get('bad-ep-nan')).toBeNull();
    // boundary-valid prices still insert
    store.record(makeTrade({ id: 'ok-ep-hi', entryPrice: 0.99 }));
    store.record(makeTrade({ id: 'ok-ep-lo', entryPrice: 0.001 }));
    expect(store.get('ok-ep-hi')!.entry_price).toBe(0.99);
  });

  it('rejects non-positive or non-finite size_usd at record() boundary', () => {
    expect(() => store.record(makeTrade({ id: 'bad-sz-0', sizeUsd: 0 }))).toThrow(/size_usd/);
    expect(() => store.record(makeTrade({ id: 'bad-sz-neg', sizeUsd: -50 }))).toThrow(/size_usd/);
    expect(() => store.record(makeTrade({ id: 'bad-sz-nan', sizeUsd: NaN }))).toThrow(/size_usd/);
    expect(() => store.record(makeTrade({ id: 'bad-sz-inf', sizeUsd: Infinity }))).toThrow(/size_usd/);
    expect(store.get('bad-sz-0')).toBeNull();
    expect(store.get('bad-sz-neg')).toBeNull();
    store.record(makeTrade({ id: 'ok-sz', sizeUsd: 0.01 }));
    expect(store.get('ok-sz')!.size_usd).toBe(0.01);
  });

  it('rejects out-of-range or non-finite confidence at record() boundary', () => {
    // Percent-scale confidence (80 instead of 0.8) is the classic producer bug —
    // it would silently poison bandit posterior and scorecard quality math.
    expect(() => store.record(makeTrade({ id: 'bad-cf-neg', confidence: -0.1 }))).toThrow(/confidence/);
    expect(() => store.record(makeTrade({ id: 'bad-cf-gt1', confidence: 1.2 }))).toThrow(/confidence/);
    expect(() => store.record(makeTrade({ id: 'bad-cf-pct', confidence: 80 }))).toThrow(/confidence/);
    expect(() => store.record(makeTrade({ id: 'bad-cf-nan', confidence: NaN }))).toThrow(/confidence/);
    expect(() => store.record(makeTrade({ id: 'bad-cf-inf', confidence: Infinity }))).toThrow(/confidence/);
    expect(store.get('bad-cf-pct')).toBeNull();
    // boundary-valid confidences still insert
    store.record(makeTrade({ id: 'ok-cf-lo', confidence: 0 }));
    store.record(makeTrade({ id: 'ok-cf-hi', confidence: 1 }));
    expect(store.get('ok-cf-lo')!.confidence).toBe(0);
    expect(store.get('ok-cf-hi')!.confidence).toBe(1);
  });

  it('rejects out-of-range or non-finite est_prob at record() boundary', () => {
    // Brier scorecard assumes est_prob in strict (0, 1); the old silent
    // null-coercion hid caller bugs instead of surfacing them.
    expect(() => store.record(makeTrade({ id: 'bad-est-0', estProb: 0 }))).toThrow(/est_prob/);
    expect(() => store.record(makeTrade({ id: 'bad-est-1', estProb: 1 }))).toThrow(/est_prob/);
    expect(() => store.record(makeTrade({ id: 'bad-est-neg', estProb: -0.3 }))).toThrow(/est_prob/);
    expect(() => store.record(makeTrade({ id: 'bad-est-gt1', estProb: 1.5 }))).toThrow(/est_prob/);
    expect(() => store.record(makeTrade({ id: 'bad-est-nan', estProb: NaN }))).toThrow(/est_prob/);
    expect(store.get('bad-est-0')).toBeNull();
    // null / undefined stay SQL NULL; strict-range values insert
    store.record(makeTrade({ id: 'ok-est-null', estProb: null }));
    store.record(makeTrade({ id: 'ok-est-undef' }));
    store.record(makeTrade({ id: 'ok-est-lo', estProb: 0.001 }));
    store.record(makeTrade({ id: 'ok-est-hi', estProb: 0.999 }));
    expect(store.get('ok-est-null')!.est_prob).toBeNull();
    expect(store.get('ok-est-undef')!.est_prob).toBeNull();
    expect(store.get('ok-est-hi')!.est_prob).toBe(0.999);
  });

  it('rejects invalid side and blank market_id at record() boundary', () => {
    // side drives every payout branch (computeResolution throws on anything
    // but YES/NO), so a casing-drifted side would strand the row open forever
    // while still counting toward exposure.
    expect(() => store.record(makeTrade({ id: 'bad-side-cs', side: 'Yes' as 'YES' }))).toThrow(/side/);
    expect(() => store.record(makeTrade({ id: 'bad-side-empty', side: '' as 'YES' }))).toThrow(/side/);
    expect(store.get('bad-side-cs')).toBeNull();
    // market_id is the resolution join key — blank ids can never resolve and
    // would zombie-lock capital.
    expect(() => store.record(makeTrade({ id: 'bad-mid-empty', marketId: '' }))).toThrow(/market_id/);
    expect(() => store.record(makeTrade({ id: 'bad-mid-ws', marketId: '   ' }))).toThrow(/market_id/);
    expect(store.get('bad-mid-empty')).toBeNull();
    // valid side/market still insert
    store.record(makeTrade({ id: 'ok-side-no', side: 'NO' }));
    expect(store.get('ok-side-no')!.side).toBe('NO');
  });

  it('markResolved rejects corrupted settlement payloads instead of binding NULLs', () => {
    store.record(makeTrade({ id: 'res-guard' }));
    const base = {
      exitPrice: 1, pnl: 150, outcome: 'YES' as const,
      resolutionSource: 'clob-api', resolvedAt: 5000,
    };
    // SQLite binds NaN/Infinity as NULL — a corrupted payload would close the
    // row with no economics, poisoning stats and the Brier scorecard.
    expect(() => store.markResolved('res-guard', { ...base, exitPrice: NaN })).toThrow(/exit_price/);
    expect(() => store.markResolved('res-guard', { ...base, exitPrice: 1.5 })).toThrow(/exit_price/);
    expect(() => store.markResolved('res-guard', { ...base, pnl: Infinity })).toThrow(/pnl/);
    expect(() => store.markResolved('res-guard', { ...base, resolvedAt: 0 })).toThrow(/resolvedAt/);
    expect(() => store.markResolved('res-guard', { ...base, outcome: 'MAYBE' as 'YES' })).toThrow(/outcome/);
    // row untouched by every rejected attempt
    const row = store.get('res-guard')!;
    expect(row.status).toBe('open');
    expect(row.pnl).toBeNull();
    // valid settlement still applies
    expect(store.markResolved('res-guard', base)).toBe(true);
    expect(store.get('res-guard')!.pnl).toBe(150);
    // exitPrice 0 is a VALID losing settlement (computeResolution pays $0) —
    // the [0,1] inclusive lower bound must not be tightened by refactor.
    store.record(makeTrade({ id: 'res-guard-lose' }));
    expect(
      store.markResolved('res-guard-lose', { ...base, exitPrice: 0, pnl: -100, outcome: 'NO' }),
    ).toBe(true);
    expect(store.get('res-guard-lose')!.exit_price).toBe(0);
  });

  it('closeEarly rejects non-finite or out-of-range exit prices and pnl', () => {
    store.record(makeTrade({ id: 'early-guard' }));
    const base = { exitPrice: 0.95, pnl: 137.5, reason: 'manual-early-exit', closedAt: 7000 };
    expect(() => store.closeEarly('early-guard', { ...base, exitPrice: NaN })).toThrow(/exit price/);
    expect(() => store.closeEarly('early-guard', { ...base, exitPrice: 0 })).toThrow(/exit price/);
    expect(() => store.closeEarly('early-guard', { ...base, exitPrice: 1 })).toThrow(/exit price/);
    expect(() => store.closeEarly('early-guard', { ...base, pnl: NaN })).toThrow(/pnl/);
    expect(() => store.closeEarly('early-guard', { ...base, closedAt: -1 })).toThrow(/closedAt/);
    expect(() => store.closeEarly('early-guard', { ...base, closedAt: 0 })).toThrow(/closedAt/);
    const row = store.get('early-guard')!;
    expect(row.status).toBe('open');
    expect(store.closeEarly('early-guard', base)).toBe(true);
    const closed = store.get('early-guard')!;
    expect(closed.status).toBe('closed');
    expect(closed.exit_price).toBe(0.95);
    expect(closed.pnl).toBe(137.5);
  });

  it('insert is idempotent on id (INSERT OR IGNORE)', () => {
    store.record(makeTrade({ id: 'paper-dup' }));
    store.record(makeTrade({ id: 'paper-dup', sizeUsd: 999 }));
    const rows = store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0].size_usd).toBe(100); // first insert wins
  });

  it('lists trades newest first with status/source/limit filters', () => {
    store.record(makeTrade({ id: 'a', source: 'qwen', createdAt: 1000 }));
    store.record(makeTrade({ id: 'b', source: 'deepseek', createdAt: 2000 }));
    store.record(makeTrade({ id: 'c', source: 'qwen', createdAt: 3000 }));
    store.markResolved('c', {
      exitPrice: 1, pnl: 150, outcome: 'YES',
      resolutionSource: 'fixture', resolvedAt: 3500,
    });

    expect(store.list().map(r => r.id)).toEqual(['c', 'b', 'a']);
    expect(store.list({ status: 'open' }).map(r => r.id)).toEqual(['b', 'a']);
    expect(store.list({ status: 'closed' }).map(r => r.id)).toEqual(['c']);
    expect(store.list({ source: 'qwen' }).map(r => r.id)).toEqual(['c', 'a']);
    expect(store.list({ limit: 2 })).toHaveLength(2);
  });

  it('markResolved closes a trade once and is idempotent', () => {
    store.record(makeTrade({ id: 'paper-res' }));
    const first = store.markResolved('paper-res', {
      exitPrice: 0, pnl: -100, outcome: 'NO',
      resolutionSource: 'clob-api', resolvedAt: 5000,
    });
    const second = store.markResolved('paper-res', {
      exitPrice: 0, pnl: -100, outcome: 'NO',
      resolutionSource: 'clob-api', resolvedAt: 6000,
    });
    expect(first).toBe(true);
    expect(second).toBe(false);

    const row = store.get('paper-res')!;
    expect(row.status).toBe('closed');
    expect(row.exit_price).toBe(0);
    expect(row.pnl).toBe(-100);
    expect(row.closed_at).toBe(5000); // first resolution wins
    expect(row.resolved_outcome).toBe('NO');
    expect(row.resolution_source).toBe('clob-api');
  });

  it('markResolved on unknown id returns false', () => {
    const ok = store.markResolved('nope', {
      exitPrice: 1, pnl: 0, outcome: 'YES',
      resolutionSource: 'fixture', resolvedAt: 1,
    });
    expect(ok).toBe(false);
  });

  it('stats aggregate totals, win rate, and per-source breakdown', () => {
    store.record(makeTrade({ id: 'w1', source: 'qwen', createdAt: 1000 }));
    store.record(makeTrade({ id: 'w2', source: 'qwen', createdAt: 2000 }));
    store.record(makeTrade({ id: 'l1', source: 'manual', createdAt: 3000 }));
    store.record(makeTrade({ id: 'open1', source: 'manual', createdAt: 4000 }));
    store.markResolved('w1', { exitPrice: 1, pnl: 150, outcome: 'YES', resolutionSource: 'fixture', resolvedAt: 1500 });
    store.markResolved('w2', { exitPrice: 1, pnl: 40, outcome: 'YES', resolutionSource: 'fixture', resolvedAt: 2500 });
    store.markResolved('l1', { exitPrice: 0, pnl: -100, outcome: 'NO', resolutionSource: 'fixture', resolvedAt: 3500 });

    const s = store.stats();
    expect(s.total).toBe(4);
    expect(s.open).toBe(1);
    expect(s.closed).toBe(3);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.totalPnl).toBeCloseTo(90, 10);
    expect(s.winRate).toBeCloseTo(2 / 3, 10);
    expect(s.bySource['qwen']).toEqual({ trades: 2, closed: 2, pnl: 190 });
    expect(s.bySource['manual']).toEqual({ trades: 2, closed: 1, pnl: -100 });
  });

  it('stats on empty ledger are zeroed', () => {
    const s = store.stats();
    expect(s).toMatchObject({ total: 0, open: 0, closed: 0, wins: 0, losses: 0, totalPnl: 0, winRate: 0 });
  });

  it('data persists across close and reopen', () => {
    store.record(makeTrade({ id: 'persist-1' }));
    store.close();
    const reopened = new SqlitePaperStore(dbPath);
    expect(reopened.get('persist-1')).not.toBeNull();
    reopened.close();
    // reopen the beforeEach store handle for afterEach cleanup safety
    store = new SqlitePaperStore(dbPath);
  });

  it('getPaperDbPath honors PAPER_TRADES_DB env override', () => {
    const original = process.env['PAPER_TRADES_DB'];
    process.env['PAPER_TRADES_DB'] = path.join(tmpDir, 'custom.db');
    try {
      expect(getPaperDbPath()).toBe(path.join(tmpDir, 'custom.db'));
    } finally {
      if (original === undefined) delete process.env['PAPER_TRADES_DB'];
      else process.env['PAPER_TRADES_DB'] = original;
    }
  });

  it('migrates a legacy pre-PolyKit paper_trades_v3 table non-destructively preserving open rows', () => {
    const legacyDbPath = path.join(tmpDir, 'legacy-v3.db');
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE paper_trades_v3 (
        id TEXT PRIMARY KEY,
        market_id TEXT NOT NULL,
        side TEXT NOT NULL,
        size_usd REAL NOT NULL,
        entry_price REAL NOT NULL,
        exit_price REAL,
        pnl REAL,
        strategy TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'legacy',
        confidence REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        closed_at INTEGER,
        resolution_source TEXT,
        resolved_outcome TEXT
      );
      INSERT INTO paper_trades_v3 (id, market_id, side, size_usd, entry_price, strategy, source, confidence, status, created_at)
      VALUES ('paper-1796931635523-lfby3', '0xboe', 'NO', 50, 0.2, 'qwen4-cli-desk', 'qwen', 0.72, 'open', 1796931635523);
    `);
    rawDb.close();

    const migrated = new SqlitePaperStore(legacyDbPath);
    try {
      const preserved = migrated.get('paper-1796931635523-lfby3');
      expect(preserved).not.toBeNull();
      expect(preserved!.side).toBe('NO');
      expect(preserved!.size_usd).toBe(50);
      expect(preserved!.venue).toBe('polymarket');
      expect(preserved!.est_prob).toBeNull();
      expect(preserved!.theme).toBeNull();
    } finally {
      migrated.close();
    }
  });

  it('computes Brier scorecard, calibration buckets, theme saturation, and daily realized P&L', () => {
    const nowMs = Date.UTC(2026, 11, 11, 3, 0, 0);
    const todayClose = Date.UTC(2026, 11, 11, 1, 0, 0);
    const yesterdayClose = Date.UTC(2026, 11, 10, 20, 0, 0);

    // 2 closed trades with estProb
    store.record(makeTrade({ id: 'b1', estProb: 0.8, theme: 'BTC', sizeUsd: 40, createdAt: yesterdayClose - 1000 }));
    store.record(makeTrade({ id: 'b2', estProb: 0.3, theme: 'Central-Banks', sizeUsd: 30, createdAt: todayClose - 1000 }));
    store.markResolved('b1', { exitPrice: 1, pnl: 60, outcome: 'YES', resolutionSource: 'clob-api', resolvedAt: yesterdayClose });
    store.markResolved('b2', { exitPrice: 0, pnl: -30, outcome: 'NO', resolutionSource: 'clob-api', resolvedAt: todayClose });

    // 2 open BTC trades -> saturates 'btc' theme (2/2)
    store.record(makeTrade({ id: 'o1', marketId: '0xbtc1', theme: 'BTC', sizeUsd: 25, estProb: 0.65, thesis: 'Spot break' }));
    store.record(makeTrade({ id: 'o2', marketId: '0xbtc2', theme: 'btc', sizeUsd: 35, estProb: 0.70, thesis: 'ETF inflow' }));

    expect(store.countOpenForTheme('BTC')).toBe(2);
    const card = store.scorecard(nowMs, 2);
    // Brier = ((0.8 - 1)^2 + (0.3 - 0)^2) / 2 = (0.04 + 0.09) / 2 = 0.065
    expect(card.scoredCount).toBe(2);
    expect(card.brierScore).toBeCloseTo(0.065, 4);
    expect(card.saturatedThemes).toEqual(['btc']);
    expect(card.openByTheme['btc']).toEqual({ count: 2, exposureUsd: 60 });
    expect(card.dailyRealizedPnl).toBeCloseTo(-30, 2);
    expect(card.totalRealizedPnl).toBeCloseTo(30, 2);
    expect(card.buckets).toHaveLength(2);
  });
});