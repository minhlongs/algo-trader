import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { evaluateFleetStatus, formatBrierHuman, formatSyncAge } from '../qk-tui-glossary.mjs';
import { loadCanvasState } from '../qk-tui-data.mjs';
import {
  displayWidth,
  renderCardDetail,
  renderGlossaryOverlay,
  renderMainCanvas,
  renderSopDrawer,
  stripAnsi,
} from '../qk-tui-render.mjs';
import { loadKitCanvasDetail } from '../qk-tui-kit-data.mjs';
import { getKitSopPlaybooks, renderKitCanvas } from '../qk-tui-kit-cashclaw.mjs';
import { computeSlDistPct, renderHighQuantCanvas } from '../qk-tui-quant-kits.mjs';
import { getPalette, renderBrailleSparkline, splitWidths } from '../qk-tui-bento.mjs';
import { buildCommanderVerdict, buildDataTrustBadges, buildGateMatrix, buildSeverityTape, formatCompactAge } from '../qk-tui-command.mjs';
import { createLiveTracker, readJsonCached, readJsonlTailCached, summarizeHfRecordsCached } from '../qk-tui-live.mjs';
import { renderTopTabBar } from '../qk-tui-primitives.mjs';
import { appendSopAudit, getSopPlaybooks, validateTwoStepConfirm } from '../qk-tui-sops.mjs';
import { spawnSync } from 'node:child_process';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('glossary never renders null/low-N Brier as 0.00 and prioritizes KILL_ALL > P0_BUG > STALE', () => {
  const brierNull = formatBrierHuman(null, 0, 'vi');
  assert.match(brierNull, /Chưa đủ mẫu/);
  assert.doesNotMatch(brierNull, /0\.00/);

  const brierLowN = formatBrierHuman(0.12, 10, 'en');
  assert.match(brierLowN, /Insufficient sample/);

  const brierGood = formatBrierHuman(0.15, 40, 'en');
  assert.match(brierGood, /Good \(0\.150\)/);

  const staleAge = formatSyncAge(Date.now() - 90 * 60_000, Date.now(), 'en');
  assert.equal(staleAge.level, 'CRITICAL');

  const status = evaluateFleetStatus({
    killAllActive: true,
    isLive: false,
    dossier: {
      fastTrackBugsP0: [{ kit: 'polykit', nodeId: 'node1-local', eventType: 'LINTER_VIOLATION' }],
      statDriftClusters: [],
    },
    nodes: [{ nodeId: 'thong', ageLevel: 'CRITICAL' }],
  }, 'vi');
  assert.equal(status.overallLevel, 'CRITICAL');
  assert.equal(status.exceptions[0].sop, 2); // KILL_ALL takes top slot
  assert.equal(status.exceptions[1].sop, 4); // P0 bug second
});

