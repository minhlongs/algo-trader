import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildBlotterRows,
  classifyClosedOutcome,
  formatClosedPnl,
  renderClosedBadge,
  renderOpenBadge,
} from '../qk-tui-blotter.mjs';
import { getPalette, readRuntimeWatermark } from '../qk-tui-bento.mjs';
import { computeTuiBuildFingerprint, parseRestoredTuiState, resolveReloadCommand } from '../qk-tui.mjs';
import { buildCommanderVerdict, buildDataTrustBadges, buildSeverityTape, filterActiveDriftClusters } from '../qk-tui-command.mjs';
import { deriveUnitPosture } from '../qk-tui-doctrine.mjs';
import { createLiveTracker } from '../qk-tui-live.mjs';
import { renderPolyHighQuantCanvas } from '../qk-tui-quant-admin.mjs';
import { renderCashClawHighQuantCanvas, renderHyperForestHighQuantCanvas } from '../qk-tui-quant-kits.mjs';
import { renderWarRoomCanvas } from '../qk-tui-war-room.mjs';
import { loadHyperForestDetail, loadPolyKitDetail } from '../qk-tui-kit-data.mjs';

const QUANTKIT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('open pulse badge toggles ● OPEN <-> ○ OPEN without ANSI blink (\\x1b[5m), and closed badges enforce WIN green / LOSS red / FLAT gray', () => {
  const colorPal = getPalette({ FORCE_COLOR: '1', NO_COLOR: '' });
  const monoPal = getPalette({ NO_COLOR: '1' });

  const openOn = renderOpenBadge(true, colorPal, false);
  const openOff = renderOpenBadge(false, colorPal, false);
  assert.ok(openOn.includes('● OPEN'));
  assert.ok(openOff.includes('○ OPEN'));
  assert.equal(openOn.includes('\x1b[5m'), false, 'must never emit ANSI SGR 5 blink');
  assert.equal(openOff.includes('\x1b[5m'), false);

  const liveOn = renderOpenBadge(true, colorPal, true);
  assert.ok(liveOn.includes('● LIVE'));

  assert.equal(classifyClosedOutcome(1.25), 'WIN');
  assert.equal(classifyClosedOutcome(-0.0419), 'LOSS');
  assert.equal(classifyClosedOutcome(0), 'FLAT');

  const winBadge = renderClosedBadge(6.4, colorPal);
  const lossBadge = renderClosedBadge(-0.0419, colorPal);
  const flatBadge = renderClosedBadge(0, colorPal);
  assert.ok(winBadge.includes('[WIN]') && winBadge.includes(colorPal.green));
  assert.ok(lossBadge.includes('[LOSS]') && lossBadge.includes(colorPal.red));
  assert.ok(flatBadge.includes('[FLAT]') && flatBadge.includes(colorPal.muted));

  // Colorblind & NO_COLOR=1 glyph safety
  assert.ok(formatClosedPnl(6.4, monoPal, 2).includes('▲ +$6.40'));
  assert.ok(formatClosedPnl(-4.85, monoPal, 2).includes('▼ -$4.85'));
  assert.ok(formatClosedPnl(0, monoPal, 2).includes('· $0.00'));
});

test('buildSeverityTape regression: HF losing close renders [LOSS] red (never green [RT+]) and OPEN orders pulse', () => {
  const pal = getPalette({ FORCE_COLOR: '1', NO_COLOR: '' });
  const tapeOn = buildSeverityTape(
    { nowMs: 2000, dossier: {} },
    {
      live: { pulseOn: true },
      hfDetail: {
        openPairs: { btc1: { symbol: 'BTC', mtm_usd: 0.12 } },
        records: {
          tail: [
            { symbol: 'SOL', action: 'CLOSE', is_round_trip: true, net_pnl_usd: -0.0419, double_entry_residual: 0 },
            { symbol: 'BTC', action: 'CLOSE', is_round_trip: true, net_pnl_usd: 0.2569, double_entry_residual: 0 },
          ],
        },
      },
    },
    { filterMode: 'exc', pal },
  );

  const solRow = tapeOn.rows.find((r) => r.src === 'HF/SOL');
  const btcClose = tapeOn.rows.find((r) => r.src === 'HF/BTC' && r.ev.includes('CLOSE'));
  const btcOpen = tapeOn.rows.find((r) => r.src === 'HF/BTC' && r.ev.includes('OPEN'));

  assert.ok(solRow?.sev.includes('[LOSS]') && solRow.sev.includes(pal.red), 'losing HF close must be red [LOSS]');
  assert.equal(solRow?.sev.includes('[RT+]'), false);
  assert.ok(btcClose?.sev.includes('[WIN]') && btcClose.sev.includes(pal.green));
  assert.ok(btcOpen?.sev.includes('● OPEN'));
});

