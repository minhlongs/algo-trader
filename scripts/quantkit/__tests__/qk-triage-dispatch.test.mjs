import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeFleetTelemetry } from '../fleet-telemetry-normalizer.mjs';
import { sendAlert } from '../qk-alert.mjs';
import { dispatchFleetTriage } from '../qk-triage-dispatch.mjs';
import { loadPolyKitDetail } from '../qk-tui-kit-data.mjs';
import { buildDataTrustBadges } from '../qk-tui-command.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizer ignores empty findings[] and L3 advisory, emits BUG_P0 only for real L1/L2 or ERROR/CRITICAL', () => {
  const lakeDir = mkTmp('qk-norm-p0-');
  const nodeDir = path.join(lakeDir, 'nodes', 'node1-local');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'manifest.json'), JSON.stringify({ nodeId: 'node1-local', gitHeadSha: 'abc1234', exportedAtMs: Date.now() }));
  const lines = [
    'null',
    '42',
    '"primitive"',
    JSON.stringify({ ts: '2026-12-15T08:00:00Z', sessionId: 's1', findings: [] }),
    JSON.stringify({ ts: '2026-12-15T08:01:00Z', sessionId: 's2', findings: [{ code: 'L3_IGNORED_THU_QUAN', severity: 'INFO', note: 'advisory only' }] }),
    JSON.stringify({ ts: '2026-12-15T08:01:30Z', sessionId: 's2b', findings: [{ code: 'L2_MISSING_SUMMARY', severity: 'advisory', note: 'format hint only' }] }),
    JSON.stringify({ ts: '2026-12-15T08:02:00Z', sessionId: 's3', findings: [{ code: 'L1_MARGIN_BREACH', severity: 'ERROR', marketId: 'mkt-1' }] }),
    JSON.stringify({ tsMs: 1797321720000, level: 'L2', marketId: 'mkt-2' }),
    JSON.stringify({ tsMs: 1797321730000, note: 'missing level/code should not default to L1' }),
  ];
  fs.writeFileSync(path.join(nodeDir, 'poly-quant-linter.jsonl'), lines.join('\n') + '\n');

  const res = normalizeFleetTelemetry({ lakeDir });
  const p0 = res.events.filter((e) => e.severity === 'BUG_P0');
  assert.equal(p0.length, 2);
  assert.deepEqual(
    p0.map((e) => `${e.regimeBucket}:${e.instrument}`).sort(),
    ['L1_MARGIN_BREACH:mkt-1', 'L2:mkt-2'],
  );
  fs.rmSync(lakeDir, { recursive: true, force: true });
});

