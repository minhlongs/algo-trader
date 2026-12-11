import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { computeHarnessManifest } from '../../scripts/polykit-metal/polykit-metal.mjs';

const require = createRequire(import.meta.url);
const guard = require('../../scripts/polykit-metal/hooks/poly-risk-guard.cjs');

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function makeTempDb(dailyRealizedPnl = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-risk-guard-test-'));
  const dbPath = path.join(dir, 'paper-trades.db');
  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  db.exec(`
    CREATE TABLE paper_trades_v3 (
      id TEXT PRIMARY KEY,
      market_id TEXT,
      side TEXT,
      size_usd REAL,
      entry_price REAL,
      exit_price REAL,
      pnl REAL,
      mtm_pnl REAL,
      strategy TEXT,
      theme TEXT,
      mode TEXT DEFAULT 'active',
      status TEXT,
      created_at INTEGER,
      closed_at INTEGER
    );
    CREATE TABLE poly_strategies (
      name TEXT PRIMARY KEY,
      status TEXT,
      kelly_multiplier REAL,
      alpha REAL,
      beta REAL,
      generation INTEGER,
      prune_reason TEXT
    );
    CREATE TABLE poly_maker_ambushes (
      id TEXT PRIMARY KEY,
      condition_id TEXT,
      theme TEXT,
      status TEXT,
      expires_at INTEGER
    );
  `);
  db.prepare(
    `INSERT INTO poly_strategies (name, status, kelly_multiplier, alpha, beta, generation, prune_reason)
     VALUES ('barrier-vol-quant', 'active', 0.85, 5, 4, 1, NULL)`,
  ).run();
  if (dailyRealizedPnl !== 0) {
    db.prepare(
      `INSERT INTO paper_trades_v3
       (id, market_id, side, size_usd, entry_price, exit_price, pnl, mtm_pnl, strategy, theme, mode, status, created_at, closed_at)
       VALUES ('t-loss-1', '0xdead', 'YES', 50, 0.24, 0.10, ?, 0, 'barrier-vol-quant', 'crypto', 'active', 'closed', ?, ?)`,
    ).run(dailyRealizedPnl, now - 60_000, now - 30_000);
  }
  db.close();
  return { dir, dbPath };
}

function makeHookCmd(cmd) {
  return { tool_name: 'Bash', tool_input: { command: cmd } };
}

test('computeTailRiskStakeCap caps long-shot (<0.25) and extreme-favorite (>0.85) at 35% of maxTradeUsd', () => {
  const low = guard.computeTailRiskStakeCap(0.2426, 50, 10);
  assert.equal(low.capped, true);
  assert.equal(low.maxStake, 17.5);
  assert.match(low.band, /long-shot/);

  const high = guard.computeTailRiskStakeCap(0.8834, 50, 10);
  assert.equal(high.capped, true);
  assert.equal(high.maxStake, 17.5);
  assert.match(high.band, /extreme-favorite/);

  const mid = guard.computeTailRiskStakeCap(0.5, 50, 10);
  assert.equal(mid.capped, false);
  assert.equal(mid.maxStake, 50);

  // Exact boundaries 0.25 and 0.85 are NOT capped
  assert.equal(guard.computeTailRiskStakeCap(0.25, 50, 10).capped, false);
  assert.equal(guard.computeTailRiskStakeCap(0.85, 50, 10).capped, false);
});