test('createLiveTracker syncs pulseOn to wall-clock 1Hz and flashes changed orders for 3 seconds', () => {
  const tracker = createLiveTracker();
  const basePoly = { wsMessages: 100, blotter: { openTrades: [{ id: 't1' }], recentClosed: [] } };
  const s1 = tracker.sample({ polyDetail: basePoly, nowMs: 10_000 });
  assert.equal(s1.pulseOn, true);
  assert.ok(s1.pulse.includes('● LIVE 1s'));
  assert.equal(s1.flashIds.size, 0, 'bootstrap sample must not flash existing orders');

  // Same second keypress redraw stays in same phase (no jitter)
  const s1b = tracker.sample({ polyDetail: basePoly, nowMs: 10_400 });
  assert.equal(s1b.pulseOn, true);

  // Next second flips phase and flashes newly arrived t2
  const s2 = tracker.sample({
    polyDetail: { wsMessages: 110, blotter: { openTrades: [{ id: 't1' }, { id: 't2' }], recentClosed: [] } },
    nowMs: 11_000,
  });
  assert.equal(s2.pulseOn, false);
  assert.ok(s2.pulse.includes('○ LIVE 1s'));
  assert.equal(s2.flashIds.has('t2'), true);

  // After 3s expiry, flash clears
  const s3 = tracker.sample({
    polyDetail: { wsMessages: 120, blotter: { openTrades: [{ id: 't1' }, { id: 't2' }], recentClosed: [] } },
    nowMs: 14_500,
  });
  assert.equal(s3.flashIds.has('t2'), false);
});

