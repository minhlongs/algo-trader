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
import { createLiveTracker, readJsonCached } from '../qk-tui-live.mjs';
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
