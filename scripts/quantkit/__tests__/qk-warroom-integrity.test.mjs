/**
 * qk-warroom-integrity.test.mjs — Unit tests for Stream A (P0-1, P0-3, P1-5, P2-7).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeFleetTelemetry } from '../fleet-telemetry-normalizer.mjs';
import { buildResearchDossier } from '../fleet-dossier-builder.mjs';
import { loadHyperForestDetail, loadPolyKitDetail } from '../qk-tui-kit-data.mjs';
import { buildSeverityTape } from '../qk-tui-command.mjs';
import { renderAdminHighQuantCanvas } from '../qk-tui-quant-admin.mjs';
import { stripAnsi } from '../qk-tui-primitives.mjs';

test('P0-1: clean emergency_unwind (zero residual, <=2% ratio) is NEAR_MISS, not BUG_P0; OPEN/REJECTED rows do not inflate closed trade N', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-p01-'));
  try {
    const nodeDir = path.join(tmpDir, 'nodes', 'node1-local');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'manifest.json'), JSON.stringify({ nodeId: 'node1-local', gitHeadSha: '9a00d45f', exportedAtMs: Date.now() }));

    const records = [];
    // 1 clean emergency_unwind out of 60 records (1.67% <= 2% gate)
    records.push({ seq: 1, ts_ms: 1700000001000, symbol: 'HYPE', signal_type: 'lead_lag_maker', action: 'CLOSE', emergency_unwind: true, delta_alert: false, double_entry_residual: 0, residual_delta: 0, net_pnl_usd: -0.12 });
    // 55 OPEN/REJECTED rows with net_pnl_usd: 0 (must NOT count as closed trades)
    for (let i = 2; i <= 56; i++) {
      records.push({ seq: i, ts_ms: 1700000000000 + i * 1000, symbol: 'BTC', signal_type: 'funding_carry', action: 'OPEN', status: 'REJECTED', net_pnl_usd: 0 });
    }
    // 4 real CLOSE trades
    for (let i = 57; i <= 60; i++) {
      records.push({ seq: i, ts_ms: 1700000000000 + i * 1000, symbol: 'BTC', signal_type: 'funding_carry', action: 'CLOSE', is_round_trip: true, status: 'FILLED', net_pnl_usd: -0.05 });
    }
    fs.writeFileSync(path.join(nodeDir, 'hf-shadow-records.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const norm = normalizeFleetTelemetry({ lakeDir: tmpDir });
    const { dossier } = buildResearchDossier({ events: norm.events, nodeSummaries: norm.nodeSummaries });

    assert.equal(dossier.fastTrackBugsP0.length, 0, 'clean emergency_unwind <= 2% must not emit BUG_P0');
    const closedEvents = norm.events.filter((e) => e.eventType === 'TRADE_CLOSED' && e.strategyArm === 'funding_carry');
    assert.equal(closedEvents.length, 4, 'only real CLOSE trades should be classified as TRADE_CLOSED');
    const cleanUnwinds = norm.events.filter((e) => e.eventType === 'UNWIND_RECOVERED');
    assert.equal(cleanUnwinds.length, 1);
    assert.equal(cleanUnwinds[0].severity, 'NEAR_MISS');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-1: unwind ratio > 2% or non-zero residual_delta still emits BUG_P0', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-p01b-'));
  try {
    const nodeDir = path.join(tmpDir, 'nodes', 'node2');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'manifest.json'), JSON.stringify({ nodeId: 'node2', gitHeadSha: '3e75c6a6', exportedAtMs: Date.now() }));

    // 2 unwinds out of 10 records (20% > 2%) + 1 with residual_delta > 1e-6
    const records = [
      { seq: 1, ts_ms: 1700000001000, symbol: 'ETH', signal_type: 'lead_lag_maker', emergency_unwind: true, delta_alert: false, double_entry_residual: 0, residual_delta: 0.05, net_pnl_usd: -1.5 },
      { seq: 2, ts_ms: 1700000002000, symbol: 'SOL', signal_type: 'lead_lag_maker', emergency_unwind: true, delta_alert: false, double_entry_residual: 0, residual_delta: 0, net_pnl_usd: -0.1 },
      ...Array.from({ length: 8 }, (_, i) => ({ seq: i + 3, ts_ms: 1700000003000 + i * 1000, symbol: 'BTC', action: 'OPEN', status: 'REJECTED', net_pnl_usd: 0 })),
    ];
    fs.writeFileSync(path.join(nodeDir, 'hf-shadow-records.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const norm = normalizeFleetTelemetry({ lakeDir: tmpDir });
    const { dossier } = buildResearchDossier({ events: norm.events, nodeSummaries: norm.nodeSummaries });

    const types = dossier.fastTrackBugsP0.map((b) => b.eventType);
    assert.ok(types.includes('EXECUTION_FAULT'), 'non-zero residual_delta must emit EXECUTION_FAULT BUG_P0');
    assert.ok(types.includes('UNWIND_RATIO_BREACH'), 'unwind ratio > 2% must emit UNWIND_RATIO_BREACH BUG_P0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-3, P1-5, P2-7: War Room renders CLEAR (ARMED) / TRIPPED (HALTED), CARRY_OK, HYPE dim -, 5 symbols unclipped, [FLEET]/[LOCAL], SHA DRIFT, and 120-col header timestamp', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-tui-int-'));
  try {
    const hfRepo = path.join(tmpDir, 'hf');
    fs.mkdirSync(path.join(hfRepo, 'data', 'cross_venue_shadow'), { recursive: true });
    fs.writeFileSync(
      path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_state.json'),
      JSON.stringify({
        heartbeat_ts_ms: Date.now(),
        fresh_quotes_by_venue_symbol: {
          BTC: { binance: true, bybit: true, hyperliquid: true },
          ETH: { binance: true, bybit: true, hyperliquid: true },
          HYPE: { binance: false, bybit: true, hyperliquid: true },
          SOL: { binance: true, bybit: true, hyperliquid: true },
          XRP: { binance: true, bybit: true, hyperliquid: true },
        },
        last_veto_reason_by_symbol: {
          BTC: 'actionable:funding_carry',
          ETH: 'lead_lag:UNFILLABLE (-1.2bps)',
          HYPE: 'none',
          SOL: 'none',
          XRP: 'none',
        },
        max_observed_edge_bps_by_symbol: { BTC: 5.2, ETH: 4.1, HYPE: 8.3, SOL: 3.0, XRP: 2.1 },
      }),
    );

    const polyStateDir = path.join(tmpDir, 'poly-state');
    fs.mkdirSync(polyStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(polyStateDir, 'quant-daemon.json'),
      JSON.stringify({
        pid: 1234,
        updatedAtMs: Date.now(),
        trackedMarkets: 12,
        openTrades: 8,
        activeOpenTrades: 3,
        shadowOpenTrades: 5,
        activeOpenMtmUsd: 1.25,
        wsMessages: 4200,
      }),
    );

    const env = { ...process.env, NO_COLOR: '1', HYPERFOREST_REPO_ROOT: hfRepo, POLYKIT_STATE_DIR: polyStateDir, QUANTKIT_FLEET_LAKE_DIR: path.join(tmpDir, 'lake') };
    const hfDetail = loadHyperForestDetail({}, { env });
    const polyDetail = loadPolyKitDetail({}, { env });

    const btcCoin = hfDetail.coins.find((c) => c.symbol === 'BTC');
    const hypeCoin = hfDetail.coins.find((c) => c.symbol === 'HYPE');
    assert.equal(btcCoin.vetoShort, 'CARRY_OK');
    assert.equal(hypeCoin.binance, null);
    assert.equal(polyDetail.activeOpenTrades, 3);
    assert.equal(polyDetail.shadowOpenTrades, 5);
    assert.equal(polyDetail.activeOpenMtmUsd, 1.25);

    const nowMs = Date.UTC(2026, 11, 17, 10, 33, 45);
    const state = {
      nowMs,
      isLive: false,
      killAllActive: false,
      nodes: [
        { nodeId: 'node1-local', exportedAtMs: nowMs - 10_000, ageLevel: 'OK', gitHeadSha: '9a00d45f' },
        { nodeId: 'thong', exportedAtMs: nowMs - 15_000, ageLevel: 'OK', gitHeadSha: '3e75c6a6' },
      ],
      poly: { resolvedN: 3, brier: 0.18, avgClvBps: 12.5, p0Count: 0 },
      hyperforest: { roundTrips: 33, unwindPct: 1.1, p0Count: 0 },
      cashclaw: { frozenPaperLab: true },
      dossier: {
        generatedAtMs: nowMs - 5_000,
        nodeSummaries: [
          { nodeId: 'node1-local', gitHeadSha: '9a00d45f' },
          { nodeId: 'thong', gitHeadSha: '3e75c6a6' },
        ],
        fastTrackBugsP0: [
          { kit: 'hyperforestkit', nodeId: 'node1-local', eventType: 'EXECUTION_FAULT', instrument: 'HYPE', strategyArm: 'lead_lag_maker', metrics: { pnlUsd: -0.12, residual: 0.002 } },
        ],
        statDriftClusters: [],
      },
    };

    const tape = buildSeverityTape(state, { polyDetail, hfDetail, ccDetail: {} }, { filterMode: 'exc' });
    const p0Row = tape.rows.find((r) => r.sev.includes('[P0]'));
    assert.equal(p0Row.src, 'HF/node1');
    assert.equal(p0Row.ev, 'HYPE lead_lag_maker');
    assert.ok(p0Row.msg.includes('EXECUTION_FAULT pnl=-0.12 r=0.0020'));

    const rendered = stripAnsi(renderAdminHighQuantCanvas(state, { cols: 120, rows: 36, lang: 'en', liveCtx: { polyDetail, hfDetail, ccDetail: { equityUsd: 10000, mtmDdPct: 0.4, positions: [] } }, env }));
    assert.ok(rendered.includes('CLEAR (ARMED)'), 'healthy breaker must show CLEAR (ARMED)');
    assert.ok(rendered.includes('SHA DRIFT'), 'differing node SHAs must show SHA DRIFT');
    assert.ok(rendered.includes('[FLEET]') && rendered.includes('[LOCAL]'), 'Zone 1 must include [FLEET] and [LOCAL] tags');
    assert.ok(rendered.includes('CARRY_OK'), 'Zone 1 must show CARRY_OK');
    assert.ok(rendered.includes('SOL'), '5th symbol SOL must not be clipped at 120x36');
    assert.ok(rendered.includes('3a/5s'), 'Zone 1 must render activeOpenTrades/shadowOpenTrades');
    const timeStr = new Date(nowMs).toTimeString().slice(0, 8);
    assert.ok(rendered.includes(timeStr), `Header must not clip timestamp ${timeStr} at 120 cols`);

    const haltedRendered = stripAnsi(renderAdminHighQuantCanvas({ ...state, killAllActive: true }, { cols: 120, rows: 36, lang: 'en', liveCtx: { polyDetail, hfDetail, ccDetail: {} }, env }));
    assert.ok(haltedRendered.includes('TRIPPED (HALTED)'), 'active kill switch must show TRIPPED (HALTED)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
