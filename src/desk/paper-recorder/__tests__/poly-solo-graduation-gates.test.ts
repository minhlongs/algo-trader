import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateSoloGraduationGates,
  formatSoloPostMortemTable,
} from '../poly-solo-graduation-gates';

const tempDirs: string[] = [];

function createTempDb(): { dbPath: string; db: DatabaseSync } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-gates-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'paper-trades.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE paper_trades_v3 (
      id TEXT PRIMARY KEY,
      market_id TEXT NOT NULL,
      side TEXT NOT NULL,
      size_usd REAL NOT NULL,
      entry_price REAL NOT NULL,
      exit_price REAL,
      pnl REAL,
      strategy TEXT NOT NULL,
      source TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.7,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      closed_at INTEGER,
      resolution_source TEXT,
      resolved_outcome TEXT,
      est_prob REAL,
      thesis TEXT,
      theme TEXT,
      taker_fee REAL,
      slippage_bps REAL,
      venue TEXT NOT NULL DEFAULT 'polymarket',
      mode TEXT NOT NULL DEFAULT 'active',
      mtm_price REAL,
      mtm_pnl REAL,
      clv_bps REAL,
      mtm_updated_at INTEGER,
      exit_reason TEXT
    );
    CREATE TABLE poly_maker_ambushes (
      id TEXT PRIMARY KEY,
      condition_id TEXT NOT NULL,
      question TEXT NOT NULL,
      token_id TEXT NOT NULL,
      side TEXT NOT NULL,
      limit_price REAL NOT NULL,
      size_usd REAL NOT NULL,
      est_prob_yes REAL NOT NULL,
      confidence REAL NOT NULL,
      strategy_arm TEXT NOT NULL,
      theme TEXT NOT NULL,
      thesis TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'resting',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      filled_trade_id TEXT
    );
  `);
  return { dbPath, db };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('evaluateSoloGraduationGates', () => {
  it('FAILS all 7 gates on a bleeding ledger (0 settled, negative PnL, rapid SL, churn, >10% DD)', () => {
    const { dbPath, db } = createTempDb();
    const baseTs = 1_770_000_000_000;
    const insert = db.prepare(`
      INSERT INTO paper_trades_v3
        (id, market_id, side, size_usd, entry_price, pnl, strategy, source, status, created_at, closed_at, resolved_outcome, est_prob, clv_bps, exit_reason, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `);

    // Rapid stop-loss (<5 min) + large loss + negative CLV
    insert.run('t1', '0xmarket_churn_1', 'YES', 100, 0.55, -60, 'ws-sniper', 'qwen', 'closed', baseTs, baseTs + 120_000, null, 0.65, -45, 'stop-loss');
    // Duplicate market re-entry within 24h after stop-loss
    insert.run('t2', '0xmarket_churn_1', 'YES', 100, 0.52, -70, 'ws-sniper', 'qwen', 'closed', baseTs + 3_600_000, baseTs + 7_200_000, null, 0.62, -35, 'thesis-broken');

    db.close();
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const report = evaluateSoloGraduationGates(ro, { codeSha: 'deadbeef', assumedBankrollUsd: 1000 });
      expect(report.schemaVersion).toBe('solo-high-quant-v1');
      expect(report.readyForFleetDistribution).toBe(false);
      expect(report.passedCount).toBe(0);
      expect(report.totalGates).toBe(7);

      const byId = Object.fromEntries(report.gates.map((g) => [g.id, g]));
      expect(byId.settled_count.passed).toBe(false);
      expect(byId.settled_count.actual).toBe(0);
      expect(byId.brier_score.passed).toBe(false);
      expect(byId.brier_score.actual).toBeNull();
      expect(byId.realized_roi_pct.passed).toBe(false);
      expect(byId.realized_roi_pct.actual).toBe(-65);
      expect(byId.avg_clv_bps.passed).toBe(false);
      expect(byId.avg_clv_bps.actual).toBe(-40);
      expect(byId.maker_fill_share_pct.passed).toBe(false);
      expect(byId.maker_fill_share_pct.actual).toBe(0);
      expect(byId.exit_discipline.passed).toBe(false);
      expect(String(byId.exit_discipline.actual)).toContain('churn=1');
      expect(byId.max_drawdown_pct.passed).toBe(false);
      expect(byId.max_drawdown_pct.actual).toBe(13);

      const table = formatSoloPostMortemTable(report);
      expect(table).toContain('0/7 GATES');
      expect(table).toContain('BLOCKED (HOLD SOLO)');
    } finally {
      ro.close();
    }
  });

  it('PASSES all 7 gates on 35 well-calibrated settled Maker+Taker trades', () => {
    const { dbPath, db } = createTempDb();
    const baseTs = 1_770_000_000_000;
    const insert = db.prepare(`
      INSERT INTO paper_trades_v3
        (id, market_id, side, size_usd, entry_price, pnl, strategy, source, status, created_at, closed_at, resolved_outcome, est_prob, clv_bps, exit_reason, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'closed', ?, ?, ?, ?, ?, ?, 'active')
    `);
    const insertAmbush = db.prepare(`
      INSERT INTO poly_maker_ambushes
        (id, condition_id, question, token_id, side, limit_price, size_usd, est_prob_yes, confidence, strategy_arm, theme, thesis, status, created_at, expires_at, filled_trade_id)
      VALUES (?, ?, 'Will event happen?', 'tok', 'YES', 0.45, 25, 0.85, 0.8, 'maker-ambush', 'macro', 'clean edge thesis', 'filled', ?, ?, ?)
    `);

    for (let i = 0; i < 35; i++) {
      const id = `pass-${i}`;
      const marketId = `0xunique_market_${i}`;
      const created = baseTs + i * 3_600_000;
      const closed = created + 1_800_000; // 30m hold
      const isMaker = i < 18; // 18/35 = 51.43% maker
      const isLoss = i === 5; // 1 small -$20 loss -> 2.0% drawdown on $1000
      const pnl = isLoss ? -20 : 4; // net = 34*4 - 20 = +$116 on $875 stake = +13.26% ROI
      const outcome = isLoss ? 'NO' : 'YES';
      const estProb = isLoss ? 0.45 : 0.85; // Brier well below 0.12

      insert.run(
        id,
        marketId,
        'YES',
        25,
        0.45,
        pnl,
        isMaker ? 'maker-ambush' : 'qwen-calibration',
        'qwen',
        created,
        closed,
        outcome,
        estProb,
        120,
        'resolved',
      );
      if (i < 10) {
        insertAmbush.run(`amb-${i}`, marketId, created - 60_000, created + 3_600_000, id);
      }
    }

    db.close();
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const report = evaluateSoloGraduationGates(ro, { codeSha: 'abc1234', assumedBankrollUsd: 1000 });
      expect(report.readyForFleetDistribution).toBe(true);
      expect(report.passedCount).toBe(7);
      expect(report.gates.every((g) => g.passed)).toBe(true);
      expect(report.anonymizedRows).toHaveLength(35);

      const byId = Object.fromEntries(report.gates.map((g) => [g.id, g]));
      expect(byId.settled_count.actual).toBe(35);
      expect(Number(byId.brier_score.actual)).toBeLessThanOrEqual(0.12);
      expect(Number(byId.realized_roi_pct.actual)).toBeGreaterThan(8);
      expect(byId.avg_clv_bps.actual).toBe(120);
      expect(Number(byId.maker_fill_share_pct.actual)).toBeGreaterThan(50);
      expect(Number(byId.max_drawdown_pct.actual)).toBeLessThanOrEqual(2.5);

      // Privacy invariant: zero PII/secrets/absolute USD/market_id keys in JSON output
      const serialized = JSON.stringify(report);
      for (const forbidden of ['wallet', 'privateKey', 'apiKey', 'bankroll', 'size_usd', 'market_id', '0xunique_market_']) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      ro.close();
    }
  });
});
