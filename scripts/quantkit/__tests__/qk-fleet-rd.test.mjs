import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { exportTelemetrySnapshot } from '../qk-backup.mjs';
import { loadFleetConfig, runFleetSync } from '../fleet-sync.mjs';
import { normalizeFleetTelemetry } from '../fleet-telemetry-normalizer.mjs';
import {
  buildCanaryComparison,
  buildResearchDossier,
  MAX_DOSSIER_BYTES,
  recordExperiment,
  renderDigestMarkdown,
} from '../fleet-dossier-builder.mjs';
import { runQkCli } from '../qk.mjs';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedPolyDb(dbPath, rows) {
  execFileSync('sqlite3', [
    dbPath,
    `CREATE TABLE paper_trades_v3 (
      id TEXT PRIMARY KEY, market_id TEXT, strategy TEXT, side TEXT, mode TEXT,
      status TEXT, entry_price REAL, est_prob REAL, size_usd REAL,
      pnl REAL, resolved_outcome TEXT, clv_bps REAL, created_at INTEGER, closed_at INTEGER
    );`,
  ]);
  for (const r of rows) {
    execFileSync('sqlite3', [
      dbPath,
      `INSERT INTO paper_trades_v3 VALUES ('${r.id}','${r.marketId}','${r.strategy}','${r.side}','${r.mode}','closed',0.5,0.6,25,${r.pnl},'NO',${r.clvBps},1700000000000,1700000001000);`,
    ]);
  }
}