test('active edge floor (5%) never leaks from shadowMinEdge (2%) and basket enforces per-leg tail cap', () => {
  const { dir, dbPath } = makeTempDb(0);
  try {
    const activeLowEdge = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --market 0x333 --side YES --prob 0.53 --price 0.50 --size 15 --confidence 0.70 --strategy barrier-vol-quant --theme rates --thesis "Active 3pct edge must stay blocked by 5pct floor"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(activeLowEdge.blocked, true);
    assert.equal(activeLowEdge.code, 'P3_INSUFFICIENT_EDGE');

    const basketLegs = JSON.stringify([
      { role: 'CHINH', marketId: '0xb1', side: 'YES', sizeUsd: 30, entryPrice: 0.15, estProbYes: 0.30 },
      { role: 'KY', marketId: '0xb2', side: 'NO', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.40 },
    ]);
    const basketBlocked = guard.evaluateToolCall(
      makeHookCmd(
        `poly-ledger add-basket --theme macro --strategy barrier-vol-quant --confidence 0.70 --thesis "Basket with oversized 0.15 tail leg must be capped" --legs '${basketLegs}'`,
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(basketBlocked.blocked, true);
    assert.equal(basketBlocked.code, 'P3_TAIL_RISK_STAKE_CAP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('active trade on long-shot (<0.25) or extreme-favorite (>0.85) above $17.50 is blocked with P3_TAIL_RISK_STAKE_CAP', () => {
  const { dir, dbPath } = makeTempDb(0);
  try {
    const blockedLow = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --market 0xabc --side YES --prob 0.38 --price 0.24 --size 40 --confidence 0.70 --strategy barrier-vol-quant --theme macro --thesis "Test long-shot oversized stake guard"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(blockedLow.blocked, true);
    assert.equal(blockedLow.code, 'P3_TAIL_RISK_STAKE_CAP');
    assert.match(blockedLow.reason, /poly-ledger ambush/);

    const allowedLow = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --market 0xabc --side YES --prob 0.38 --price 0.24 --size 17.5 --confidence 0.70 --strategy barrier-vol-quant --theme macro --thesis "Test long-shot within 17.50 cap"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(allowedLow.blocked, false);

    const blockedHigh = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --market 0xdef --side NO --prob 0.05 --price 0.88 --size 25 --confidence 0.72 --strategy barrier-vol-quant --theme macro --thesis "Test extreme favorite oversized stake"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(blockedHigh.blocked, true);
    assert.equal(blockedHigh.code, 'P3_TAIL_RISK_STAKE_CAP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AN_BINH keeps active trades strictly blocked ($0 risk) while unlocking shadow probe at >=2% edge', () => {
  const { dir, dbPath } = makeTempDb(-67.94);
  try {
    // Active trade MUST remain blocked under daily drawdown halt / AN_BINH
    const activeBlocked = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --market 0x111 --side YES --prob 0.62 --price 0.50 --size 15 --confidence 0.70 --strategy barrier-vol-quant --theme rates --thesis "Active trade must stay blocked in AN_BINH"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(activeBlocked.blocked, true);
    assert.equal(activeBlocked.code, 'P3_DAILY_DRAWDOWN_HALT');

    // Shadow probe with 2.5% edge is allowed for $0-risk learning during AN_BINH
    const shadowAllowed = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --mode shadow --market 0x111 --side YES --prob 0.525 --price 0.50 --size 25 --confidence 0.65 --strategy barrier-vol-quant --theme rates --thesis "Shadow learning probe at 2.5pct edge during AN_BINH"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(shadowAllowed.blocked, false);

    // Shadow probe below 2.0% edge is still rejected to prevent noise spam
    const shadowTooLow = guard.evaluateToolCall(
      makeHookCmd(
        'poly-ledger add --mode shadow --market 0x222 --side YES --prob 0.51 --price 0.50 --size 25 --confidence 0.65 --strategy barrier-vol-quant --theme rates --thesis "Shadow probe below 2pct noise floor"',
      ),
      { dbPath, requireDevilReview: false },
    );
    assert.equal(shadowTooLow.blocked, true);
    assert.equal(shadowTooLow.code, 'P3_INSUFFICIENT_EDGE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('polykit-metal harness manifest.json has zero SHA-256 drift after risk-guard update', () => {
  const harnessDir = path.join(REPO_ROOT, 'scripts/polykit-metal/harness');
  const hooksDir = path.join(REPO_ROOT, 'scripts/polykit-metal/hooks');
  const committed = JSON.parse(fs.readFileSync(path.join(harnessDir, 'manifest.json'), 'utf8'));
  const live = computeHarnessManifest(harnessDir, hooksDir);
  assert.deepEqual(live, committed);
});
