import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

import {
  formatPolyTearsheetLines,
  readPaperTradeRowsReadOnly,
  runPolyTearsheetCli,
} from '../qk-poly-tearsheet.mjs';
import {
  classifyFeedFreshness,
  formatFreshnessLine,
  readPolyDataFreshness,
} from '../qk-tui-freshness.mjs';
import { renderPolyHighQuantCanvas } from '../qk-tui-quant-admin.mjs';
import { buildRelease } from '../release/build-release.mjs';

test('qk-tui-freshness classifies OK/WARN/STALE/OFF feeds and PolyKit High-Quant canvas renders FRESHNESS strip', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-fresh-'));
  try {
    const nowMs = Date.parse('2026-12-16T10:00:00Z');
    assert.equal(classifyFeedFreshness(nowMs - 30_000, nowMs).status, 'OK');
    assert.equal(classifyFeedFreshness(nowMs - 5 * 60_000, nowMs).status, 'WARN');
    assert.equal(classifyFeedFreshness(nowMs - 30 * 60_000, nowMs).status, 'STALE');
    assert.equal(classifyFeedFreshness(null, nowMs).status, 'OFF');

    const env = { HOME: tmp, POLYKIT_STATE_DIR: tmp, NO_COLOR: '1' };
    fs.writeFileSync(path.join(tmp, 'uma-cache-worker.json'), JSON.stringify({ updatedAtMs: nowMs }));
    const fr = readPolyDataFreshness({
      polyDetail: { daemonUpdatedAtMs: nowMs - 10_000, blotter: { updatedAtMs: nowMs - 20_000 } },
      env,
      nowMs,
    });
    assert.equal(fr.daemon.status, 'OK');
    assert.equal(fr.blotter.status, 'OK');
    assert.equal(fr.uma.status, 'OK');
    const line = formatFreshnessLine(fr);
    assert.ok(line.includes('DMN') && line.includes('BLT') && line.includes('UMA'));

    const frame = renderPolyHighQuantCanvas(
      { nowMs, poly: { resolvedN: 0, realizedPnlUsd: 0, brier: null, avgClvBps: null, p0Count: 0 } },
      { mode: 'maker-only-daemon', daemonVersion: '1.4.15', daemonUpdatedAtMs: nowMs - 5000, equityUsd: 1000, equitySource: 'daemon', blotter: { updatedAtMs: nowMs - 5000, openTrades: [], recentClosed: [] } },
      { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env },
    );
    assert.ok(frame.includes('FRESHNESS') && frame.includes('DMN') && frame.includes('BLT'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('qk poly tearsheet reads SQLite read-only and works end-to-end inside standalone OTA bundle', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-tear-'));
  const outDir = path.join(tmp, 'rel');
  const cleanHome = path.join(tmp, 'home');
  try {
    fs.mkdirSync(cleanHome, { recursive: true });
    const dbPath = path.join(tmp, 'paper-trades.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE paper_trades_v3 (
        id TEXT PRIMARY KEY,
        market_id TEXT,
        side TEXT,
        size_usd REAL,
        entry_price REAL,
        exit_price REAL,
        pnl REAL,
        strategy TEXT,
        source TEXT,
        confidence REAL,
        status TEXT,
        created_at INTEGER,
        closed_at INTEGER,
        resolved_outcome TEXT,
        est_prob REAL,
        taker_fee REAL,
        mode TEXT
      );
      INSERT INTO paper_trades_v3 VALUES
        ('t1', 'm1', 'YES', 10, 0.65, 1.0, 5.38, 'sports-flb-passive-maker', 'paper', 0.72, 'closed', 1797000000000, 1797003600000, 'YES', 0.75, 0, 'shadow'),
        ('t2', 'm2', 'NO', 10, 0.70, 1.0, 4.29, 'sports-flb-passive-maker', 'paper', 0.80, 'closed', 1797004000000, 1797007600000, 'NO', 0.20, 0, 'shadow');
    `);
    db.close();

    const rows = readPaperTradeRowsReadOnly(dbPath);
    assert.equal(rows.length, 2);

    // Build standalone OTA tarball and verify `qk poly tearsheet --json` runs with ZERO node_modules
    const rel = buildRelease({ version: '1.4.99', outDir, includeRuntime: true });
    const installPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'release', 'install.sh');
    const cleanEnv = {
      ...process.env,
      HOME: cleanHome,
      QUANTKIT_VERSION: '1.4.99',
      QUANTKIT_LOCAL_TARBALL: rel.tarballPath,
      QUANTKIT_LOCAL_SHA256: rel.shaPath,
      QUANTKIT_NO_LAUNCH: '1',
      QUANTKIT_NO_LAUNCHD: '1',
      NO_COLOR: '1',
    };
    execFileSync('sh', [installPath], { env: cleanEnv, stdio: 'pipe' });

    const qkBin = path.join(cleanHome, '.local', 'bin', 'qk');
    const reportDir = path.join(tmp, 'reports');
    const outRaw = execFileSync(qkBin, ['poly', 'tearsheet', '--db', dbPath, '--out', reportDir, '--json'], {
      env: cleanEnv,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(outRaw);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.counts.shadowClosed, 2);
    assert.equal(parsed.counts.wins, 2);
    assert.equal(parsed.metrics.winRatePct, 100);
    assert.equal(fs.existsSync(parsed.files.jsonPath), true);
    assert.equal(fs.existsSync(parsed.files.mdPath), true);
    assert.equal(fs.existsSync(parsed.files.htmlPath), true);
    const lines = formatPolyTearsheetLines(parsed);
    assert.ok(lines[0].includes('ShadowClosed=2') && lines[0].includes('2W/0L'));

    // Also test direct runPolyTearsheetCli with stubbed builderFn
    const directRes = await runPolyTearsheetCli({
      dbPath,
      outDir: path.join(tmp, 'direct-reports'),
      env: cleanEnv,
      builderFn: () => ({
        report: { json: { sections: { 'summary-metrics': { sharpeRatio: 2.1 }, 'trade-forensics': { profitFactor: 3.5, winRate: 1 }, drawdown: { maxDrawdown: 0 } } }, markdown: '# ok', html: '<p>ok</p>' },
        armInsights: [],
        counts: { totalRows: 2, activeClosed: 0, shadowClosed: 2, openRows: 0, wins: 2, losses: 0 },
      }),
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.metrics.sharpeRatio, 2.1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
