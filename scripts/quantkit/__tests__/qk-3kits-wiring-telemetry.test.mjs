import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadKitManifests, validateKitManifest } from '../qk.mjs';
import { loadCashClawDetail, loadHyperForestDetail } from '../qk-tui-kit-data.mjs';
import { normalizeFleetTelemetry } from '../fleet-telemetry-normalizer.mjs';

test('hyperforestkit and cashclawkit manifests declare upgraded daemon entrypoint and telemetry paths', () => {
  const kits = Object.fromEntries(loadKitManifests().map((k) => [k.data.id, k.data]));
  const hf = kits.hyperforestkit;
  const cc = kits.cashclawkit;

  assert.ok(hf, 'hyperforestkit manifest present');
  assert.ok(cc, 'cashclawkit manifest present');
  assert.deepEqual(validateKitManifest(hf), []);
  assert.deepEqual(validateKitManifest(cc), []);

  assert.equal(hf.entrypoints.daemon, '../hyperforest_ai_fund/src/core/cross_venue/shadow_daemon.py');
  assert.deepEqual(hf.telemetry, {
    stateFile: 'data/cross_venue_shadow/shadow_state.json',
    recordsFile: 'data/cross_venue_shadow/shadow_records.jsonl',
    walDb: 'data/cross_venue_shadow/orders_wal.db',
  });

  assert.equal(cc.entrypoints.cli, '../trade-bot/scripts/cashclaw-metal/cashclaw-metal.mjs');
  assert.deepEqual(cc.telemetry, {
    stateFile: 'binh-phap-telemetry.json',
    positionsFile: 'binh-phap-positions.json',
    runEventsFile: 'nautilus-run-events.jsonl',
    sqliteDb: 'binh-phap.sqlite',
  });
});

