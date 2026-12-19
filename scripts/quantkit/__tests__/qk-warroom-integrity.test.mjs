/**
 * qk-warroom-integrity.test.mjs — Unit tests for Stream A (P0-1, P0-3, P1-5, P2-7).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { normalizeFleetTelemetry } from '../fleet-telemetry-normalizer.mjs';
import { buildResearchDossier, renderDigestMarkdown } from '../fleet-dossier-builder.mjs';
import { loadCanvasState } from '../qk-tui-data.mjs';
import { loadHyperForestDetail, loadPolyKitDetail } from '../qk-tui-kit-data.mjs';
import { buildSeverityTape } from '../qk-tui-command.mjs';
import { buildDoctrineLessons, buildWarRoomModel } from '../qk-tui-doctrine.mjs';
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

test('P0-1: unwind ratio raw 2.005% (8/399) breaches 2% gate; raw ratio used for threshold, rounded kept for display', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-p01c-'));
  try {
    const nodeDir = path.join(tmpDir, 'nodes', 'node3');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'manifest.json'), JSON.stringify({ nodeId: 'node3', gitHeadSha: 'abc1234', exportedAtMs: Date.now() }));

    // 8 emergency unwinds out of 399 records -> raw 2.0050...% breaches 2%, but toFixed(4) == 2.00%
    const records = [];
    for (let i = 1; i <= 8; i++) {
      records.push({ seq: i, ts_ms: 1700000000000 + i * 1000, symbol: 'ETH', signal_type: 'lead_lag_maker', emergency_unwind: true, delta_alert: false, double_entry_residual: 0, residual_delta: 0, net_pnl_usd: -0.5 });
    }
    for (let i = 9; i <= 399; i++) {
      records.push({ seq: i, ts_ms: 1700000000000 + i * 1000, symbol: 'BTC', signal_type: 'funding_carry', action: 'CLOSE', is_round_trip: true, status: 'FILLED', net_pnl_usd: -0.05 });
    }
    fs.writeFileSync(path.join(nodeDir, 'hf-shadow-records.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const norm = normalizeFleetTelemetry({ lakeDir: tmpDir });
    const hf = norm.nodeSummaries[0]?.hf ?? {};
    const rawRatio = hf.emergencyUnwinds / hf.totalRecords;
    assert.equal(hf.emergencyUnwinds, 8);
    assert.equal(hf.totalRecords, 399);
    assert.ok(rawRatio > 0.02, `raw ratio ${rawRatio.toFixed(6)} must exceed 2%`);
    assert.equal(Number(rawRatio.toFixed(4)), 0.0201, 'rounded to 4dp is 0.0201 (display only)');
    assert.ok(hf.emergencyUnwindRatio > 0.02, `raw ratio field ${hf.emergencyUnwindRatio} must exceed 2% for threshold comparison`);
    assert.equal(hf.emergencyUnwindRatioRounded, 0.0201, 'rounded field preserved for display');

    const { dossier } = buildResearchDossier({ events: norm.events, nodeSummaries: norm.nodeSummaries });
    const types = dossier.fastTrackBugsP0.map((b) => b.eventType);
    assert.ok(types.includes('UNWIND_RATIO_BREACH'), 'raw 2.01% unwind ratio must emit UNWIND_RATIO_BREACH BUG_P0');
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

function createPolyDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE paper_trades_v3 (
      id TEXT PRIMARY KEY,
      market_id TEXT,
      strategy TEXT,
      side TEXT,
      mode TEXT,
      entry_price REAL,
      est_prob REAL,
      size_usd REAL,
      pnl REAL,
      resolved_outcome TEXT,
      clv_bps REAL,
      closed_at INTEGER,
      created_at INTEGER,
      status TEXT
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO paper_trades_v3
      (id, market_id, strategy, side, mode, entry_price, est_prob, size_usd, pnl, resolved_outcome, clv_bps, closed_at, created_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'closed')
  `);
  for (const r of rows) {
    stmt.run(
      r.id, r.market_id, r.strategy || 'sniper', r.side || 'NO', r.mode || 'active',
      r.entry_price ?? 0.5, r.est_prob ?? null, r.size_usd ?? 10, r.pnl ?? 1,
      r.resolved_outcome ?? null, r.clv_bps ?? null, r.closed_at ?? 1700000000000, r.created_at ?? 1700000000000,
    );
  }
  db.close();
}

test('Fleet PolyKit dedup across nodes (3 + 1 -> 3), brierN, nearMissClusters symbol, Zone 3 active-first [ACT]/[SH], and HF open_pairs -> IN_POS', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-stream1-'));
  try {
    const lakeDir = path.join(tmpDir, 'lake');
    const node1Dir = path.join(lakeDir, 'nodes', 'node1-local');
    const node2Dir = path.join(lakeDir, 'nodes', 'thong');
    fs.mkdirSync(node1Dir, { recursive: true });
    fs.mkdirSync(node2Dir, { recursive: true });

    const nowMs = Date.now();
    fs.writeFileSync(path.join(node1Dir, 'manifest.json'), JSON.stringify({ nodeId: 'node1-local', gitHeadSha: 'aaa1111', exportedAtMs: nowMs }));
    fs.writeFileSync(path.join(node2Dir, 'manifest.json'), JSON.stringify({ nodeId: 'thong', gitHeadSha: 'bbb2222', exportedAtMs: nowMs }));

    // Shared market_id=0x02b671...0900 (side=NO) traded on both node1-local and thong
    createPolyDb(path.join(node1Dir, 'paper-trades.db'), [
      { id: 't1', market_id: '0x02b6710000000900', side: 'NO', mode: 'active', pnl: 2.5, est_prob: 0.243, resolved_outcome: 'NO', clv_bps: 30, closed_at: 1700000001000 },
      { id: 't2', market_id: '0xaaaa000000000001', side: 'YES', mode: 'active', pnl: -1.0, est_prob: null, resolved_outcome: null, clv_bps: 10, closed_at: 1700000002000 },
      { id: 't3', market_id: '0xbbbb000000000002', side: 'NO', mode: 'active', pnl: 1.5, est_prob: null, resolved_outcome: null, clv_bps: 20, closed_at: 1700000003000 },
    ]);
    createPolyDb(path.join(node2Dir, 'paper-trades.db'), [
      { id: 't4', market_id: '0x02b6710000000900', side: 'NO', mode: 'active', pnl: 2.5, est_prob: 0.243, resolved_outcome: 'NO', clv_bps: 30, closed_at: 1700000005000 },
    ]);

    // HF near-miss on HYPE
    fs.writeFileSync(
      path.join(node1Dir, 'hf-shadow-state.json'),
      JSON.stringify({
        heartbeat_ts_ms: nowMs,
        max_observed_edge_bps_by_symbol: { HYPE: 12.4 },
        last_veto_reason_by_symbol: { HYPE: 'lead_lag:THIN_BOOK (-2.0bps)' },
      }),
    );

    const norm = normalizeFleetTelemetry({ lakeDir });
    const { dossier } = buildResearchDossier({ events: norm.events, nodeSummaries: norm.nodeSummaries, lakeDir });

    // 1. Fleet PolyKit dedup: 3 + 1 -> 3 unique
    assert.equal(dossier.fleetPolySummary.uniqueResolvedN, 3);
    assert.equal(dossier.fleetPolySummary.rawResolvedN, 4);
    assert.equal(dossier.fleetPolySummary.wins, 2);
    assert.equal(dossier.fleetPolySummary.realizedPnlUsd, 3);
    assert.equal(dossier.fleetPolySummary.brierN, 1);
    assert.equal(dossier.fleetPolySummary.brier, Number((0.243 ** 2).toFixed(4)));
    assert.equal(dossier.fleetPolySummary.avgClvBps, 20);

    const digestMd = renderDigestMarkdown(dossier, { control: null, canaries: [] });
    assert.ok(digestMd.includes('uniqueResolvedN=3 (raw=4)'), 'digest markdown must include deduped Fleet PolyKit line');

    const env = { ...process.env, NO_COLOR: '1', QUANTKIT_FLEET_LAKE_DIR: lakeDir, QUANTKIT_STATE_DIR: path.join(tmpDir, 'qk-state') };
    const canvasState = loadCanvasState({ env, nowMs });
    assert.equal(canvasState.poly.resolvedN, 3, 'loadCanvasState must prefer fleetPolySummary.uniqueResolvedN');
    assert.equal(canvasState.poly.rawResolvedN, 4);
    assert.equal(canvasState.poly.brierN, 1);

    // 2. nearMissClusters preserves symbol/instrument = HYPE
    const hypeMiss = dossier.nearMissClusters.find((m) => m.eventType === 'HIGH_EDGE_VETO');
    assert.ok(hypeMiss, 'expected HIGH_EDGE_VETO near-miss cluster');
    assert.equal(hypeMiss.symbol, 'HYPE');
    assert.equal(hypeMiss.instrument, 'HYPE');

    // 3. Zone 3 POLY/open: active FIRST + [ACT] / [SH] labels
    const tape = buildSeverityTape(
      { ...canvasState, dossier },
      {
        polyDetail: {
          blotter: {
            openTrades: [
              { id: 'sh-1', mode: 'shadow', side: 'YES', market: 'Shadow Market A', sizeUsd: 5, entryPrice: 0.4, mtmUsd: 0.1 },
              { id: 'act-1', mode: 'active', side: 'NO', market: 'Active Market B', sizeUsd: 10, entryPrice: 0.6, mtmUsd: 0.5 },
              { id: 'sh-2', mode: 'shadow', side: 'NO', market: 'Shadow Market C', sizeUsd: 5, entryPrice: 0.5, mtmUsd: -0.2 },
            ],
            recentClosed: [],
          },
        },
        hfDetail: { records: { tail: [] } },
        ccDetail: {},
      },
      { filterMode: 'exc' },
    );

    const missRow = tape.rows.find((r) => r.sev.includes('[MISS]'));
    assert.equal(missRow.src, 'HF/HYPE', 'near-miss tape row must render HF/HYPE instead of HF/pair');

    const polyOpenRows = tape.rows.filter((r) => r.src === 'POLY/act' || r.src === 'POLY/sh');
    assert.equal(polyOpenRows.length, 3);
    assert.equal(polyOpenRows[0].src, 'POLY/act', 'active trade must sort first before shadow trades');
    assert.ok(polyOpenRows[0].ev.startsWith('[ACT] NO '), `expected [ACT] prefix, got ${polyOpenRows[0].ev}`);
    assert.equal(polyOpenRows[1].src, 'POLY/sh');
    assert.ok(polyOpenRows[1].ev.startsWith('[SH] YES '), `expected [SH] prefix, got ${polyOpenRows[1].ev}`);

    // 4. HF open_pairs -> IN_POS instead of PASS
    const hfRepo = path.join(tmpDir, 'hf-repo');
    fs.mkdirSync(path.join(hfRepo, 'data', 'cross_venue_shadow'), { recursive: true });
    fs.writeFileSync(
      path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_state.json'),
      JSON.stringify({
        heartbeat_ts_ms: nowMs,
        open_pairs: { ARB: { symbol: 'ARB', mtm_usd: 0.02 } },
        fresh_quotes_by_venue_symbol: {
          ARB: { binance: true, bybit: true, hyperliquid: true },
          BTC: { binance: true, bybit: true, hyperliquid: true },
        },
        last_veto_reason_by_symbol: {},
        max_observed_edge_bps_by_symbol: { ARB: 6.1, BTC: 2.0 },
      }),
    );
    const hfDetail = loadHyperForestDetail({}, { env: { ...env, HYPERFOREST_REPO_ROOT: hfRepo }, nowMs });
    const arbCoin = hfDetail.coins.find((c) => c.symbol === 'ARB');
    const btcCoin = hfDetail.coins.find((c) => c.symbol === 'BTC');
    assert.equal(arbCoin.vetoShort, 'IN_POS', 'open_pairs symbol with no veto must map to IN_POS');
    assert.equal(btcCoin.vetoShort, 'PASS', 'non-open symbol with no veto must remain PASS');

    const rendered = stripAnsi(renderAdminHighQuantCanvas(canvasState, { cols: 120, rows: 36, lang: 'en', liveCtx: { polyDetail: {}, hfDetail, ccDetail: {} }, env }));
    assert.ok(rendered.includes('N=3/30'), 'Zone 1 must render deduped N=3/30');
    assert.ok(rendered.includes('B:0.059(1)'), 'Zone 1 must render Brier with brierN');
    assert.ok(rendered.includes('IN_POS'), 'Zone 1 must render IN_POS for open_pairs symbol');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('War Room doctrine: driftCount > 0 renders NEED_REVIEW (not ACTIVE) and topVeto excludes IN_POS and CARRY_OK', () => {
  const nowMs = Date.UTC(2026, 11, 17, 10, 33, 45);
  const state = {
    nowMs,
    isLive: false,
    killAllActive: false,
    nodes: [{ nodeId: 'node1-local', exportedAtMs: nowMs - 5_000, ageLevel: 'OK', gitHeadSha: 'aaa1111' }],
    poly: { resolvedN: 35, brier: 0.18, avgClvBps: 25, p0Count: 0 },
    hyperforest: { roundTrips: 55, unwindPct: 0.5, p0Count: 0 },
    cashclaw: { frozenPaperLab: true },
    dossier: {
      generatedAtMs: nowMs - 5_000,
      fastTrackBugsP0: [],
      statDriftClusters: [
        { kit: 'polykit', strategyArm: 'sniper', resolvedN: 35, ci95Upper: -0.02 },
      ],
    },
  };

  const liveCtxNoVeto = {
    polyDetail: { trackedMarkets: 10, openTrades: 1 },
    hfDetail: {
      coins: [
        { symbol: 'ARB', vetoShort: 'IN_POS', netEdgeBps: 4.5 },
        { symbol: 'BTC', vetoShort: 'CARRY_OK', netEdgeBps: 3.2 },
        { symbol: 'SOL', vetoShort: 'PASS', netEdgeBps: 1.0 },
      ],
    },
    ccDetail: {},
  };

  const model = buildWarRoomModel(state, liveCtxNoVeto, null, 'en');
  assert.ok(model.agents.quantEng.includes('NEED_REVIEW'), `expected NEED_REVIEW, got ${model.agents.quantEng}`);
  assert.ok(!model.agents.quantEng.includes('ACTIVE'), `must not show ACTIVE, got ${model.agents.quantEng}`);
  assert.equal(model.agents.quantEng, 'NEED_REVIEW (1 drift · manual)');

  const vetoLessonNone = model.lessons.find((l) => l.event.startsWith('HF '));
  assert.equal(vetoLessonNone, undefined, 'IN_POS, CARRY_OK, and PASS must not be selected as topVeto');

  const lessonsWithRealVeto = buildDoctrineLessons(
    state,
    {
      hfDetail: {
        coins: [
          { symbol: 'ARB', vetoShort: 'IN_POS', netEdgeBps: 4.5 },
          { symbol: 'BTC', vetoShort: 'CARRY_OK', netEdgeBps: 3.2 },
          { symbol: 'HYPE', vetoShort: 'THIN_BOOK', netEdgeBps: -2.0 },
        ],
      },
    },
    { poly: { ready: true, resolvedN: 35 }, hf: { ready: true, roundTrips: 55 } },
    'en',
  );
  const vetoLesson = lessonsWithRealVeto.find((l) => l.event.startsWith('HF '));
  assert.ok(vetoLesson, 'real veto (THIN_BOOK) must still be selected as topVeto');
  assert.ok(vetoLesson.event.includes('HF HYPE: THIN_BOOK'), `expected HYPE THIN_BOOK, got ${vetoLesson.event}`);
});