test('PolyKit 85 open trades fits rows=36 with overflow summary, HF/CC/WarRoom render pulse, and kit-data has 0 SQLite imports', () => {
  const openTrades = Array.from({ length: 85 }, (_, i) => ({
    id: `t${i}`, market: `btc-market-${i}`, side: i % 2 === 0 ? 'YES' : 'NO',
    sizeUsd: 25, entryPrice: 0.45, mtmUsd: i % 3 === 0 ? 2.5 : -1.1, createdAtMs: 1700000000000 - i * 60_000,
  }));
  const recentClosed = [
    { id: 'c1', market: 'eth-4k-dec', side: 'NO', sizeUsd: 20, entryPrice: 0.58, pnlUsd: 6.4, closedAtMs: 1700000000000 },
    { id: 'c2', market: 'xrp-3usd-dec', side: 'YES', sizeUsd: 15, entryPrice: 0.49, pnlUsd: -4.85, closedAtMs: 1699999000000 },
  ];

  const env = { NO_COLOR: '1' };
  const polyFrame = renderPolyHighQuantCanvas(
    { nowMs: 1700000060000, poly: { resolvedN: 69, realizedPnlUsd: -169.62, brier: 0.172, avgClvBps: -95.2, p0Count: 0 } },
    { openTrades: 85, trackedMarkets: 88, blotter: { openCount: 85, openTotalMtmUsd: 14.25, openTrades, recentClosed } },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env, orderFilter: 'all' },
  );
  assert.equal(polyFrame.split('\n').length, 36, 'PolyKit frame with 85 open trades must fit strictly within rows=36');
  assert.ok(polyFrame.includes('● OPEN'));
  assert.ok(polyFrame.includes('more OPEN'));
  assert.ok(polyFrame.includes('[WIN]') && polyFrame.includes('[LOSS]'));
  assert.equal(polyFrame.includes('\x1b[5m'), false);

  const hfFrame = renderHyperForestHighQuantCanvas(
    { nowMs: 1700000060000, hyperforest: { roundTrips: 7, p0Count: 0 } },
    { openPairs: { p1: { symbol: 'BTC', mtm_usd: 0.15 } }, records: { tail: [{ symbol: 'SOL', action: 'CLOSE', net_pnl_usd: -0.05 }] } },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: false, pulse: '○ LIVE 1s', series: {} } }, env },
  );
  assert.ok(hfFrame.includes('○ OPEN') && hfFrame.includes('[LOSS]'));

  const ccFrame = renderCashClawHighQuantCanvas(
    { nowMs: 1700000060000 },
    { equityUsd: 60000, openMtmUsd: 12.5, positions: [{ id: 'p1', symbol: 'BTC/USDT', side: 'LONG', qty: 0.1, entryPrice: 90000, stopPrice: 88000, openedAtMs: 1700000000000 }], recentClosed: [] },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env },
  );
  assert.ok(ccFrame.includes('● OPEN') && ccFrame.includes('0 recent closed'));

  const wrFrame = renderWarRoomCanvas(
    { nowMs: 1700000060000, dossier: { fastTrackBugsP0: [] }, poly: { resolvedN: 69, p0Count: 0 }, hyperforest: { roundTrips: 7, p0Count: 0 } },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} }, polyDetail: { openTrades: 85, daemonUpdatedAtMs: 1700000055000 } }, env },
  );
  assert.ok(wrFrame.includes('●') && wrFrame.includes('[v: WAR-ROOM]'));

  // Zero-lock SQLite guarantee in 1Hz TUI data loader + poly-blotter.json read
  const kitDataSrc = fs.readFileSync(path.join(QUANTKIT_DIR, 'qk-tui-kit-data.mjs'), 'utf8');
  assert.equal(/from\s+['"][^'"]*sqlite|require\([^)]*sqlite|DatabaseSync/i.test(kitDataSrc), false, 'qk-tui-kit-data.mjs must never import or open SQLite');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-blotter-state-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'poly-blotter.json'), JSON.stringify({ openCount: 2, openTotalMtmUsd: 3.5, openTrades: openTrades.slice(0, 2), recentClosed }));
    const loaded = loadPolyKitDetail({}, { env: { ...process.env, POLYKIT_STATE_DIR: tmpDir } });
    assert.equal(loaded.blotter.openCount, 2);
    assert.equal(loaded.blotter.openTrades.length, 2);
    assert.equal(loaded.blotter.recentClosed.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('null-safety on malformed blotter entries, HF tail close-only filter, CC closed PnL glyphs, and flash ANSI reset', () => {
  const colorPal = getPalette({ FORCE_COLOR: '1', NO_COLOR: '' });
  const blotter = buildBlotterRows({
    openRows: [null, undefined, 'bad', { id: 'o1', market: 'btc-up', side: 'YES', sizeUsd: 10, entryPrice: 0.5, mtmUsd: 1.2 }],
    closedRows: [null, { id: 'c1', market: 'eth-down', side: 'NO', sizeUsd: 10, entryPrice: 0.4, pnlUsd: -2.5 }],
    flashIds: new Set(['o1', 'c1']),
    pal: colorPal,
  });
  assert.equal(blotter.rows.filter((r) => r.mkt.includes('btc-up')).length, 1);
  const oRow = blotter.rows.find((r) => r.mkt.includes('btc-up'));
  const cRow = blotter.rows.find((r) => r.mkt.includes('eth-down'));
  assert.ok(oRow.mkt.endsWith(colorPal.reset), 'flashed open mkt cell must reset ANSI bg');
  assert.ok(cRow.mkt.endsWith(colorPal.reset), 'flashed closed mkt cell must reset ANSI bg');

  // PolyKit renderer survives malformed null entries inside blotter arrays
  const safePoly = renderPolyHighQuantCanvas(
    { nowMs: 1700000060000, poly: { resolvedN: 69, p0Count: 0 } },
    { openTrades: 1, blotter: { openCount: 1, openTrades: [null, { id: 'o1', market: 'btc-up', side: 'YES', sizeUsd: 10, entryPrice: 0.5, mtmUsd: 1.0 }], recentClosed: [null] } },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env: { NO_COLOR: '1' } },
  );
  assert.equal(safePoly.split('\n').length, 36);

  // HF execution tape excludes OPEN log rows from closed list
  const hfOnlyOpenTail = renderHyperForestHighQuantCanvas(
    { nowMs: 1700000060000, hyperforest: { roundTrips: 0, p0Count: 0 } },
    { openPairs: {}, records: { tail: [{ symbol: 'ETH', action: 'OPEN', is_round_trip: false, net_pnl_usd: 0 }] } },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env: { NO_COLOR: '1' } },
  );
  assert.equal(hfOnlyOpenTail.includes('[FLAT]'), false, 'HF OPEN log row must not be classified as closed [FLAT]');

  // CashClaw closed rows render 3-state PnL arrows
  const ccClosedFrame = renderCashClawHighQuantCanvas(
    { nowMs: 1700000060000 },
    {
      equityUsd: 60000, openMtmUsd: 0, positions: [],
      recentClosed: [
        { id: 'w1', symbol: 'ETH/USDT', side: 'LONG', qty: 1, exitPrice: 3000, pnlUsd: 42.5, closedAtMs: 1700000000000 },
        { id: 'l1', symbol: 'SOL/USDT', side: 'SHORT', qty: 2, exitPrice: 150, pnlUsd: -18.2, closedAtMs: 1700000000000 },
      ],
    },
    { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env: { NO_COLOR: '1' } },
  );
  assert.ok(ccClosedFrame.includes('▲ +$42.50'), 'CC winning close must use ▲ glyph');
  assert.ok(ccClosedFrame.includes('▼ -$18.20'), 'CC losing close must use ▼ glyph');
});

test('live maker-only daemon ignores stale legacy poly-next-input.json and filters >24h quant-linter.jsonl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-tui-legacy-parity-'));
  const stateDir = path.join(dir, 'state');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const nowMs = 1797400000000;
  try {
    fs.writeFileSync(path.join(stateDir, 'quant-daemon.json'), JSON.stringify({
      pid: 87913,
      mode: 'maker-only-daemon',
      runtimeVersion: '3.3.10',
      trackedMarkets: 40,
      openTrades: 7,
      openMtmUsd: 26.4,
      bankrollUsd: 1000,
      updatedAtMs: nowMs - 10_000,
    }));
    fs.writeFileSync(path.join(dataDir, 'poly-next-input.json'), JSON.stringify({
      updatedAtMs: nowMs - 48 * 3_600_000,
      sessionSeq: 3582,
      lastMode: 'deep-tournament',
      recommendedNextMode: 'watch',
      consecutiveZeroTradeTurns: 6,
      skipMarkets: { m1: { expiresAt: nowMs - 1000 }, m2: { expiresAt: nowMs + 60_000 } },
    }));
    fs.writeFileSync(path.join(stateDir, 'quant-linter.jsonl'), [
      JSON.stringify({ tsMs: nowMs - 36 * 3_600_000, severity: 'ADVISORY', code: 'L3_STALE_OLD', message: 'old advisory' }),
      JSON.stringify({ tsMs: nowMs - 2 * 3_600_000, severity: 'WARN', code: 'L1_FRESH_WARN', message: 'recent warning' }),
    ].join('\n') + '\n');

    const env = { HOME: dir, POLYKIT_STATE_DIR: stateDir, QUANTKIT_FLEET_LAKE_DIR: path.join(dir, 'lake'), NO_COLOR: '1' };
    const detail = loadPolyKitDetail({ poly: { realizedPnlUsd: 0 } }, { repoRoot: dir, env, nowMs, lang: 'bi' });
    assert.equal(detail.sessionSeq, null, 'live maker-only daemon must ignore legacy poly-next-input sessionSeq');
    assert.equal(detail.skipTotal, 0, 'live maker-only daemon must ignore stale legacy skipMarkets');
    assert.equal(detail.skipActive, 0);
    assert.equal(detail.linterTail.length, 1, 'linter tail must filter out >24h stale advisories');
    assert.equal(detail.linterTail[0].code, 'L1_FRESH_WARN');

    const frame = renderPolyHighQuantCanvas(
      { nowMs, poly: { resolvedN: 0, p0Count: 0, realizedPnlUsd: 0 } },
      detail,
      { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env },
    );
    assert.ok(frame.includes('maker-only-daemon │ v3.3.10 │ MTM +$26.40'), 'ENGINE line must render daemon SSOT');
    assert.equal(frame.includes('#3582'), false, 'stale legacy sessionSeq must never override daemon ENGINE line');

    // Legacy fallback: when daemon is not maker-only and nextInput is fresh (<24h), preserve #seq rendering
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-tui-legacy-fresh-'));
    const legacyState = path.join(legacyDir, 'state');
    const legacyData = path.join(legacyDir, 'data');
    fs.mkdirSync(legacyState, { recursive: true });
    fs.mkdirSync(legacyData, { recursive: true });
    try {
      fs.writeFileSync(path.join(legacyState, 'quant-daemon.json'), JSON.stringify({
        pid: 4242,
        mode: 'paper-daemon',
        updatedAtMs: nowMs - 5_000,
      }));
      fs.writeFileSync(path.join(legacyData, 'poly-next-input.json'), JSON.stringify({
        updatedAtMs: nowMs - 60_000,
        sessionSeq: 19,
        lastMode: 'scan',
        recommendedNextMode: 'hold',
      }));
      const legacyEnv = { HOME: legacyDir, POLYKIT_STATE_DIR: legacyState, QUANTKIT_FLEET_LAKE_DIR: path.join(legacyDir, 'lake'), NO_COLOR: '1' };
      const legacyDetail = loadPolyKitDetail({ poly: { realizedPnlUsd: 0 } }, { repoRoot: legacyDir, env: legacyEnv, nowMs, lang: 'bi' });
      assert.equal(legacyDetail.sessionSeq, 19);
      const legacyFrame = renderPolyHighQuantCanvas(
        { nowMs, poly: { resolvedN: 0, p0Count: 0, realizedPnlUsd: 0 } },
        legacyDetail,
        { cols: 120, rows: 36, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env: legacyEnv },
      );
      assert.ok(legacyFrame.includes('#19 scan→hold'));
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TUI auto-reload fingerprint tracks current symlink + sibling mjs, restores UI state safely, and resolves ota-current reload target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-tui-autoreload-'));
  const stateDir = path.join(dir, 'qk-state');
  const rel1 = path.join(stateDir, 'releases', '1.4.1-aaa', 'scripts', 'quantkit');
  const rel2 = path.join(stateDir, 'releases', '1.4.2-bbb', 'scripts', 'quantkit');
  fs.mkdirSync(rel1, { recursive: true });
  fs.mkdirSync(rel2, { recursive: true });
  fs.writeFileSync(path.join(rel1, 'qk.mjs'), '// v1\n');
  fs.writeFileSync(path.join(rel1, 'qk-tui-war-room.mjs'), '// wr1\n');
  fs.writeFileSync(path.join(rel2, 'qk.mjs'), '// v2\n');
  fs.writeFileSync(path.join(stateDir, 'releases', '1.4.2-bbb', 'VERSION'), '1.4.2-bbb\n');
  fs.symlinkSync(path.join(stateDir, 'releases', '1.4.1-aaa'), path.join(stateDir, 'current'), 'dir');

  try {
    const env = { HOME: dir, QUANTKIT_STATE_DIR: stateDir };
    const fp1 = computeTuiBuildFingerprint({ qkScriptPath: path.join(rel1, 'qk.mjs'), env });
    // Swap current symlink -> fingerprint MUST change immediately
    fs.unlinkSync(path.join(stateDir, 'current'));
    fs.symlinkSync(path.join(stateDir, 'releases', '1.4.2-bbb'), path.join(stateDir, 'current'), 'dir');
    const fp2 = computeTuiBuildFingerprint({ qkScriptPath: path.join(rel1, 'qk.mjs'), env });
    assert.notEqual(fp1, fp2, 'OTA current symlink swap must change TUI build fingerprint');

    // resolveReloadCommand must point to current/scripts/quantkit/qk.mjs (not old release path)
    const reloadCmd = resolveReloadCommand({
      qkScriptPath: path.join(rel1, 'qk.mjs'),
      argv: ['node', path.join(rel1, 'qk.mjs'), 'canvas', '--mode', 'war-room'],
      env,
    });
    assert.equal(reloadCmd.args[1], path.join(stateDir, 'current', 'scripts', 'quantkit', 'qk.mjs'));
    assert.deepEqual(reloadCmd.args.slice(2), ['canvas', '--mode', 'war-room']);

    // parseRestoredTuiState allowlists valid fields and rejects garbage
    const restored = parseRestoredTuiState({
      QK_TUI_RESTORE_JSON: JSON.stringify({
        activeKit: 'poly',
        activeViewMode: 'war-room',
        activeLang: 'vi',
        orderFilter: 'open',
        tapeFilter: 'all',
        zoomZone: 2,
        selectedUnitIdx: 1,
        studyOpen: true,
      }),
    });
    assert.deepEqual(restored, {
      activeKit: 'poly',
      activeViewMode: 'war-room',
      activeLang: 'vi',
      orderFilter: 'open',
      tapeFilter: 'all',
      zoomZone: 2,
      selectedUnitIdx: 1,
      studyOpen: true,
    });
    assert.equal(parseRestoredTuiState({ QK_TUI_RESTORE_JSON: '{bad-json' }), null);

    // Watermark reads nodeId + current/VERSION cleanly (keyed by env, no cross-test cache pollution)
    fs.writeFileSync(path.join(stateDir, 'fleet-agent.json'), JSON.stringify({ nodeId: 'mytho-01' }));
    const wm = readRuntimeWatermark(env);
    assert.equal(wm, 'mytho-01 · v1.4.2-bbb');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('War Room recognizes *.plist.DISABLED for HyperForestKit (STANDBY/DISABLED, not false DEAD/BLIND) and PolyKit REALIZED shows Shadow W/L', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-p0-disabled-'));
  try {
    const nowMs = Date.parse('2026-12-16T08:30:00Z');
    const agentsDir = path.join(dir, 'Library', 'LaunchAgents');
    const hfRepo = path.join(dir, 'hf-repo');
    const hfDataDir = path.join(hfRepo, 'data', 'cross_venue_shadow');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(hfDataDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'com.hyperforest.metal.plist.DISABLED'), '<plist/>');
    fs.writeFileSync(path.join(hfDataDir, 'shadow_state.json'), JSON.stringify({
      heartbeat_ts_ms: nowMs - 2 * 3600_000,
      cycles: 42,
      equity_usd: 500,
      open_pairs: {},
    }));

    const env = { HOME: dir, HYPERFOREST_REPO_ROOT: hfRepo, QUANTKIT_LAUNCH_AGENTS_DIR: agentsDir, NO_COLOR: '1' };
    const hfDetail = loadHyperForestDetail({}, { env, nowMs });
    assert.equal(hfDetail.policyDisabled, true);

    const trust = buildDataTrustBadges({}, { hfDetail }, nowMs);
    assert.equal(trust.hf.label, 'DISABLED');
    assert.equal(trust.hf.colorKey, 'muted');

    const postureVi = deriveUnitPosture({ policyDisabled: true, trustLabel: trust.hf.label }, nowMs, 'vi');
    assert.equal(postureVi.code, 'STANDBY');
    assert.equal(postureVi.label, 'NGHỈ (TẮT)');
    assert.equal(postureVi.colorKey, 'muted');

    const postureEn = deriveUnitPosture({ policyDisabled: true, trustLabel: trust.hf.label }, nowMs, 'en');
    assert.equal(postureEn.code, 'STANDBY');
    assert.equal(postureEn.label, 'STANDBY (OFF)');

    // Active plist present -> NOT policyDisabled -> stale heartbeat still reports DEAD / BLIND
    fs.writeFileSync(path.join(agentsDir, 'com.hyperforest.metal.plist'), '<plist/>');
    const hfActive = loadHyperForestDetail({}, { env, nowMs });
    assert.equal(hfActive.policyDisabled, false);
    const trustActive = buildDataTrustBadges({}, { hfDetail: hfActive }, nowMs);
    assert.equal(trustActive.hf.label, 'DEAD');
    const postureDead = deriveUnitPosture({ policyDisabled: false, trustLabel: trustActive.hf.label }, nowMs, 'en');
    assert.equal(postureDead.code, 'BLIND');

    // PolyKit REALIZED displays Shadow W/L when recentClosed is non-empty
    const polyFrame = renderPolyHighQuantCanvas(
      { nowMs, poly: { resolvedN: 0, realizedPnlUsd: 0, brier: null, avgClvBps: null, p0Count: 0 } },
      {
        mode: 'maker-only-daemon',
        daemonVersion: '1.4.10',
        daemonUpdatedAtMs: nowMs - 2000,
        equityUsd: 1000,
        equitySource: 'daemon',
        blotter: {
          openCount: 1,
          openTotalMtmUsd: 0.2,
          openTrades: [],
          recentClosed: [
            { id: 'c1', market: 'M1', side: 'YES', sizeUsd: 1, entryPrice: 0.65, pnlUsd: 0.54, closedAtMs: nowMs - 60_000 },
            { id: 'c2', market: 'M2', side: 'YES', sizeUsd: 1, entryPrice: 0.70, pnlUsd: 0.43, closedAtMs: nowMs - 30_000 },
            { id: 'c3', market: 'M3', side: 'NO', sizeUsd: 1, entryPrice: 0.62, pnlUsd: -1.0, closedAtMs: nowMs - 10_000 },
          ],
        },
      },
      { cols: 120, rows: 32, liveCtx: { live: { pulseOn: true, pulse: '● LIVE 1s', series: {} } }, env },
    );
    assert.ok(polyFrame.includes('Sh 2W/1L'), 'PolyKit REALIZED must display Shadow W/L counter when recentClosed is non-empty');

    // OODA verdict & Zone 3 tape ignore drift clusters from policyDisabled/frozen kits and display real uniqueN (never N=?)
    const stateWithDrifts = {
      nowMs,
      cashclaw: { frozenPaperLab: true },
      dossier: {
        statDriftClusters: [
          { kit: 'hyperforestkit', strategyArm: 'funding_carry', uniqueN: 61, ci95UpperUsd: -0.05, rootCauseTag: 'STAT_DRIFT' },
          { kit: 'cashclawkit', strategyArm: 'cex-momentum', uniqueN: 40, ci95UpperUsd: -1.2, rootCauseTag: 'STAT_DRIFT' },
        ],
      },
    };
    assert.equal(filterActiveDriftClusters(stateWithDrifts.dossier.statDriftClusters, stateWithDrifts, { hfDetail }).length, 0);
    const verdictClean = buildCommanderVerdict(stateWithDrifts, { hfDetail }, 'en');
    assert.equal(verdictClean.code, 'HOLD_FIRE');
    const tapeClean = buildSeverityTape(stateWithDrifts, { hfDetail }, { filterMode: 'exc' });
    assert.equal(tapeClean.rows.some((r) => r.sev.includes('[DRIFT]')), false);

    // Active (non-disabled) HF & unfrozen CC are retained; null liveCtx does not throw
    const activeBothState = {
      nowMs,
      cashclaw: { frozenPaperLab: false },
      dossier: {
        statDriftClusters: [
          { kit: 'hyperforestkit', strategyArm: 'funding_carry', uniqueN: 61, ci95UpperUsd: -0.05, rootCauseTag: 'STAT_DRIFT' },
          { kit: 'cashclawkit', strategyArm: 'cex-momentum', uniqueN: 40, ci95UpperUsd: 0.1, avgClvBps: -120, rootCauseTag: 'CALIBRATION_DRIFT' },
          { kit: 'polykit', strategyArm: 'nan-arm', uniqueN: Number.NaN, n: 33, ci95UpperUsd: Number.NaN, avgClvBps: Number.NaN, rootCauseTag: 'STAT_DRIFT' },
        ],
      },
    };
    assert.equal(filterActiveDriftClusters(activeBothState.dossier.statDriftClusters, activeBothState, null).length, 3);
    const tapeActive = buildSeverityTape(activeBothState, { hfDetail: hfActive, ccDetail: { policyDisabled: false } }, { filterMode: 'exc' });
    const driftRows = tapeActive.rows.filter((r) => r.sev.includes('[DRIFT]'));
    assert.equal(driftRows.length, 3);
    assert.ok(driftRows[0].msg.includes('N=61 CI95<0'), 'Zone 3 DRIFT row must display uniqueN and CI95<0');
    assert.ok(driftRows[1].msg.includes('N=40 CLV -120bp'), 'Zone 3 DRIFT row must display CLV reason when ci95 >= 0');
    assert.ok(driftRows[2].msg.includes('N=33 DRIFT'), 'Zone 3 DRIFT row must fall back cleanly on NaN fields');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
