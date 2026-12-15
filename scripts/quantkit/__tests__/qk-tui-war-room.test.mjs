import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { displayWidth, stripAnsi } from '../qk-tui-primitives.mjs';
import { buildDoctrineLessons, buildWarRoomModel, deriveUnitPosture } from '../qk-tui-doctrine.mjs';
import { renderWarRoomCanvas } from '../qk-tui-war-room.mjs';
import { loadCanvasState } from '../qk-tui-data.mjs';

function baseLiveCtx(nowMs) {
  return {
    live: { ws: { rate: 18 }, bn: { rate: 9 }, series: { wsRate: [10, 12, 18] } },
    polyDetail: {
      daemonUpdatedAtMs: nowMs - 2000,
      wsMessages: 42100,
      binanceTicks: 19400,
      trackedMarkets: 48,
      openTrades: 0,
      qwenCalibrations: 0,
      skipActive: 12,
      skipTotal: 15,
      linterTail: [],
    },
    hfDetail: {
      heartbeatTsMs: nowMs - 3000,
      cycles: 42,
      openPairsCount: 0,
      coins: [{ symbol: 'SOL', binance: true, bybit: true, hyperliquid: true, maxEdgeBps: 8.4, netEdgeBps: -3.5, vetoShort: 'UNFILLABLE' }],
      records: { totalRecords: 20, closedRoundTrips: 12, emergencyUnwinds: 0, maxResidual: 0, deltaAlerts: 0, cumNetPnlUsd: 0.49 },
    },
    ccDetail: { posture: 'PAPER_LAB', equityUsd: 1000, mtmDdPct: 0, positions: [], updatedAtMs: nowMs - 10_000, regimeAdvisor: { regime: 'RANGE_LOW_VOL' } },
  };
}

test('deriveUnitPosture maps AN_BINH, BLIND, ACTIVE, PROBE, and AMBUSH deterministically', () => {
  const nowMs = 1797325000000;
  assert.equal(deriveUnitPosture({ killAllActive: true }, nowMs, 'bi').code, 'AN_BINH');
  assert.equal(deriveUnitPosture({ trustLabel: 'DEAD' }, nowMs, 'bi').code, 'BLIND');
  assert.equal(deriveUnitPosture({ openCount: 2, p0Count: 0, trustLabel: 'LIVE' }, nowMs, 'bi').code, 'ACTIVE');
  assert.equal(deriveUnitPosture({ probeCount: 5, openCount: 0, trustLabel: 'LIVE' }, nowMs, 'bi').code, 'PROBE');
  assert.equal(deriveUnitPosture({ openCount: 0, probeCount: 0, trustLabel: 'LIVE' }, nowMs, 'bi').code, 'AMBUSH');
});

test('buildDoctrineLessons covers all 6 real-telemetry causality scenarios with 0 decorative quotes', () => {
  const nowMs = 1797325000000;
  const liveCtx = baseLiveCtx(nowMs);
  const gates = { poly: { ready: false, resolvedN: 0, p0: 0 }, hf: { ready: false, roundTrips: 12, p0: 0 } };

  const lKill = buildDoctrineLessons({ killAllActive: true, killReason: 'DRILL' }, liveCtx, gates, 'bi');
  assert.ok(lKill[0].event.includes('KILL_ALL'));

  const lP0 = buildDoctrineLessons({ dossier: { fastTrackBugsP0: [{ eventType: 'EXECUTION_FAULT' }] } }, liveCtx, gates, 'bi');
  assert.ok(lP0[0].event.includes('P0=1'));

  const lStale = buildDoctrineLessons({ nodes: [{ nodeId: 'thong', ageLevel: 'CRITICAL' }] }, liveCtx, gates, 'bi');
  assert.ok(lStale[0].event.includes('STALE NODE'));

  const lDrift = buildDoctrineLessons({ dossier: { statDriftClusters: [{ strategyArm: 'x' }] } }, liveCtx, gates, 'bi');
  assert.ok(lDrift[0].event.includes('STAT_DRIFT=1'));

  const lNominal = buildDoctrineLessons({ dossier: { suppressedCounts: { varianceInsufficientN: 14 } } }, liveCtx, gates, 'bi');
  assert.ok(lNominal.some((l) => l.event.includes('UNFILLABLE')));
  assert.ok(lNominal.some((l) => l.event.includes('LOCKED')));
});

