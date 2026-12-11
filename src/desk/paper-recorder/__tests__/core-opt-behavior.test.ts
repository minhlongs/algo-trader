import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDevilTable } from '../poly-devil-review';
import { SqlitePaperStore } from '../sqlite-paper-store';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

describe('core-opt-metrics informational behavior telemetry (weight = 0)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-opt-behavior-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('aggregates 24h quant linter counts and non-probe devil A/B stats without changing postmortemScore', async () => {
    const { analyzeTradeLedgerPostMortem, readQuantLinterStats } = await import(
      '../../../../scripts/core-opt-metrics.mjs'
    );
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
    const linterPath = path.join(tmpDir, 'quant-linter.jsonl');
    const lines = [
      JSON.stringify({ ts: new Date(nowMs - 26 * 3600 * 1000).toISOString(), findings: [{ code: 'L1_OPEN_QUESTION' }] }),
      JSON.stringify({ ts: new Date(nowMs - 2 * 3600 * 1000).toISOString(), findings: [{ code: 'L1_OPEN_QUESTION' }, { code: 'L2_MISSING_SUMMARY' }] }),
      JSON.stringify({ ts: new Date(nowMs - 1 * 3600 * 1000).toISOString(), findings: [{ code: 'L3_IGNORED_THU_QUAN' }, { code: 'L4_ZERO_STREAK' }] }),
      '{bad-json',
    ];
    fs.writeFileSync(linterPath, `${lines.join('\n')}\n`, 'utf8');

    const linterStats = readQuantLinterStats({ linterPath, nowMs });
    expect(linterStats.lint24h).toBe(2);
    expect(linterStats.L1).toBe(1);
    expect(linterStats.L2).toBe(1);
    expect(linterStats.L3).toBe(1);
    expect(linterStats.L4).toBe(1);

    const dbPath = path.join(tmpDir, 'paper-trades.db');
    const store = new SqlitePaperStore(dbPath);
    store.record({
      id: 't-sub-win',
      marketId: '0xsub1',
      side: 'YES',
      sizeUsd: 20,
      entryPrice: 0.4,
      estProb: 0.65,
      strategy: 'momentum',
      source: 'qwen',
      confidence: 0.8,
      mode: 'active',
      createdAt: nowMs - 10_000,
    });
    store.markResolved('t-sub-win', {
      outcome: 'YES',
      pnl: 30,
      exitPrice: 1.0,
      resolutionSource: 'gamma',
      resolvedAt: nowMs - 5_000,
    });
    store.record({
      id: 't-shadow',
      marketId: '0xinl1',
      side: 'NO',
      sizeUsd: 25,
      entryPrice: 0.5,
      estProb: 0.35,
      strategy: 'momentum',
      source: 'qwen',
      confidence: 0.8,
      mode: 'shadow',
      createdAt: nowMs - 8_000,
    });
    store.close();

    const handoffPath = path.join(tmpDir, 'poly-next-input.json');
    fs.writeFileSync(handoffPath, JSON.stringify({ consecutiveZeroTradeTurns: 0 }), 'utf8');

    const baselinePm = analyzeTradeLedgerPostMortem(REPO_ROOT, {
      dbPath,
      polyHandoffPath: handoffPath,
      linterPath: path.join(tmpDir, 'missing.jsonl'),
      nowMs,
    });

    const db = new DatabaseSync(dbPath);
    ensureDevilTable(db);
    db.prepare(
      `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('d-sub', '0xsub1', 'Q1', 'YES', 'subagent', 'PROCEED', 0.65, 'ok', 0, 820, nowMs - 60_000);
    db.prepare(
      `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('d-inl', '0xinl1', 'Q2', 'NO', 'inline', 'PROCEED', 0.35, 'inline', 0, 0, nowMs - 50_000);
    db.prepare(
      `INSERT INTO poly_devil_reviews (id, market_id, question, side, arm, verdict, adj_p_yes, reason, is_probe, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('d-probe', '0xprobe', 'Q3', 'YES', 'subagent', 'KILL', 0.2, 'probe', 1, 900, nowMs - 40_000);
    db.close();

    const pm = analyzeTradeLedgerPostMortem(REPO_ROOT, { dbPath, polyHandoffPath: handoffPath, linterPath, nowMs });
    expect(pm.postmortemScore).toBe(baselinePm.postmortemScore);
    expect(pm.behavior.linter.lint24h).toBe(2);
    expect(pm.behavior.devilAb.subagent.reviews).toBe(1);
    expect(pm.behavior.devilAb.subagent.linkedTrades).toBe(1);
    expect(pm.behavior.devilAb.subagent.wins).toBe(1);
    expect(pm.behavior.devilAb.inline.reviews).toBe(1);
    expect(pm.behavior.devilAb.inline.linkedTrades).toBe(0);

    const noDbPm = analyzeTradeLedgerPostMortem(REPO_ROOT, {
      dbPath: path.join(tmpDir, 'nonexistent.db'),
      polyHandoffPath: handoffPath,
      linterPath,
      nowMs,
    });
    expect(noDbPm.postmortemScore).toBe(0);
    expect(noDbPm.behavior.linter.lint24h).toBe(2);
  });

  it('prints Behavior line in --wave-packet CLI output', () => {
    const linterPath = path.join(tmpDir, 'quant-linter.jsonl');
    fs.writeFileSync(
      linterPath,
      `${JSON.stringify({ ts: new Date().toISOString(), findings: [{ code: 'L2_MISSING_SUMMARY' }] })}\n`,
      'utf8',
    );
    const res = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'core-opt-metrics.mjs'), '--wave-packet', '--cwd', REPO_ROOT],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          POLYKIT_QUANT_LINTER_PATH: linterPath,
          PAPER_TRADES_DB: path.join(tmpDir, 'absent.db'),
        },
      },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Behavior\s*: lint24h=1 \(L1=0,L2=1,L3=0,L4=0\) \| devilAB subagent=0\/0\/0 inline=0\/0\/0/);
  });
});