test('loadHyperForestDetail parses v2 shadow_state fields and falls back cleanly on v1 files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-hf-v2-'));
  try {
    const hfDir = path.join(tmp, 'hf', 'data', 'cross_venue_shadow');
    fs.mkdirSync(hfDir, { recursive: true });
    const statePath = path.join(hfDir, 'shadow_state.json');

    // v2 state
    fs.writeFileSync(statePath, JSON.stringify({
      cycles: 42,
      seq: 7,
      equity_usd: 10025.5,
      heartbeat_ts_ms: 1700000000000,
      risk_state: { halted: false, drawdown_pct: 0.42 },
      regime: { has_dna: true, label: 'CALM' },
      reconciliation: { ok: true, drift_usd: 0.0 },
    }));

    const v2 = loadHyperForestDetail(null, {
      env: { HOME: tmp, HYPERFOREST_REPO_ROOT: path.join(tmp, 'hf') },
      nowMs: 1700000005000,
    });
    assert.deepEqual(v2.riskState, { halted: false, drawdown_pct: 0.42 });
    assert.equal(v2.regimeHasDna, true);
    assert.deepEqual(v2.reconciliation, { ok: true, drift_usd: 0.0 });

    // v1 state (without v2 fields)
    const tmpV1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-hf-v1-'));
    try {
      const hfV1Dir = path.join(tmpV1, 'hf', 'data', 'cross_venue_shadow');
      fs.mkdirSync(hfV1Dir, { recursive: true });
      fs.writeFileSync(path.join(hfV1Dir, 'shadow_state.json'), JSON.stringify({
        cycles: 10,
        equity_usd: 10000,
      }));
      const v1 = loadHyperForestDetail(null, {
        env: { HOME: tmpV1, HYPERFOREST_REPO_ROOT: path.join(tmpV1, 'hf') },
      });
      assert.equal(v1.riskState, null);
      assert.equal(v1.regimeHasDna, null);
      assert.equal(v1.reconciliation, null);
    } finally {
      fs.rmSync(tmpV1, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadCashClawDetail summarizes nautilus-run-events.jsonl when present and defaults safely when absent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-cc-events-'));
  try {
    const ccStateDir = path.join(tmp, 'cc-state');
    fs.mkdirSync(ccStateDir, { recursive: true });
    fs.writeFileSync(path.join(ccStateDir, 'binh-phap-telemetry.json'), JSON.stringify({
      posture: 'PAPER_LAB',
      equityUsd: 1000,
      mtmDdPct: 0.5,
      updatedAtMs: 1700000000000,
      recentClosed: [{ id: 'c1', symbol: 'BTCUSDT', pnlUsd: 12.5 }],
    }));

    // Absent nautilus-run-events.jsonl
    const absent = loadCashClawDetail(null, {
      env: { HOME: tmp, CASHCLAW_STATE_DIR: ccStateDir },
      nowMs: 1700000005000,
    });
    assert.deepEqual(absent.runEvents, { count: 0, latestType: null, latestTs: null });
    assert.equal(absent.recentClosed.length, 1);

    // Present nautilus-run-events.jsonl
    fs.writeFileSync(path.join(ccStateDir, 'nautilus-run-events.jsonl'), [
      JSON.stringify({ event: 'ENGINE_START', ts: '2026-12-16T00:00:00.000Z' }),
      JSON.stringify({ event: 'HEARTBEAT_OK', ts: '2026-12-16T00:05:00.000Z' }),
    ].join('\n') + '\n');

    const present = loadCashClawDetail(null, {
      env: { HOME: tmp, CASHCLAW_STATE_DIR: ccStateDir },
      nowMs: 1700000005000,
    });
    assert.deepEqual(present.runEvents, {
      count: 2,
      latestType: 'HEARTBEAT_OK',
      latestTs: '2026-12-16T00:05:00.000Z',
    });
    assert.equal(present.recentClosed.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('normalizeFleetTelemetry surfaces CashClaw recentClosed and run-event faults even when mtmDdPct < 3%', () => {
  const lakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-cc-norm-'));
  try {
    const nodeDir = path.join(lakeDir, 'nodes', 'node-cc');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'manifest.json'), JSON.stringify({
      nodeId: 'node-cc', gitHeadSha: 'abc1234', exportedAtMs: 1700000000000,
    }));
    fs.writeFileSync(path.join(nodeDir, 'cc-binh-phap-telemetry.json'), JSON.stringify({
      posture: 'PAPER_LAB',
      terrain: 'FLAT',
      mtmDdPct: 1.2,
      updatedAtMs: 1700000000000,
      recentClosed: [
        { id: 'cc-1', symbol: 'ETHUSDT', strategy: 'binh-phap', pnlUsd: 8.25, closedAtMs: 1700000001000 },
        { id: 'cc-2', symbol: 'SOLUSDT', strategy: 'binh-phap', pnlUsd: -3.5, closedAtMs: 1700000002000 },
      ],
    }));
    fs.writeFileSync(path.join(nodeDir, 'nautilus-run-events.jsonl'), [
      JSON.stringify({ event: 'HEARTBEAT_OK', severity: 'INFO', tsMs: 1700000001000 }),
      JSON.stringify({ event: 'FEED_ERROR', severity: 'ERROR', symbol: 'BTCUSDT', tsMs: 1700000003000 }),
    ].join('\n') + '\n');

    const { events } = normalizeFleetTelemetry({ lakeDir });
    const ccEvents = events.filter((e) => e.kit === 'cashclawkit');

    assert.equal(ccEvents.filter((e) => e.eventType === 'SL_WHIPSAW').length, 0);
    const closed = ccEvents.filter((e) => e.eventType === 'TRADE_CLOSED');
    assert.equal(closed.length, 2);
    assert.equal(closed[0].mode, 'shadow');
    assert.equal(closed[0].metrics.posture, 'PAPER_LAB');
    assert.equal(closed[0].rootCauseTag, 'WIN');
    assert.equal(closed[1].rootCauseTag, 'UNCLASSIFIED');

    const runHealth = ccEvents.filter((e) => e.eventType === 'RUN_EVENT_HEALTH');
    assert.equal(runHealth.length, 1);
    assert.equal(runHealth[0].mode, 'shadow');
    assert.equal(runHealth[0].instrument, 'BTCUSDT');
    assert.equal(runHealth[0].severity, 'NEAR_MISS');
  } finally {
    fs.rmSync(lakeDir, { recursive: true, force: true });
  }
});