test('renderWarRoomCanvas fits strictly within 140x38 & 90x30 (BI/VI/EN), supports [i] Study Card, and scales to N-Kit (4th synthetic kit)', () => {
  const nowMs = 1797325000000;
  const liveCtx = baseLiveCtx(nowMs);
  const manifests = [
    { id: 'polykit', version: '4.2.0', doctrine: { role: 'CHINH', unitLabel: 'PolyKit', theater: 'Polymarket CLOB', tabKey: 'p' } },
    { id: 'hyperforestkit', version: '1.0.0', doctrine: { role: 'KY', unitLabel: 'HyperForest', theater: 'BN/BY/HL Perp', tabKey: 'h' } },
    { id: 'cashclawkit', version: '1.0.0', doctrine: { role: 'HAU_BI', unitLabel: 'CashClaw', theater: 'CEX Paper Lab', tabKey: 'c' } },
    { id: 'optionskit', version: '0.9.0', localPlane: { priorityLane: 'p3' }, doctrine: { role: 'KY', unitLabel: 'OptionsKit', theater: 'Deribit Vol', tabKey: 'o' } },
  ];
  const state = {
    nowMs,
    isLive: false,
    entitledKits: ['poly', 'hyperforest', 'cashclaw'],
    kitManifests: manifests,
    killAllActive: false,
    nodes: [{ nodeId: 'node1-local', ageLevel: 'SAFE', exportedAtMs: nowMs - 60_000 }],
    dossier: { generatedAtMs: nowMs - 120_000, fastTrackBugsP0: [], statDriftClusters: [], suppressedCounts: { varianceInsufficientN: 5 } },
    poly: { resolvedN: 0, brier: null, avgClvBps: null, p0Count: 0 },
    hyperforest: { roundTrips: 12, unwindPct: 0, p0Count: 0 },
    cashclaw: { frozenPaperLab: true },
    triage: { activeDispatches: [], issues24h: 0, staleStreaks: {} },
    backup: { latestDir: '20261215-141000', count: 5 },
    recentSopAudits: [{ ts: '2026-12-15T08:40:00Z', ok: true, action: 'fleet-sync' }],
  };

  const model = buildWarRoomModel(state, liveCtx, manifests, 'bi');
  assert.equal(model.armyUnits.length, 4);
  assert.equal(model.armyUnits[3].id, 'optionskit');

  for (const lang of ['bi', 'vi', 'en']) {
    for (const [cols, rows] of [[140, 38], [90, 30]]) {
      for (const studyOpen of [false, true]) {
        const frame = renderWarRoomCanvas(state, { cols, rows, lang, liveCtx, env: { NO_COLOR: '1' }, selectedUnitIdx: 3, studyOpen });
        const lines = frame.split('\n');
        assert.equal(lines.length, rows, `rows mismatch for ${lang} ${cols}x${rows}`);
        for (const l of lines) {
          assert.ok(displayWidth(stripAnsi(l)) <= cols, `line overflow (${displayWidth(stripAnsi(l))} > ${cols}) in ${lang} ${cols}x${rows}`);
        }
        // Verify footer lines are rendered at the bottom and bottom box border sits directly above footer (no torn gap)
        assert.ok(lines[lines.length - 2].includes('[1]'), `missing sopBar in ${lang} ${cols}x${rows}`);
        assert.ok(lines[lines.length - 1].includes('[v]'), `missing ctrlBar in ${lang} ${cols}x${rows}`);
        assert.ok(lines[lines.length - 3].startsWith('╰'), `bottom box border torn in ${lang} ${cols}x${rows}`);
        if (studyOpen) assert.ok(frame.includes('STUDY UNIT: OptionsKit'));
        else assert.ok(frame.includes('UNFILLABLE'));
      }
    }
  }
});

test('qk-tui-doctrine handles null inputs safely and reports truthful QUEUED vs DISPATCHED & SRE WATCH statuses', () => {
  assert.equal(deriveUnitPosture(null).code, 'STANDBY');
  assert.ok(Array.isArray(buildDoctrineLessons(null, null, null, 'bi')));
  const mNull = buildWarRoomModel(null, null, [null], 'bi');
  assert.equal(mNull.armyUnits.length, 3);

  const mQueued = buildWarRoomModel(
    { dossier: { fastTrackBugsP0: [{ eventType: 'LINTER_VIOLATION' }] }, nodes: [{ nodeId: 'thong', ageLevel: 'CRITICAL' }], triage: { activeDispatches: [], issues24h: 0, staleStreaks: { thong: 1 } } },
    {},
    null,
    'bi',
  );
  assert.ok(mQueued.agents.debugger.startsWith('QUEUED'));
  assert.ok(mQueued.agents.sre.startsWith('WATCH'));
});

test('loadCanvasState reads triage-dispatch-state.json and *.kit.json manifests safely', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-warroom-data-'));
  const nowMs = 1797325000000;
  fs.writeFileSync(path.join(tmp, 'triage-dispatch-state.json'), JSON.stringify({
    dispatchedKeys: { 'k:1': nowMs - 1000 },
    issueTimestampsMs: [nowMs - 5000],
    staleStreaks: { thong: 2 },
  }));
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const st = loadCanvasState({ repoRoot, env: { ...process.env, QUANTKIT_STATE_DIR: tmp, QUANTKIT_FLEET_LAKE_DIR: tmp }, nowMs });
  assert.equal(st.triage.issues24h, 1);
  assert.equal(st.triage.staleStreaks.thong, 2);
  assert.ok(st.kitManifests.length >= 3);
  assert.equal(st.kitManifests[0].doctrine.role, 'CHINH');
  fs.rmSync(tmp, { recursive: true, force: true });
});