test('renderMainCanvas, SOP drawer, card detail, and glossary fit strictly within cols in Wide (120) and Compact (80) VI/EN', () => {
  const dir = mkTempDir('qk-tui-');
  try {
    const lakeDir = path.join(dir, 'lake');
    fs.mkdirSync(path.join(lakeDir, 'dossiers'), { recursive: true });
    fs.writeFileSync(
      path.join(lakeDir, 'dossiers', 'latest-research-dossier.json'),
      JSON.stringify({
        nodeSummaries: [
          { nodeId: 'node1-local', gitHeadSha: 'abc1234', exportedAtMs: Date.now() - 60_000, poly: { resolvedN: 0, wins: 0, realizedPnlUsd: 0, brier: null, avgClvBps: null } },
          { nodeId: 'thong', gitHeadSha: 'abc1234', exportedAtMs: Date.now() - 60_000, poly: { resolvedN: 0, wins: 0, realizedPnlUsd: 0, brier: null, avgClvBps: null } },
        ],
        fastTrackBugsP0: [{ kit: 'polykit', nodeId: 'node1-local', eventType: 'LINTER_VIOLATION', instrument: 'mkt-1', rootCauseTag: 'EXECUTION_BUG' }],
        statDriftClusters: [],
        nearMissClusters: [{ kit: 'hyperforestkit', maxObservedEdgeBps: 26.08 }],
        suppressedCounts: { varianceInsufficientN: 2, armCooldown: 0 },
        recentExperiments: [],
      }),
    );

    const env = { ...process.env, HOME: dir, QUANTKIT_STATE_DIR: path.join(dir, 'qk-state'), QUANTKIT_FLEET_LAKE_DIR: lakeDir };
    const state = loadCanvasState({ repoRoot: dir, env, lang: 'vi' });

    for (const cols of [120, 80]) {
      for (const lang of ['vi', 'en']) {
        const main = renderMainCanvas(state, { cols, lang, selectedCard: 0 });
        for (const line of main.split('\n')) {
          assert.ok(stripAnsi(line).length <= cols, `Main line exceeded ${cols} cols: ${stripAnsi(line).length}`);
        }
        const sop = renderSopDrawer(state, { sopId: 2, cols, lang, confirmState: { expectedWord: 'KILL', typed: 'KI' } });
        for (const line of sop.split('\n')) {
          assert.ok(stripAnsi(line).length <= cols, `SOP line exceeded ${cols} cols: ${stripAnsi(line).length}`);
        }
        const detail = renderCardDetail(state, { cardIndex: 3, cols, lang });
        for (const line of detail.split('\n')) {
          assert.ok(stripAnsi(line).length <= cols, `Detail line exceeded ${cols} cols`);
        }
        const gloss = renderGlossaryOverlay({ cols, lang });
        for (const line of gloss.split('\n')) {
          assert.ok(stripAnsi(line).length <= cols, `Glossary line exceeded ${cols} cols`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SOP 2 enforces 2-step KILL/REVIVE confirmation and appendSopAudit writes 0600 JSONL', () => {
  const dir = mkTempDir('qk-audit-');
  try {
    assert.equal(validateTwoStepConfirm('KILL', 'KILL'), true);
    assert.equal(validateTwoStepConfirm('KILL', 'kill '), true);
    assert.equal(validateTwoStepConfirm('KILL', 'yes'), false);
    assert.equal(validateTwoStepConfirm('REVIVE', ''), false);
    assert.equal(validateTwoStepConfirm('', ''), false);

    const playbooks = getSopPlaybooks({ remoteTargets: [{ nodeId: 'thong', sshTarget: 'mac@192.168.1.239' }] }, 'vi');
    assert.equal(playbooks.length, 5);
    const sop2 = playbooks.find((p) => p.id === 2);
    assert.equal(sop2.steps[0].confirmWord, 'KILL');
    assert.equal(sop2.steps[0].safeAuto, false);
    assert.ok(sop2.steps[0].qkArgs.includes('mac@192.168.1.239'));
    assert.equal(sop2.steps[1].confirmWord, 'REVIVE');

    const auditPath = path.join(dir, 'sop-audit.jsonl');
    const entry = appendSopAudit({ auditPath, sopId: 1, action: 'doctor', ok: true, summary: 'OK' });
    assert.equal(entry.sopId, 1);
    assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);
    const parsed = JSON.parse(fs.readFileSync(auditPath, 'utf8').trim());
    assert.equal(parsed.action, 'doctor');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('data loader ignores null/empty PnL rows in round-trip count, computes weighted Brier, and sanitizes multiline SOP summaries', () => {
  const dir = mkTempDir('qk-tui-reg-');
  try {
    const lakeDir = path.join(dir, 'lake');
    fs.mkdirSync(path.join(lakeDir, 'dossiers'), { recursive: true });
    fs.mkdirSync(path.join(lakeDir, 'nodes', 'node1-local'), { recursive: true });
    fs.mkdirSync(path.join(lakeDir, 'nodes', 'thong'), { recursive: true });

    // 3 non-closed rows (null, empty string, boolean) + 1 genuinely closed row
    fs.writeFileSync(
      path.join(lakeDir, 'nodes', 'node1-local', 'hf-shadow-trades.jsonl'),
      [
        JSON.stringify({ event: 'OPEN', net_pnl_usd: null }),
        JSON.stringify({ event: 'HEARTBEAT', pnl_usd: '' }),
        JSON.stringify({ event: 'STATUS', net_pnl_usd: false }),
        JSON.stringify({ event: 'CLOSE', net_pnl_usd: 1.25 }),
      ].join('\n') + '\n',
    );

    fs.writeFileSync(
      path.join(lakeDir, 'dossiers', 'latest-research-dossier.json'),
      JSON.stringify({
        nodeSummaries: [
          { nodeId: 'node1-local', gitHeadSha: 'abc1234', exportedAtMs: Date.now() - 60_000, poly: { resolvedN: 10, wins: 6, realizedPnlUsd: 5, brier: 0.1, avgClvBps: 20 } },
          { nodeId: 'thong', gitHeadSha: 'abc1234', exportedAtMs: Date.now() - 60_000, poly: { resolvedN: 30, wins: 15, realizedPnlUsd: 10, brier: 0.3, avgClvBps: 0 } },
          { nodeId: '../escape', gitHeadSha: 'bad', exportedAtMs: Date.now(), poly: { resolvedN: 0, wins: 0, realizedPnlUsd: 0, brier: null, avgClvBps: null } },
        ],
        fastTrackBugsP0: [],
        statDriftClusters: [],
        nearMissClusters: [],
        suppressedCounts: { varianceInsufficientN: 0, armCooldown: 0 },
        recentExperiments: [],
      }),
    );

    const env = { ...process.env, HOME: dir, QUANTKIT_STATE_DIR: path.join(dir, 'qk-state'), QUANTKIT_FLEET_LAKE_DIR: lakeDir };
    const state = loadCanvasState({ repoRoot: dir, env, lang: 'en' });

    assert.equal(state.hyperforest.roundTrips, 1);
    // Weighted average: (10*0.1 + 30*0.3) / 40 = 0.25
    assert.equal(state.poly.brier, 0.25);
    assert.equal(state.poly.avgClvBps, 5);
    assert.equal(state.nodes[2].nodeId, 'invalid-node');

    const sopFrame = renderSopDrawer(state, {
      sopId: 1,
      cols: 60,
      lang: 'en',
      stepResults: { doctor: { ok: false, summary: 'line1\nline2\tline3\r\nline4' } },
    });
    for (const line of sopFrame.split('\n')) {
      assert.ok(stripAnsi(line).length <= 60, `SOP line exceeded 60 cols: ${stripAnsi(line).length}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3 dedicated sub-kit canvases (poly, hyperforest, cashclaw) handle missing files, clamp 40/80/120 cols VI/EN, and enforce 2-step SOP guards', () => {
  const dir = mkTempDir('qk-subkits-');
  try {
    const env = {
      ...process.env,
      HOME: dir,
      QUANTKIT_STATE_DIR: path.join(dir, 'qk-state'),
      QUANTKIT_FLEET_LAKE_DIR: path.join(dir, 'lake'),
      POLYKIT_STATE_DIR: path.join(dir, 'poly-state'),
      HYPERFOREST_REPO_ROOT: path.join(dir, 'hf-repo'),
      CASHCLAW_REPO_ROOT: path.join(dir, 'cc-repo'),
      CASHCLAW_STATE_DIR: path.join(dir, 'cc-state'),
    };
    const baseState = loadCanvasState({ repoRoot: dir, env, lang: 'vi' });

    for (const kit of ['poly', 'hyperforest', 'cashclaw']) {
      const detail = loadKitCanvasDetail(kit, baseState, { repoRoot: dir, env, lang: 'vi' });
      assert.ok(detail !== null);

      const sops = getKitSopPlaybooks(kit, baseState, 'vi');
      assert.equal(sops.length, 5);
      const sop2 = sops.find((s) => s.id === 2);
      assert.ok(sop2.steps.every((st) => Boolean(st.confirmWord) && st.safeAuto === false));

      for (const cols of [120, 80, 40]) {
        for (const lang of ['vi', 'en']) {
          const frame = renderKitCanvas(kit, baseState, detail, { cols, lang });
          assert.ok(frame && frame.length > 0);
          for (const line of frame.split('\n')) {
            assert.ok(stripAnsi(line).length <= cols, `${kit} canvas exceeded ${cols} cols: ${stripAnsi(line).length}`);
          }
        }
      }
    }

    // CLI routing smoke check: qk poly|hyperforest|cashclaw canvas --once must exit 0 even with missing license
    const qkPath = path.resolve(import.meta.dirname, '..', 'qk.mjs');
    for (const kit of ['poly', 'hyperforest', 'cashclaw']) {
      const res = spawnSync(process.execPath, ['--no-warnings', qkPath, kit, 'canvas', '--once', '--cols', '100'], {
        env,
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `${kit} canvas --once failed: ${res.stderr}`);
      assert.ok(res.stdout.includes('LIVE TAPE ▸'));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Unicode NFC/NFD displayWidth aligns strictly to exact cols across bi/vi/en, LiveTracker handles rates/restarts, and readJsonCached holds last-good on partial write', () => {
  const dir = mkTempDir('qk-nasdaq-');
  try {
    // 1. NFC vs NFD Vietnamese displayWidth invariance
    const nfc = 'Độ chuẩn AI Tiếng Việt (Brier)';
    const nfd = nfc.normalize('NFD');
    assert.equal(displayWidth(nfd), displayWidth(nfc));

    // 2. Solo 1-kit entitlement hides unrelated tabs
    const soloBar = stripAnsi(renderTopTabBar('poly', '[PAPER $0]', 80, { lang: 'bi', entitledKits: ['poly'] }));
    assert.equal(displayWidth(soloBar), 80);
    assert.ok(soloBar.includes('[p] POLYKIT'));
    assert.ok(!soloBar.includes('[h] HYPERFOREST'));
    assert.ok(!soloBar.includes('[c] CASHCLAW'));

    // 3. Exact displayWidth(line) === cols across 40/80/120 x bi/vi/en with NFD input
    const state = loadCanvasState({ repoRoot: dir, env: { ...process.env, HOME: dir, QUANTKIT_STATE_DIR: path.join(dir, 's'), QUANTKIT_FLEET_LAKE_DIR: path.join(dir, 'l') }, lang: 'bi' });
    const polyDetail = { pid: 123, mode: 'paper', paused: false, llmModel: 'Qwen4', trackedMarkets: 82, openTrades: 99, wsMessages: 3760000, binanceTicks: 3270000, qwenCalibrations: 262, sniperEntries: 0, heartbeatAgeText: '0 phút trước', heartbeatLevel: 'SAFE', sessionSeq: 1, lastMode: 'scan', lastSummary: nfd, consecutiveZeroTradeTurns: 2 };
    for (const cols of [120, 80, 40]) {
      for (const lang of ['bi', 'vi', 'en']) {
        const frame = renderMainCanvas(state, { cols, lang, liveCtx: { polyDetail } });
        for (const line of frame.split('\n')) {
          assert.equal(displayWidth(line), cols, `Admin ${lang} @${cols} misaligned: got ${displayWidth(line)}`);
        }
        const pFrame = renderKitCanvas('poly', state, polyDetail, { cols, lang, liveCtx: { polyDetail } });
        for (const line of pFrame.split('\n')) {
          assert.equal(displayWidth(line), cols, `Poly ${lang} @${cols} misaligned: got ${displayWidth(line)}`);
        }
      }
    }

    // 4. LiveTracker: rate calculation, hold window, daemon-restart guard, MTM delta
    const tracker = createLiveTracker({ holdMs: 15_000, staleMs: 30_000 });
    const s1 = tracker.sample({ polyDetail: { wsMessages: 1000, binanceTicks: 500, qwenCalibrations: 10 }, hfDetail: { cycles: 100 }, ccDetail: { openMtmUsd: 10 }, nowMs: 1000 });
    assert.equal(s1.ws.ratePerSec, 0);
    const s2 = tracker.sample({ polyDetail: { wsMessages: 1500, binanceTicks: 700, qwenCalibrations: 10 }, hfDetail: { cycles: 110 }, ccDetail: { openMtmUsd: 12.5 }, nowMs: 2000 });
    assert.equal(s2.ws.ratePerSec, 500);
    assert.equal(s2.mtmDelta, 2.5);
    // Hold window keeps rate when file hasn't flushed at t=4000
    const s3 = tracker.sample({ polyDetail: { wsMessages: 1500, binanceTicks: 700, qwenCalibrations: 10 }, hfDetail: { cycles: 110 }, ccDetail: { openMtmUsd: 12.5 }, nowMs: 4000 });
    assert.equal(s3.ws.ratePerSec, 500);
    // Daemon restart (counter drops) resets to 0 cleanly (never negative)
    const s4 = tracker.sample({ polyDetail: { wsMessages: 50, binanceTicks: 10, qwenCalibrations: 0 }, hfDetail: { cycles: 1 }, ccDetail: { openMtmUsd: 12.5 }, nowMs: 5000 });
    assert.equal(s4.ws.ratePerSec, 0);

    // 5. readJsonCached holds last-good JSON if file is mid-write (corrupted/partial)
    const jPath = path.join(dir, 'live.json');
    fs.writeFileSync(jPath, JSON.stringify({ ok: true, seq: 7 }));
    assert.deepEqual(readJsonCached(jPath), { ok: true, seq: 7 });
    fs.writeFileSync(jPath, '{"ok": true, "seq":'); // partial write (different size)
    assert.deepEqual(readJsonCached(jPath), { ok: true, seq: 7 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('High-Quant Live dual-depth view, 3 loader fixes (hf-shadow-records, CashClaw avgEntry/live-precedence, Poly linter), and Fluid 2D macOS viewport fill (40..240 cols x 24/36/50 rows)', () => {
  const dir = mkTempDir('qk-highquant-');
  try {
    const nowMs = Date.now();
    const lakeDir = path.join(dir, 'lake');
    const nodeDir = path.join(lakeDir, 'nodes', 'node1-local');
    const polyStateDir = path.join(dir, 'poly-state');
    const ccStateDir = path.join(dir, 'cc-state');
    const hfRepo = path.join(dir, 'hf-repo');
    fs.mkdirSync(path.join(lakeDir, 'dossiers'), { recursive: true });
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.mkdirSync(polyStateDir, { recursive: true });
    fs.mkdirSync(ccStateDir, { recursive: true });
    fs.mkdirSync(path.join(hfRepo, 'data', 'cross_venue_shadow'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });

    fs.writeFileSync(
      path.join(lakeDir, 'dossiers', 'latest-research-dossier.json'),
      JSON.stringify({
        nodeSummaries: [{ nodeId: 'node1-local', gitHeadSha: 'abc1234', exportedAtMs: nowMs - 20_000, poly: { resolvedN: 34, wins: 22, realizedPnlUsd: 42.5, brier: 0.172, avgClvBps: 28.5 } }],
        fastTrackBugsP0: [],
        nearMissClusters: [{ symbol: 'SOL', maxObservedEdgeBps: 14.2, count: 5 }],
        statDriftClusters: [],
      }),
    );

    // Fix #1: hf-shadow-records.jsonl with is_round_trip & action=CLOSE & emergency_unwind
    fs.writeFileSync(
      path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_state.json'),
      JSON.stringify({
        cycles: 888,
        seq: 12,
        equity_usd: 10025.5,
        heartbeat_ts_ms: nowMs - 5000,
        open_pairs: { BTC: { legA: 'binance', legB: 'hyperliquid' } },
        fresh_quotes_by_venue_symbol: { BTC: { binance: true, bybit: true, hyperliquid: true }, SOL: { binance: true, bybit: true, hyperliquid: true } },
        max_observed_edge_bps_by_symbol: { BTC: 9.5, SOL: 14.2 },
        last_veto_reason_by_symbol: { BTC: 'none', SOL: 'thin_book' },
      }),
    );
    const hfRecords = [
      JSON.stringify({ ts: '2026-12-15T10:00:00Z', symbol: 'BTC', action: 'OPEN', is_round_trip: false, net_pnl_usd: 0, edge_bps: 8.1, double_entry_residual: 0 }),
      JSON.stringify({ ts: '2026-12-15T10:05:00Z', symbol: 'BTC', action: 'CLOSE', is_round_trip: true, net_pnl_usd: 1.25, edge_bps: 9.5, double_entry_residual: 0.0001 }),
      JSON.stringify({ ts: '2026-12-15T10:10:00Z', symbol: 'SOL', action: 'CLOSE', is_round_trip: true, emergency_unwind: true, net_pnl_usd: -0.35, edge_bps: 11.0, double_entry_residual: 0.0002 }),
    ].join('\n');
    fs.writeFileSync(path.join(hfRepo, 'data', 'cross_venue_shadow', 'hf-shadow-records.jsonl'), hfRecords);
    fs.writeFileSync(path.join(nodeDir, 'hf-shadow-records.jsonl'), hfRecords);

    // Fix #2 & #3: CashClaw live state precedence over stale fleet-sync copy + avgEntry + SHORT/LONG SL_DIST%
    fs.writeFileSync(path.join(nodeDir, 'cc-binh-phap-telemetry.json'), JSON.stringify({ posture: 'STALE_COPY', equityUsd: 1, openMtmUsd: -999, mtmDdPct: 9.9, updatedAtMs: nowMs - 7_200_000 }));
    fs.writeFileSync(path.join(ccStateDir, 'binh-phap-telemetry.json'), JSON.stringify({ posture: 'LIVE_LOCAL_PAPER', equityUsd: 10500, openMtmUsd: 24.5, mtmDdPct: 0.42, updatedAtMs: nowMs - 2000, bots: [{ botId: 'trend-v2', terrain: 'THONG_DIA', action: 'LONG', reason: 'breakout' }] }));
    fs.writeFileSync(
      path.join(ccStateDir, 'binh-phap-positions.json'),
      JSON.stringify({
        peakEquityUsd: 10600,
        equityAtUtcMidnight: 10480,
        positions: {
          'BTC/USDT': { symbol: 'BTC/USDT', side: 'LONG', qty: 0.25, avgEntry: 100, stopPrice: 98, accruedFundingUsd: 0.12 },
          'ETH/USDT': { symbol: 'ETH/USDT', side: 'SHORT', qty: 1.5, avgEntry: 100, stopPrice: 102, accruedFundingUsd: -0.05 },
        },
      }),
    );
    fs.writeFileSync(path.join(ccStateDir, 'regime-advisor.json'), JSON.stringify({ regime: 'BULL_LOW_VOL' }));
    fs.writeFileSync(path.join(ccStateDir, 'ticker-heartbeat.json'), JSON.stringify({ count: 14 }));

    // PolyKit detail + quant-linter.jsonl + watchPositions + skipMarkets
    fs.writeFileSync(path.join(polyStateDir, 'quant-daemon.json'), JSON.stringify({ pid: 4242, mode: 'paper-daemon', trackedMarkets: 85, openTrades: 4, wsMessages: 250000, binanceTicks: 180000, qwenCalibrations: 90, sniperEntries: 3, updatedAtMs: nowMs - 1000 }));
    fs.writeFileSync(path.join(polyStateDir, 'quant-daemon-epoch.json'), JSON.stringify({ label: 'epoch-7' }));
    fs.writeFileSync(path.join(polyStateDir, 'hud-state.json'), JSON.stringify({ equityUsd: 5042.5 }));
    fs.writeFileSync(path.join(polyStateDir, 'quant-linter.jsonl'), `${JSON.stringify({ ts: '2026-12-15T10:12:00Z', severity: 'WARN', code: 'EV_LOW', message: 'edge below floor' })}\n`);
    fs.writeFileSync(path.join(dir, 'data', 'poly-next-input.json'), JSON.stringify({ sessionSeq: 19, lastMode: 'scan', recommendedNextMode: 'hold', watchPositions: [{ slug: 'btc-100k', side: 'YES', price: 0.62, edgeBps: 45 }], skipMarkets: { m1: { expiresAt: nowMs + 60_000 }, m2: { expiresAt: nowMs - 1000 } } }));

    const env = {
      ...process.env,
      HOME: dir,
      QUANTKIT_STATE_DIR: path.join(dir, 'qk-state'),
      QUANTKIT_FLEET_LAKE_DIR: lakeDir,
      POLYKIT_STATE_DIR: polyStateDir,
      CASHCLAW_STATE_DIR: ccStateDir,
      HYPERFOREST_REPO_ROOT: hfRepo,
    };

    const state = loadCanvasState({ repoRoot: dir, env, nowMs, lang: 'bi' });
    assert.equal(state.hyperforest.roundTrips, 2, 'must count closed round trips from hf-shadow-records.jsonl');
    assert.equal(state.hyperforest.unwindCount, 1);

    const polyDetail = loadKitCanvasDetail('poly', state, { repoRoot: dir, env, nowMs, lang: 'bi' });
    const hfDetail = loadKitCanvasDetail('hyperforest', state, { repoRoot: dir, env, nowMs, lang: 'bi' });
    const ccDetail = loadKitCanvasDetail('cashclaw', state, { repoRoot: dir, env, nowMs, lang: 'bi' });

    assert.equal(polyDetail.epochLabel, 'epoch-7');
    assert.equal(polyDetail.skipActive, 1);
    assert.equal(polyDetail.linterTail.length, 1);
    assert.equal(hfDetail.records.closedRoundTrips, 2);
    assert.equal(hfDetail.records.emergencyUnwinds, 1);
    assert.equal(ccDetail.posture, 'LIVE_LOCAL_PAPER', 'live local CashClaw state must beat stale fleet copy');
    assert.equal(ccDetail.positions[0].entryPrice, 100, 'must read avgEntry');
    assert.equal(computeSlDistPct('LONG', 100, 98), -2);
    assert.equal(computeSlDistPct('SHORT', 100, 102), -2);
    assert.equal(computeSlDistPct('SHORT', 100, 98.5), 1.5);

    // Fluid 2D macOS Viewport Fill matrix: 40..240 cols x 24/36/50 rows on BOTH Non-Quant & High-Quant across all 4 tabs
    const liveCtx = { polyDetail, hfDetail, ccDetail };
    for (const cols of [40, 80, 120, 200, 240]) {
      for (const rows of [24, 36, 50]) {
        const frames = [
          renderMainCanvas(state, { cols, rows, lang: 'bi', liveCtx }),
          renderKitCanvas('poly', state, polyDetail, { cols, rows, lang: 'bi', liveCtx }),
          renderKitCanvas('hyperforest', state, hfDetail, { cols, rows, lang: 'bi', liveCtx }),
          renderKitCanvas('cashclaw', state, ccDetail, { cols, rows, lang: 'bi', liveCtx }),
          renderHighQuantCanvas('admin', state, null, { cols, rows, lang: 'bi', liveCtx }),
          renderHighQuantCanvas('poly', state, polyDetail, { cols, rows, lang: 'bi', liveCtx }),
          renderHighQuantCanvas('hyperforest', state, hfDetail, { cols, rows, lang: 'bi', liveCtx }),
          renderHighQuantCanvas('cashclaw', state, ccDetail, { cols, rows, lang: 'bi', liveCtx }),
        ];
        for (const frame of frames) {
          const flines = frame.split('\n');
          assert.equal(flines.length, rows, `expected exact ${rows} rows @${cols} cols, got ${flines.length}`);
          for (const line of flines) {
            assert.equal(displayWidth(line), cols, `width mismatch @${cols}x${rows}: got ${displayWidth(line)}`);
          }
        }
      }
    }

    // CLI routing smoke checks for --quant / --mode quant / --rows / wide --cols 220
    const qkPath = path.resolve(import.meta.dirname, '..', 'qk.mjs');
    const qAdmin = spawnSync(process.execPath, ['--no-warnings', qkPath, 'canvas', '--once', '--quant', '--cols', '220', '--rows', '40'], { env, encoding: 'utf8' });
    assert.equal(qAdmin.status, 0, qAdmin.stderr);
    assert.ok(qAdmin.stdout.includes('HIGH-QUANT'));
    assert.equal(qAdmin.stdout.trimEnd().split('\n').length, 40);

    const qHf = spawnSync(process.execPath, ['--no-warnings', qkPath, 'hyperforest', 'canvas', '--once', '--mode', 'quant', '--cols', '200', '--rows', '36'], { env, encoding: 'utf8' });
    assert.equal(qHf.status, 0, qHf.stderr);
    assert.ok(qHf.stdout.includes('EXECUTION TAPE'));
    assert.equal(qHf.stdout.trimEnd().split('\n').length, 36);

    // Regression: malformed/null/array JSONL lines, boolean net_pnl_usd, and deleted-file cache eviction
    const badPath = path.join(dir, 'bad.jsonl');
    fs.writeFileSync(badPath, ['null', '[1,2]', '{"symbol":"BTC","action":"CLOSE","is_round_trip":true,"net_pnl_usd":true}', '{"symbol":"ETH","action":"CLOSE","is_round_trip":true,"net_pnl_usd":2.5}'].join('\n'));
    const tailRows = readJsonlTailCached(badPath, 5);
    assert.equal(tailRows.length, 2, 'must ignore null/array JSONL lines');
    const hfSum = summarizeHfRecordsCached(badPath, 1);
    assert.equal(hfSum.totalRecords, 2, 'must not count null/array lines');
    assert.equal(hfSum.cumNetPnlUsd, 2.5, 'must not coerce boolean net_pnl_usd to 1');
    assert.equal(hfSum.tail.length, 1, 'must respect bounded tailLimit');
    fs.unlinkSync(badPath);
    assert.deepEqual(readJsonlTailCached(badPath, 5), [], 'must evict deleted file from tail cache');
    assert.equal(summarizeHfRecordsCached(badPath, 1).totalRecords, 0, 'must evict deleted file from summary cache');

    // Negative MTM currency formatting & null watchPositions/linterTail resilience
    const negFrame = stripAnsi(renderHighQuantCanvas('cashclaw', state, { ...ccDetail, openMtmUsd: -12.34 }, { cols: 120, rows: 24, lang: 'bi', liveCtx }));
    assert.ok(negFrame.includes('-$12.34'), 'negative MTM must format as -$12.34');
    assert.ok(!negFrame.includes('$-12.34'));
    const nullSafePoly = renderHighQuantCanvas('poly', state, { ...polyDetail, watchPositions: [null, 'ok-str'], linterTail: [null] }, { cols: 120, rows: 24, lang: 'bi', liveCtx });
    assert.equal(nullSafePoly.split('\n').length, 24);

    // 2D Bento Grid Retina matrix (160x45 & 220x65), Braille sparkline, TrueColor/256/NO_COLOR, and 60-tick ring-buffer
    assert.deepEqual(splitWidths(220, [34, 33, 33]).reduce((a, b) => a + b, 0), 220);
    assert.equal(getPalette({ NO_COLOR: '1' }).border, '');
    assert.ok(getPalette({ COLORTERM: 'truecolor' }).border.includes('38;2;'));
    assert.ok(getPalette({}).border.includes('38;5;'));
    const emptySp = stripAnsi(renderBrailleSparkline([], 10, getPalette({ NO_COLOR: '1' })));
    assert.equal(displayWidth(emptySp), 10);
    assert.equal(emptySp, '⠀'.repeat(10), 'empty series must render blank Braille, never fake data');
    const filledSp = stripAnsi(renderBrailleSparkline([1, 2, 3, 2, 5, 4], 10, getPalette({ NO_COLOR: '1' })));
    assert.equal(displayWidth(filledSp), 10);
    assert.ok(filledSp.startsWith('⠀'.repeat(7)), 'partial series must right-align real samples');

    const ring = createLiveTracker({ historyLen: 12 });
    for (let i = 0; i < 15; i++) {
      ring.sample({ polyDetail: { wsMessages: i * 100, binanceTicks: i * 50 }, hfDetail: { cycles: i * 2 }, ccDetail: { openMtmUsd: i * 1.5 }, nowMs: 1000 + i * 1000 });
    }
    const lastSample = ring.sample({ polyDetail: { wsMessages: 1600, binanceTicks: 800 }, hfDetail: { cycles: 32 }, ccDetail: { openMtmUsd: 24 }, nowMs: 17000 });
    assert.equal(lastSample.series.mtm.length, 12, 'ring-buffer must cap at historyLen');

    for (const [cols, rows] of [[160, 45], [220, 65], [88, 24], [95, 24], [119, 24]]) {
      for (const kit of ['admin', 'poly', 'hyperforest', 'cashclaw']) {
        const det = kit === 'poly' ? polyDetail : kit === 'hyperforest' ? hfDetail : kit === 'cashclaw' ? ccDetail : null;
        const f = renderHighQuantCanvas(kit, state, det, { cols, rows, lang: 'bi', liveCtx: { ...liveCtx, live: lastSample } });
        const flines = f.split('\n');
        assert.equal(flines.length, rows, `Bento ${kit} @${cols}x${rows} expected ${rows} rows, got ${flines.length}`);
        for (const line of flines) {
          assert.equal(displayWidth(line), cols, `Bento ${kit} @${cols}x${rows} width mismatch: got ${displayWidth(line)}`);
        }
        // Bottom Bento box border must never be clipped above the 2-line footer
        assert.ok(stripAnsi(flines[rows - 3]).startsWith('╰'), `Bento ${kit} @${cols}x${rows} bottom border clipped: ${stripAnsi(flines[rows - 3])}`);
      }
    }

    // Regression: null/empty/boolean sparkline values must NOT plot fake zero points; splitWidths non-int/empty; null/partial records never crash
    assert.equal(stripAnsi(renderBrailleSparkline([null, '', undefined, false, NaN, Infinity], 6, getPalette({ NO_COLOR: '1' }))), '⠀'.repeat(6));
    assert.equal(splitWidths(120.5, [1, 1]).reduce((a, b) => a + b, 0), 120);
    assert.deepEqual(splitWidths(100, []), [100]);
    assert.doesNotThrow(() => renderHighQuantCanvas('hyperforest', {}, { coins: [null, { symbol: 'BTC' }] }, { cols: 120, rows: 36 }));
    assert.doesNotThrow(() => renderHighQuantCanvas('cashclaw', {}, { positions: [null, { symbol: 'ETH' }], bots: [null] }, { cols: 120, rows: 36 }));
    assert.doesNotThrow(() => renderHighQuantCanvas('admin', { nodes: [null] }, null, { cols: 120, rows: 36, liveCtx: { hfDetail: { coins: [null, { symbol: 'SOL' }] }, ccDetail: { positions: [null] } } }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('USMC Tactical Command Deck: 5 Verdict states, Gate Matrix, Data Trust, real schema fixes (UNFILLABLE netEdgeBps, hudState.equity, linter findings[]), backfilled equitySeries, and [e]/[z] modes', () => {
  const nowMs = Date.now();
  assert.equal(formatCompactAge(nowMs - 12_000, nowMs), '12s');
  assert.equal(formatCompactAge(nowMs - 360_000, nowMs), '6m');
  assert.equal(formatCompactAge(nowMs - 75_600_000, nowMs), '21h');
  assert.equal(formatCompactAge(null, nowMs), 'n/a');

  // 1. All 5 Commander Verdict states
  assert.equal(buildCommanderVerdict({ killAllActive: true, killReason: 'drill' }, {}, 'en').code, 'HALTED');
  assert.ok(buildCommanderVerdict({ dossier: { fastTrackBugsP0: [{ kit: 'polykit', nodeId: 'n1', eventType: 'LINT' }] } }, {}, 'bi').code.startsWith('INTERVENE'));
  assert.equal(buildCommanderVerdict({ nodes: [{ nodeId: 'thong', ageLevel: 'CRITICAL' }] }, {}, 'en').code, 'STALE_BLIND');
  assert.ok(buildCommanderVerdict({ poly: { resolvedN: 35, brier: 0.16, avgClvBps: 30, p0Count: 0 } }, {}, 'en').code.startsWith('PROMOTE_READY'));
  assert.equal(buildCommanderVerdict({ poly: { resolvedN: 5, p0Count: 0 }, hyperforest: { roundTrips: 4, p0Count: 0 } }, {}, 'bi').code, 'HOLD_FIRE');

  // 2. Data Trust Badges & Gate Matrix
  const trust = buildDataTrustBadges(
    { dossier: { generatedAtMs: nowMs - 300_000 }, cashclaw: { frozenPaperLab: true } },
    { polyDetail: { daemonUpdatedAtMs: nowMs - 10_000, hudUpdatedAtMs: nowMs - 75_600_000 }, hfDetail: { heartbeatTsMs: nowMs - 360_000 }, ccDetail: { updatedAtMs: nowMs - 5_000 } },
    nowMs,
  );
  assert.equal(trust.poly.label, 'LIVE');
  assert.equal(trust.hud.label, 'DEAD');
  assert.equal(trust.hf.label, 'SYNC');
  assert.equal(trust.cc.label, 'FROZEN');

  const gm = buildGateMatrix({ poly: { resolvedN: 0, p0Count: 1 }, hyperforest: { p0Count: 0 } }, { hfDetail: { records: { totalRecords: 10, closedRoundTrips: 5, emergencyUnwinds: 0, maxResidual: 0, deltaAlerts: 0 } } });
  assert.equal(gm.poly.ready, false);
  assert.ok(gm.poly.blockers.includes('P0=1'));
  assert.equal(gm.hf.ready, false);
  assert.ok(gm.hf.blockers.includes('RT=5/50'));

  // 3. Severity Tape exc vs all filtering
  const tapeState = { dossier: { fastTrackBugsP0: [{ kit: 'polykit', nodeId: 'n1', eventType: 'LINT', rootCauseTag: 'BUG' }], nearMissClusters: [] } };
  const tapeCtx = {
    polyDetail: { linterTail: [{ severity: 'WARN', code: 'L3_IGNORED_THU_QUAN', message: 'check' }] },
    hfDetail: { records: { tail: [{ action: 'OPEN', symbol: 'BTC', net_pnl_usd: 0 }, { action: 'CLOSE', is_round_trip: true, symbol: 'BTC', net_pnl_usd: 0.25 }] } },
  };
  const excTape = buildSeverityTape(tapeState, tapeCtx, { filterMode: 'exc' });
  const allTape = buildSeverityTape(tapeState, tapeCtx, { filterMode: 'all' });
  assert.equal(excTape.shownCount, 3, 'exc mode must include P0, LINT, and CLOSE but hide routine OPEN');
  assert.equal(allTape.shownCount, 4, 'all mode must include routine OPEN');

  // 4. Loader schema fixes (UNFILLABLE(-3.5bps), hudState.equity, findings[], equitySeries) + Zoom zones 0..3
  const dir = mkTempDir('qk-usmc-');
  try {
    const polyStateDir = path.join(dir, 'poly-state');
    const hfRepo = path.join(dir, 'hf-repo');
    fs.mkdirSync(polyStateDir, { recursive: true });
    fs.mkdirSync(path.join(hfRepo, 'data', 'cross_venue_shadow'), { recursive: true });
    fs.writeFileSync(path.join(polyStateDir, 'hud-state.json'), JSON.stringify({ equity: 1000, updatedAtMs: nowMs - 75_600_000 }));
    fs.writeFileSync(path.join(polyStateDir, 'quant-linter.jsonl'), `${JSON.stringify({ ts: '2026-12-15T10:00:00Z', findings: [{ code: 'L3_IGNORED_THU_QUAN', severity: 'advisory', note: 'Packet flagged Thu Quan' }] })}\n`);
    fs.writeFileSync(path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_state.json'), JSON.stringify({
      cycles: 100, equity_usd: 1000.5, heartbeat_ts_ms: nowMs - 60_000,
      fresh_quotes_by_venue_symbol: { ETH: { binance: true, bybit: true, hyperliquid: true } },
      max_observed_edge_bps_by_symbol: { ETH: 36.33 },
      last_veto_reason_by_symbol: { ETH: 'lead_lag:EDGE_OR_BOOK_UNFILLABLE(-3.5bps)' },
    }));
    fs.writeFileSync(path.join(hfRepo, 'data', 'cross_venue_shadow', 'hf-shadow-records.jsonl'), [
      JSON.stringify({ action: 'CLOSE', is_round_trip: true, symbol: 'ETH', equity_usd: 1000.1, net_pnl_usd: 0.1 }),
      JSON.stringify({ action: 'CLOSE', is_round_trip: true, symbol: 'ETH', equity_usd: 1000.5, net_pnl_usd: 0.4 }),
    ].join('\n'));
    const env = { ...process.env, HOME: dir, POLYKIT_STATE_DIR: polyStateDir, HYPERFOREST_REPO_ROOT: hfRepo, QUANTKIT_STATE_DIR: path.join(dir, 'qk'), QUANTKIT_FLEET_LAKE_DIR: path.join(dir, 'lake') };
    const st = loadCanvasState({ repoRoot: dir, env, nowMs, lang: 'bi' });
    const pd = loadKitCanvasDetail('poly', st, { repoRoot: dir, env, nowMs, lang: 'bi' });
    const hd = loadKitCanvasDetail('hyperforest', st, { repoRoot: dir, env, nowMs, lang: 'bi' });
    assert.equal(pd.hudEquityUsd, 1000);
    assert.equal(pd.linterTail[0].code, 'L3_IGNORED_THU_QUAN');
    assert.equal(hd.coins[0].netEdgeBps, -3.5);
    assert.equal(hd.coins[0].vetoShort, 'UNFILLABLE');
    assert.deepEqual(hd.records.equitySeries, [1000.1, 1000.5]);

    for (const zoomZone of [0, 1, 2, 3]) {
      for (const [cols, rows] of [[160, 42], [100, 30]]) {
        const f = renderHighQuantCanvas('admin', st, null, { cols, rows, lang: 'bi', zoomZone, tapeFilter: 'exc', liveCtx: { polyDetail: pd, hfDetail: hd, ccDetail: {} } });
        const flines = f.split('\n');
        assert.equal(flines.length, rows);
        for (const l of flines) assert.equal(displayWidth(l), cols);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