test('exportTelemetrySnapshot exports SQLite .backup + manifest.json with sha256 atomically', () => {
  const dir = mkTempDir('qk-export-');
  try {
    const dbPath = path.join(dir, 'paper-trades.db');
    seedPolyDb(dbPath, [{ id: 't1', marketId: 'm1', strategy: 'barrier-vol', side: 'YES', mode: 'active', pnl: -5, clvBps: -80 }]);
    const exportDir = path.join(dir, 'telemetry-export', 'latest');
    const res = exportTelemetrySnapshot({
      nodeId: 'node1-test',
      dbPaths: [dbPath],
      exportDir,
      homeDir: dir,
      env: { ...process.env, HOME: dir, POLY_QUANT_LINTER_PATH: path.join(dir, 'no-linter.jsonl') },
    });
    assert.equal(res.ok, true);
    assert.equal(res.manifest.nodeId, 'node1-test');
    assert.equal(res.manifest.files.length, 1);
    assert.equal(res.manifest.files[0].relPath, 'paper-trades.db');
    assert.match(res.manifest.files[0].sha256, /^[a-f0-9]{64}$/);
    assert.equal(fs.statSync(path.join(exportDir, 'paper-trades.db')).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(exportDir, 'manifest.json')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet-sync fails closed on 0644 fleet-nodes.json and syncs local node cleanly when 0600', async () => {
  const dir = mkTempDir('qk-fltsync-');
  try {
    const cfgPath = path.join(dir, 'fleet-nodes.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ nodes: [{ nodeId: 'node1-local', transport: 'local' }] }), { mode: 0o644 });
    fs.chmodSync(cfgPath, 0o644);
    assert.equal(loadFleetConfig(cfgPath).ok, false);
    assert.equal(loadFleetConfig(cfgPath).reason, 'insecure_permissions');

    const isolatedEnv = {
      ...process.env,
      HOME: dir,
      POLYKIT_STATE_DIR: path.join(dir, 'poly-state'),
      CASHCLAW_STATE_DIR: path.join(dir, 'cc-state'),
      POLY_QUANT_LINTER_PATH: path.join(dir, 'no-linter.jsonl'),
      QK_ALERT_NO_OSASCRIPT: '1',
    };
    const lakeDir = path.join(dir, 'lake');
    const failedSync = await runFleetSync({ repoRoot: dir, configPath: cfgPath, lakeDir, env: isolatedEnv });
    assert.equal(failedSync.ok, false);
    assert.equal(failedSync.reason, 'insecure_permissions');

    fs.chmodSync(cfgPath, 0o600);
    assert.equal(loadFleetConfig(cfgPath).ok, true);

    const syncRes = await runFleetSync({
      repoRoot: dir,
      configPath: cfgPath,
      lakeDir,
      env: isolatedEnv,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.nodes.length, 1);
    assert.equal(syncRes.nodes[0].nodeId, 'node1-local');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizer + dossier builder enforce 5 anti-overfit gates (dedup, BUG_P0 fast-track, N>=30, 72h cooldown, <30KB)', () => {
  const dir = mkTempDir('qk-rd-');
  try {
    const lakeDir = path.join(dir, 'lake');
    const node1Dir = path.join(lakeDir, 'nodes', 'node1-local');
    const node2Dir = path.join(lakeDir, 'nodes', 'thong');
    fs.mkdirSync(node1Dir, { recursive: true });
    fs.mkdirSync(node2Dir, { recursive: true });

    fs.writeFileSync(path.join(node1Dir, 'manifest.json'), JSON.stringify({ nodeId: 'node1-local', gitHeadSha: 'aaa1111', exportedAtMs: 1_700_000_000_000 }));
    fs.writeFileSync(path.join(node2Dir, 'manifest.json'), JSON.stringify({ nodeId: 'thong', gitHeadSha: 'bbb2222', exportedAtMs: 1_700_000_000_000 }));

    // 32 distinct losing markets on arm-bad (should pass N_unique>=30) + profitable arm-winner (70 wins + 35 losses -> must NOT trigger STAT_DRIFT!)
    const node1Rows = [];
    for (let i = 0; i < 32; i++) {
      node1Rows.push({ id: `b${i}`, marketId: `mkt-bad-${i}`, strategy: 'arm-bad', side: 'YES', mode: 'active', pnl: -10 - (i % 3), clvBps: -120 });
    }
    for (let i = 0; i < 70; i++) {
      node1Rows.push({ id: `w${i}`, marketId: `mkt-win-${i}`, strategy: 'arm-winner', side: 'YES', mode: 'active', pnl: 12, clvBps: 40 });
    }
    for (let i = 0; i < 35; i++) {
      node1Rows.push({ id: `wl${i}`, marketId: `mkt-winloss-${i}`, strategy: 'arm-winner', side: 'YES', mode: 'active', pnl: -8, clvBps: 10 });
    }
    for (let i = 0; i < 5; i++) {
      node1Rows.push({ id: `s1-${i}`, marketId: `mkt-dup-${i}`, strategy: 'arm-small', side: 'YES', mode: 'active', pnl: -5, clvBps: -60 });
    }
    const node2Rows = [];
    for (let i = 0; i < 5; i++) {
      node2Rows.push({ id: `s2-${i}`, marketId: `mkt-dup-${i}`, strategy: 'arm-small', side: 'YES', mode: 'active', pnl: -5, clvBps: -60 });
    }
    seedPolyDb(path.join(node1Dir, 'paper-trades.db'), node1Rows);
    seedPolyDb(path.join(node2Dir, 'paper-trades.db'), node2Rows);

    // HyperForestKit P0 execution bug (delta_alert/residual) + high-edge near-miss
    fs.writeFileSync(
      path.join(node1Dir, 'hf-shadow-records.jsonl'),
      `${JSON.stringify({ seq: 1, symbol: 'BTC', signal_type: 'lead_lag_maker', delta_alert: true, double_entry_residual: 0.01, net_pnl_usd: -4.2 })}\n`,
    );
    fs.writeFileSync(
      path.join(node1Dir, 'hf-shadow-state.json'),
      JSON.stringify({
        heartbeat_ts_ms: 1_700_000_000_000,
        max_observed_edge_bps_by_symbol: { BTC: 26.08 },
        last_veto_reason_by_symbol: { BTC: 'lead_lag:EDGE_OR_BOOK_UNFILLABLE' },
      }),
    );

    const norm = normalizeFleetTelemetry({ lakeDir });
    const ledgerPath = path.join(dir, 'experiment-ledger.jsonl');
    const now = new Date(1_700_000_100_000);

    const { dossier, byteLength } = buildResearchDossier({
      events: norm.events,
      nodeSummaries: norm.nodeSummaries,
      lakeDir,
      ledgerPath,
      now,
    });

    assert.equal(byteLength <= MAX_DOSSIER_BYTES, true);
    assert.equal(dossier.fastTrackBugsP0.length, 1);
    assert.equal(dossier.fastTrackBugsP0[0].eventType, 'EXECUTION_FAULT');
    assert.equal(dossier.statDriftClusters.length, 1);
    assert.equal(dossier.statDriftClusters[0].strategyArm, 'arm-bad');
    assert.equal(dossier.statDriftClusters[0].uniqueN, 32);
    assert.equal(dossier.suppressedCounts.varianceInsufficientN >= 1, true);
    assert.equal(dossier.nearMissClusters.length, 1);
    assert.equal(dossier.nearMissClusters[0].maxObservedEdgeBps, 26.08);

    // Recording an experiment on arm-bad triggers 72h arm cooldown!
    recordExperiment({
      ledgerPath,
      kit: 'polykit',
      strategyArm: 'arm-bad',
      hypothesis: 'Tighten calibration floor by 20bps',
      verdict: 'SHADOW_RUNNING',
      now,
    });
    const afterCooldown = buildResearchDossier({
      events: norm.events,
      nodeSummaries: norm.nodeSummaries,
      lakeDir,
      ledgerPath,
      now: new Date(now.getTime() + 60_000),
    });
    assert.equal(afterCooldown.dossier.statDriftClusters.length, 0);
    assert.equal(afterCooldown.dossier.suppressedCounts.armCooldown, 1);

    const canary = buildCanaryComparison(norm.nodeSummaries);
    assert.equal(canary.control.nodeId, 'node1-local');

    // Profitable arm (meanPnlUsd > 0, ci95UpperUsd > 0, uniqueN = 35) with noisy negative CLV must NOT trigger false CALIBRATION_DRIFT
    const profitableEvents = Array.from({ length: 35 }, (_, i) => ({
      eventId: `prof-${i}`,
      dedupKey: `polykit:mkt-prof-${i}:crypto-candle-favorite-maker:YES`,
      kit: 'polykit',
      strategyArm: 'crypto-candle-favorite-maker',
      regimeBucket: 'POLY_MARKET',
      eventType: 'TRADE_CLOSED',
      severity: 'STAT_DRIFT',
      metrics: { pnlUsd: i % 5 === 0 ? -0.5 : 0.4, clvBps: -1200 },
    }));
    const profRes = buildResearchDossier({
      events: profitableEvents,
      nodeSummaries: norm.nodeSummaries,
      lakeDir,
      ledgerPath,
      now,
    });
    assert.equal(profRes.dossier.statDriftClusters.length, 0, 'profitable arm with negative CLV must not fire false CALIBRATION_DRIFT');

    // Losing arm (meanPnlUsd < 0, ci95UpperUsd >= 0 due to high variance, avgClvBps < -50, uniqueN = 35) MUST still fire CALIBRATION_DRIFT
    const losingHighVarEvents = Array.from({ length: 35 }, (_, i) => ({
      eventId: `cal-${i}`,
      dedupKey: `polykit:mkt-cal-${i}:noisy-losing-arm:YES`,
      kit: 'polykit',
      strategyArm: 'noisy-losing-arm',
      regimeBucket: 'POLY_MARKET',
      eventType: 'TRADE_CLOSED',
      severity: 'STAT_DRIFT',
      metrics: { pnlUsd: i % 2 === 0 ? -1.2 : 1.0, clvBps: -120 },
    }));
    const calRes = buildResearchDossier({
      events: losingHighVarEvents,
      nodeSummaries: norm.nodeSummaries,
      lakeDir,
      ledgerPath,
      now,
    });
    assert.equal(calRes.dossier.statDriftClusters.length, 1);
    assert.equal(calRes.dossier.statDriftClusters[0].rootCauseTag, 'CALIBRATION_DRIFT');
    assert.equal(calRes.dossier.statDriftClusters[0].uniqueN, 35);
    assert.equal(canary.canaries.length, 1);
    assert.equal(canary.canaries[0].nodeId, 'thong');
    const md = renderDigestMarkdown(dossier, canary);
    assert.match(md, /QuantKit Multi-M1 R&D Digest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('qk rd digest, record-experiment, and canary CLI commands run end-to-end in isolated env', async () => {
  const dir = mkTempDir('qk-rdcli-');
  try {
    const lakeDir = path.join(dir, 'lake');
    const ledgerPath = path.join(dir, 'experiment-ledger.jsonl');
    const env = {
      ...process.env,
      HOME: dir,
      QUANTKIT_FLEET_LAKE_DIR: lakeDir,
      QUANTKIT_EXPERIMENT_LEDGER: ledgerPath,
      QK_ALERT_NO_OSASCRIPT: '1',
    };
    assert.equal(await runQkCli(['rd', 'digest', '--write-daily', '--json'], env), 0);
    assert.equal(
      await runQkCli(
        ['rd', 'record-experiment', '--kit', 'polykit', '--arm', 'barrier-vol', '--verdict', 'PASS', '--hypothesis', 'test hyp', '--json'],
        env,
      ),
      0,
    );
    assert.equal(await runQkCli(['rd', 'canary', '--status', '--json'], env), 0);
    assert.equal(fs.existsSync(ledgerPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