test('PolyKit legacy hud-state.json shows DAEMON trust badge when pause-poly is replaced-by-poly-quant-daemon', () => {
  const dir = mkTmp('qk-hud-legacy-');
  const nowMs = 1797322000000;
  fs.writeFileSync(path.join(dir, 'quant-daemon.json'), JSON.stringify({ updatedAtMs: nowMs - 5000, trackedMarkets: 10 }));
  fs.writeFileSync(path.join(dir, 'hud-state.json'), JSON.stringify({ equity: 1000, updatedAtMs: nowMs - 21 * 3600 * 1000 }));
  fs.writeFileSync(path.join(dir, 'pause-poly'), 'replaced-by-poly-quant-daemon\n');

  const polyDetail = loadPolyKitDetail({}, { env: { ...process.env, POLYKIT_STATE_DIR: dir, QUANTKIT_FLEET_LAKE_DIR: dir }, nowMs });
  assert.equal(polyDetail.hudLegacyReplaced, true);
  const trust = buildDataTrustBadges({}, { polyDetail }, nowMs);
  assert.equal(trust.hud.label, 'DAEMON');
  assert.equal(trust.hud.colorKey, 'accent');
  assert.equal(trust.hud.age, '5s');

  // Unhealthy daemon staleness must NOT be masked as accent DAEMON
  const deadTrust = buildDataTrustBadges({}, { polyDetail: { ...polyDetail, daemonUpdatedAtMs: nowMs - 3 * 3600 * 1000 } }, nowMs);
  assert.equal(deadTrust.hud.label, 'DEAD');
  assert.equal(deadTrust.hud.colorKey, 'red');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('qk-alert supports BUG_P0 with per-dedupKey 6h cooldown and 0600 Telegram config', async () => {
  const dir = mkTmp('qk-alert-p0-');
  const cfgPath = path.join(dir, 'alert.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ telegramBotToken: '123456:TESTTOKEN', telegramChatId: '999' }), { mode: 0o600 });
  fs.chmodSync(cfgPath, 0o600);

  const posted = [];
  const fakeFetch = async (url, opts) => {
    posted.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  };
  const nowMs = 1797322000000;
  const r1 = await sendAlert({
    event: 'BUG_P0',
    dedupKey: 'polykit:linter:L1:mkt-1',
    message: 'P0 bug 1',
    cooldownSec: 6 * 3600,
    stateDir: dir,
    configPath: cfgPath,
    fetchImpl: fakeFetch,
    env: { ...process.env, QK_ALERT_NO_OSASCRIPT: '1' },
    nowMs,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.deduplicated, false);
  assert.equal(r1.telegramSent, true);

  const r2 = await sendAlert({
    event: 'BUG_P0',
    dedupKey: 'polykit:linter:L1:mkt-1',
    message: 'P0 bug 1 repeat',
    cooldownSec: 6 * 3600,
    stateDir: dir,
    configPath: cfgPath,
    fetchImpl: fakeFetch,
    env: { ...process.env, QK_ALERT_NO_OSASCRIPT: '1' },
    nowMs: nowMs + 60_000,
  });
  assert.equal(r2.deduplicated, true);

  const r3 = await sendAlert({
    event: 'BUG_P0',
    dedupKey: 'hf:residual:BTC',
    message: 'P0 bug 2 different key',
    cooldownSec: 6 * 3600,
    stateDir: dir,
    configPath: cfgPath,
    fetchImpl: fakeFetch,
    env: { ...process.env, QK_ALERT_NO_OSASCRIPT: '1' },
    nowMs: nowMs + 60_000,
  });
  assert.equal(r3.deduplicated, false);
  assert.equal(posted.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dispatchFleetTriage routes P0->debugger, persistent stale->trading-sre, deduplicates, and caps at 2 issues/24h', async () => {
  const dir = mkTmp('qk-triage-');
  const nowMs = 1797322000000;
  const alerts = [];
  const issues = [];
  const fakeAlert = async (opts) => {
    alerts.push(opts);
    return { ok: true, deduplicated: false };
  };
  const fakeIssue = async (opts) => {
    issues.push(opts);
    return { ok: true, created: true, url: `https://example.test/issues/${issues.length}` };
  };

  const dossier = {
    fastTrackBugsP0: [
      { dedupKey: 'k:p0:1', kit: 'polykit', nodeId: 'node1-local', eventType: 'LINTER_VIOLATION', instrument: 'm1', rootCauseTag: 'EXECUTION_BUG' },
      { dedupKey: 'k:p0:2', kit: 'hyperforestkit', nodeId: 'node1-local', eventType: 'EXECUTION_FAULT', instrument: 'BTC', rootCauseTag: 'EXECUTION_BUG' },
      { dedupKey: 'k:p0:3', kit: 'hyperforestkit', nodeId: 'thong', eventType: 'EXECUTION_FAULT', instrument: 'ETH', rootCauseTag: 'EXECUTION_BUG' },
    ],
  };

  // Tick 1: 3 P0s -> 2 issues created, 3rd capped + storm alert; stale node streak=1 (not yet dispatched)
  const r1 = await dispatchFleetTriage({
    dossier,
    syncNodes: [{ nodeId: 'thong', ok: false, reason: 'ssh_timeout' }],
    stateDir: dir,
    nowMs,
    maxIssuesPer24h: 2,
    sendAlertImpl: fakeAlert,
    createIssueImpl: fakeIssue,
    env: { ...process.env, QK_TRIAGE_GH_ISSUES: '1' },
  });
  assert.equal(r1.issuesCreated.length, 2);
  assert.equal(r1.suppressedByCap, 1);
  assert.ok(issues[0].labels.includes('agent:debugger'));
  assert.ok(alerts.some((a) => a.dedupKey === 'triage-storm-cap'));

  // Tick 2 (15m later): P0s suppressed by 6h cooldown; stale node hits streak=2 -> routed to trading-sre
  const r2 = await dispatchFleetTriage({
    dossier,
    syncNodes: [{ nodeId: 'thong', ok: false, reason: 'ssh_timeout' }],
    stateDir: dir,
    nowMs: nowMs + 15 * 60 * 1000,
    maxIssuesPer24h: 2,
    sendAlertImpl: fakeAlert,
    createIssueImpl: fakeIssue,
    env: { ...process.env, QK_TRIAGE_GH_ISSUES: '1' },
  });
  assert.equal(r2.suppressedByCooldown, 3);
  assert.equal(r2.alertsSent.length, 1);
  assert.equal(r2.alertsSent[0].agent, 'trading-sre');
  assert.equal(r2.suppressedByCap, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const HAS_REPO_ESLINT = fs.existsSync(path.join(REPO_ROOT, 'node_modules', 'eslint'));

test('core-opt-metrics surfaces real fastTrackBugsP0 as Priority #1 PM-P0-* finding with weight 100', { skip: !HAS_REPO_ESLINT ? 'eslint not installed (zero-dep release CI)' : false }, () => {
  const dir = mkTmp('qk-metrics-p0-');
  const dossierPath = path.join(dir, 'latest-research-dossier.json');
  fs.writeFileSync(dossierPath, JSON.stringify({
    generatedAt: '2026-12-15T08:00:00Z',
    nodeSummaries: [{ nodeId: 'node1-local' }],
    fastTrackBugsP0: [
      { eventId: 'evt001', dedupKey: 'hf:fault:BTC', kit: 'hyperforestkit', nodeId: 'node1-local', eventType: 'EXECUTION_FAULT', instrument: 'BTC', rootCauseTag: 'EXECUTION_BUG' },
      { eventId: 'evt002', dedupKey: 'hf:fault:BTC', kit: 'hyperforestkit', nodeId: 'node1-local', eventType: 'EXECUTION_FAULT', instrument: 'BTC', rootCauseTag: 'EXECUTION_BUG' },
    ],
    statDriftClusters: [],
    nearMissClusters: [],
  }));

  const scriptPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'core-opt-metrics.mjs');
  const raw = execFileSync(process.execPath, ['--no-warnings', scriptPath, '--json', '--db', path.join(dir, 'nonexistent.db')], {
    encoding: 'utf8',
    env: { ...process.env, QUANTKIT_FLEET_DOSSIER_PATH: dossierPath },
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.fleetP0Score, 100);
  assert.ok(parsed.postmortem.findings.length >= 1);
  assert.equal(parsed.postmortem.findings[0].id, 'PM-P0-evt001');
  assert.equal(parsed.postmortem.findings[0].agent, 'debugger');
  assert.ok(parsed.debtScore >= 100);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dispatchFleetTriage sanitizes dedupKey/body, handles gh already_open & failures, ignores null exportedAtMs, and resets stale streak', async () => {
  const dir = mkTmp('qk-triage-edge-');
  const nowMs = 1797322000000;
  const ghCalls = [];
  const fakeAlert = async () => ({ ok: true, deduplicated: false });

  // 1) gh throws -> issuesFailed recorded, dispatchedKeys NOT locked so next tick can retry
  const rFail = await dispatchFleetTriage({
    dossier: {
      fastTrackBugsP0: [{
        dedupKey: 'poly:"inject" `bot123:SECRET_TOKEN`',
        kit: 'polykit',
        nodeId: 'node1',
        eventType: 'LINTER_VIOLATION',
        instrument: 'mkt`bot123:SECRET_TOKEN`',
        rootCauseTag: 'EXECUTION_BUG',
      }],
    },
    syncNodes: [{ nodeId: 'node1', ok: true, exportedAtMs: null }],
    stateDir: dir,
    nowMs,
    sendAlertImpl: fakeAlert,
    execFileSyncImpl: (_bin, args) => {
      ghCalls.push(args);
      throw new Error('gh ENOENT');
    },
    env: { ...process.env, QK_TRIAGE_GH_ISSUES: '1' },
  });
  assert.equal(rFail.issuesFailed.length, 1);
  assert.equal(rFail.candidates, 1); // null exportedAtMs with ok:true was NOT treated as stale
  const searchArg = ghCalls[0][ghCalls[0].indexOf('--search') + 1];
  assert.ok(!searchArg.includes('SECRET_TOKEN'));
  assert.equal((searchArg.match(/"/g) || []).length, 2); // only outer quotes

  // 2) Next tick: gh list returns already_open -> does not create duplicate issue, locks cooldown
  const rOpen = await dispatchFleetTriage({
    dossier: {
      fastTrackBugsP0: [{
        dedupKey: 'poly:"inject" `bot123:SECRET_TOKEN`',
        kit: 'polykit',
        nodeId: 'node1',
        eventType: 'LINTER_VIOLATION',
        instrument: 'mkt`bot123:SECRET_TOKEN`',
        rootCauseTag: 'EXECUTION_BUG',
      }],
    },
    syncNodes: [{ nodeId: 'thong', ok: false, reason: 'timeout' }],
    stateDir: dir,
    nowMs: nowMs + 60_000,
    sendAlertImpl: fakeAlert,
    execFileSyncImpl: () => JSON.stringify([{ number: 999, url: 'https://example.test/issues/999' }]),
    env: { ...process.env, QK_TRIAGE_GH_ISSUES: '1' },
  });
  assert.equal(rOpen.issuesCreated.length, 0);
  assert.equal(rOpen.issuesFailed.length, 0);

  // 3) Stale node recovers -> streak resets to 0
  await dispatchFleetTriage({
    dossier: { fastTrackBugsP0: [] },
    syncNodes: [{ nodeId: 'thong', ok: true, exportedAtMs: nowMs + 120_000 }],
    stateDir: dir,
    nowMs: nowMs + 120_000,
    sendAlertImpl: fakeAlert,
    env: { ...process.env, QK_TRIAGE_GH_ISSUES: '0' },
  });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'triage-dispatch-state.json'), 'utf8'));
  assert.equal(saved.staleStreaks.thong, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
