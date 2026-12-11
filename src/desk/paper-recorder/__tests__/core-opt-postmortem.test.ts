import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

describe('analyzeTradeLedgerPostMortem (Read-Only SQLite Tier-0 Engine)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-opt-pm-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects PM-01..PM-04 read-only, ignores shadow trades, and clears score once code + replay tests exist', async () => {
    const { analyzeTradeLedgerPostMortem } = await import('../../../../scripts/core-opt-metrics.mjs');

    const dbPath = path.join(tmpDir, 'paper-trades.db');
    const handoffPath = path.join(tmpDir, 'poly-next-input.json');
    fs.writeFileSync(handoffPath, JSON.stringify({ consecutiveZeroTradeTurns: 104 }));

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE paper_trades_v3 (
        id TEXT PRIMARY KEY, market_id TEXT, side TEXT, size_usd REAL, entry_price REAL,
        exit_price REAL, pnl REAL, strategy TEXT, source TEXT, confidence REAL,
        status TEXT, created_at INTEGER, closed_at INTEGER, est_prob REAL, thesis TEXT,
        theme TEXT, mode TEXT, mtm_pnl REAL, clv_bps REAL, exit_reason TEXT
      );
      CREATE TABLE poly_strategies (
        name TEXT PRIMARY KEY, status TEXT, kelly_multiplier REAL, alpha REAL, beta REAL
      );
    `);

    const ins = db.prepare(`
      INSERT INTO paper_trades_v3 (id, market_id, side, size_usd, entry_price, exit_price, pnl, strategy, source, confidence, status, created_at, closed_at, est_prob, thesis, theme, mode, mtm_pnl, clv_bps, exit_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'qwen', 0.7, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const now = Date.now() - 3600_000;
    ins.run(
      'paper-44hzt', '0xboe', 'YES', 50, 0.1916, 0.124, -17.64, 'macro-consensus-arb',
      'closed', now, now + 1000, 0.82, 'BoE likely hold. Modest edge on NO side (edge=62.8%)',
      'central-banks', 'active', -17.64, -596, 'thesis-broken',
    );
    ins.run(
      'paper-9nih5', '0xzombie', 'NO', 50, 0.11, null, null, 'qwen4-cli-desk',
      'open', now, null, null, null, null, 'active', -13.95, -310, null,
    );
    ins.run(
      'paper-2l96a', '0xeth1500', 'YES', 41.41, 0.2426, 0.0985, -24.6, 'barrier-vol-quant',
      'closed', now, now + 2000, 0.4193,
      '[ws-barrier-quant] ETH spot=$1462.46 sigma1m=0.102% barrier=1500 ABOVE (15.7h left)',
      'eth-crypto', 'active', -24.6, -1441, 'stop-loss',
    );
    ins.run(
      'paper-kex20', '0xbtc40k-a', 'YES', 20, 0.3448, null, null, 'barrier-vol-quant',
      'open', now, null, 0.47, 'Binance BTCUSDT spot 47402, barrier 40K = -15.6% away',
      'btc', 'active', 2.41, 120, null,
    );
    ins.run(
      'paper-yplrn', '0xbtc40k-b', 'YES', 20, 0.3464, null, null, 'barrier-vol-quant',
      'open', now, null, 0.45, 'Binance BTCUSDT spot 47358, barrier 40K = -15.5% away',
      'btc', 'active', 2.25, 115, null,
    );
    // Shadow trade with huge loss must be ignored
    ins.run(
      'paper-shadow-1', '0xshd', 'YES', 50, 0.1, 0.01, -45, 'macro-consensus-arb',
      'closed', now + 900_000, now + 950_000, 0.9, 'Modest edge on NO side',
      'other', 'shadow', -45, -900, 'stop-loss',
    );
    db.close();

    const fakeRepo = path.join(tmpDir, 'fake-repo');
    fs.mkdirSync(path.join(fakeRepo, 'src/desk/paper-recorder/__tests__'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'src/desk/cli'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'src/desk/paper-recorder/poly-realtime-streamer.ts'), '// base');
    fs.writeFileSync(path.join(fakeRepo, 'src/desk/paper-recorder/strategy-tournament.ts'), '// base');

    const r1 = analyzeTradeLedgerPostMortem(fakeRepo, { dbPath, polyHandoffPath: handoffPath });
    expect(r1.findings.map((f: { id: string }) => f.id)).toEqual(['PM-01', 'PM-02', 'PM-03', 'PM-04']);
    expect(r1.postmortemScore).toBe(120);

    fs.writeFileSync(
      path.join(fakeRepo, 'src/desk/paper-recorder/poly-realtime-streamer.ts'),
      'const MAX_PLAUSIBLE_RAW_EDGE = 0.35; const SHORT_HORIZON_BARRIER_MAX_USD = 20; function extractBarrierSignature() {} if (hoursLeft < 24) {}',
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'src/desk/paper-recorder/__tests__/poly-realtime-streamer.test.ts'),
      'it("rejects edge on NO side, caps 15.7h short-horizon barrier, and blocks duplicate barrier strike", () => { extractBarrierSignature(); });',
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'src/desk/paper-recorder/strategy-tournament.ts'),
      'const STOP_LOSS_DRAWDOWN_PCT = -0.25; if (mtmPnl / t.size_usd <= STOP_LOSS_DRAWDOWN_PCT || !t.theme || t.est_prob === null) {}',
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'src/desk/paper-recorder/__tests__/strategy-tournament.test.ts'),
      'it("triggers relative drawdown stop-loss on 0.11 low-price and rotates untagged positions", () => {});',
    );

    const r2 = analyzeTradeLedgerPostMortem(fakeRepo, { dbPath, polyHandoffPath: handoffPath });
    expect(r2.postmortemScore).toBe(0);
    expect(r2.mitigatedIds).toEqual(['PM-01', 'PM-02', 'PM-03', 'PM-04']);

    // Corrupt DB file fails closed with high penalty (never postmortemScore: 0)
    const badDb = path.join(tmpDir, 'corrupt.db');
    fs.writeFileSync(badDb, 'not-a-sqlite-file');
    const rErr = analyzeTradeLedgerPostMortem(fakeRepo, { dbPath: badDb });
    expect(rErr.dbReadError).toBe(true);
    expect(rErr.postmortemScore).toBeGreaterThanOrEqual(999);
  });
});
