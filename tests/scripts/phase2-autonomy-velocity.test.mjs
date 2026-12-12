import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  evaluateSupervisorPreflight,
  touchHandoffHeartbeat,
} from '../../scripts/polykit-metal/poly-supervisor-preflight.mjs';
import { discoverEvergreenMissions } from '../../scripts/core-opt-evergreen-queue.mjs';
import { appendExperimentLedger } from '../../scripts/core-auto/experiment-ledger.mjs';
import { evaluateServiceHealth, DEFAULT_WATCHDOG_CONFIG } from '../../scripts/polykit-metal/desk-watchdog-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

test('P2-1: supervisor preflight sleeps on hw-brake and bypasses quiet watch turns up to 2x with heartbeat touch', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-preflight-'));
  try {
    const hwBrake = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'deep-tournament', consecutiveZeroTradeTurns: 0 },
      hw: { cpuCount: 10, load1: 52.0, vmPressure: 1, thermalThrottled: false },
      consecutiveHwBrakes: 0,
    });
    assert.equal(hwBrake.action, 'sleep-hw-brake');
    assert.match(hwBrake.reason, /hw-brake/);

    // Hard cap on consecutive hw-brake prevents infinite sleep starvation when vmPressure is normal
    const hwBrakeAfterCap = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'deep-tournament', consecutiveZeroTradeTurns: 0 },
      hw: { cpuCount: 10, load1: 52.0, vmPressure: 1, thermalThrottled: false },
      consecutiveHwBrakes: 1,
    });
    assert.equal(hwBrakeAfterCap.action, 'wake-llm');

    // Critical memory pressure (vmPressure=4) bypasses the consecutive hw-brake cap to protect the host
    const criticalVmBrake = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'deep-tournament', consecutiveZeroTradeTurns: 0 },
      hw: { cpuCount: 10, load1: 5.0, vmPressure: 4, thermalThrottled: false },
      consecutiveHwBrakes: 1,
    });
    assert.equal(criticalVmBrake.action, 'sleep-hw-brake');

    // Normal macOS I/O-wait loadavg (31.5 on 10 cores, vm=1) must NOT stall qwen-poly
    const normalLoad = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'deep-tournament', consecutiveZeroTradeTurns: 0 },
      hw: { cpuCount: 10, load1: 31.5, vmPressure: 1, thermalThrottled: false },
    });
    assert.equal(normalLoad.action, 'wake-llm');

    const bypass1 = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'watch', consecutiveZeroTradeTurns: 5, watchPositions: [] },
      hw: { cpuCount: 10, load1: 3.0, vmPressure: 1, thermalThrottled: false },
      consecutiveBypasses: 0,
    });
    assert.equal(bypass1.action, 'bypass-zero-candidate');

    const wakeAfterCap = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'watch', consecutiveZeroTradeTurns: 5, watchPositions: [] },
      hw: { cpuCount: 10, load1: 3.0, vmPressure: 1, thermalThrottled: false },
      consecutiveBypasses: 1,
    });
    assert.equal(wakeAfterCap.action, 'wake-llm');

    const bypassWithCalmOpen = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'watch', consecutiveZeroTradeTurns: 5, watchPositions: ['paper-1'] },
      hw: { cpuCount: 10, load1: 3.0, vmPressure: 1, thermalThrottled: false },
      consecutiveBypasses: 0,
      urgentAlertCount: 0,
    });
    assert.equal(bypassWithCalmOpen.action, 'bypass-zero-candidate');

    const wakeWithUrgentAlert = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'watch', consecutiveZeroTradeTurns: 5, watchPositions: ['paper-1'] },
      hw: { cpuCount: 10, load1: 3.0, vmPressure: 1, thermalThrottled: false },
      consecutiveBypasses: 0,
      urgentAlertCount: 1,
    });
    assert.equal(wakeWithUrgentAlert.action, 'wake-llm');

    // 0-token Execution Graph short-circuit (BAT_CHIEN) on AN_BINH or 0 tradeable candidates
    const batChienAnBinh = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'deep-tournament', consecutiveZeroTradeTurns: 0 },
      hw: { cpuCount: 10, load1: 3.0, vmPressure: 1, thermalThrottled: false },
      postureMode: 'AN_BINH',
      urgentAlertCount: 0,
      consecutiveBypasses: 0,
    });
    assert.equal(batChienAnBinh.action, 'short-circuit-bat-chien');
    assert.match(batChienAnBinh.reason, /bat-chien-an-binh/);

    const batChienZero = evaluateSupervisorPreflight({
      handoff: { recommendedNextMode: 'deep-tournament', consecutiveZeroTradeTurns: 0 },
      hw: { cpuCount: 10, load1: 3.0, vmPressure: 1, thermalThrottled: false },
      tradeableCandidateCount: 0,
      urgentAlertCount: 0,
      consecutiveBypasses: 0,
    });
    assert.equal(batChienZero.action, 'short-circuit-bat-chien');
    assert.match(batChienZero.reason, /bat-chien-zero-candidates/);

    const handoffPath = path.join(tmpDir, 'poly-next-input.json');
    fs.writeFileSync(handoffPath, JSON.stringify({ sessionSeq: 1, updatedAtMs: 1000 }));
    assert.equal(touchHandoffHeartbeat(handoffPath, 9999), true);
    const touched = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
    assert.equal(touched.updatedAtMs, 1000);
    assert.equal(touched.heartbeatAtMs, 9999);

    // Regression: polykit-metal.mjs must never call undefined `await sleep(...)`
    const polySrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'polykit-metal.mjs'), 'utf8');
    assert.doesNotMatch(polySrc, /\bawait\s+sleep\s*\(/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-2: alpha-first freezeChores suppresses TEST/MOD chores and experiment-ledger records 24h KPIs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-alpha-first-'));
  try {
    const prDir = path.join(tmpDir, 'src', 'desk', 'paper-recorder');
    fs.mkdirSync(path.join(prDir, '__tests__'), { recursive: true });
    fs.writeFileSync(path.join(prDir, 'big-module.ts'), `export function big(x: any) {\n${'  return x;\n'.repeat(350)}}\n`);

    const normal = discoverEvergreenMissions(tmpDir, { maxFindings: 6, freezeChores: false });
    assert.ok(normal.some((m) => m.id.startsWith('EVERGREEN-TEST-') || m.id.startsWith('EVERGREEN-MOD-')));

    const frozen = discoverEvergreenMissions(tmpDir, { maxFindings: 6, freezeChores: true });
    assert.equal(frozen.some((m) => m.id.startsWith('EVERGREEN-TEST-') || m.id.startsWith('EVERGREEN-MOD-')), false);
    assert.ok(frozen.some((m) => m.id.startsWith('EVERGREEN-TYPE-')));

    // Experiment ledger JSONL snapshot from read-only SQLite + handoff
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const nowMs = Date.now();
    fs.writeFileSync(path.join(dataDir, 'poly-next-input.json'), JSON.stringify({ consecutiveZeroTradeTurns: 7 }));
    const dbPath = path.join(dataDir, 'paper-trades.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE paper_trades_v3 (
        id TEXT PRIMARY KEY, pnl REAL, clv_bps REAL, est_prob REAL, resolved_outcome TEXT,
        status TEXT, mode TEXT, closed_at INTEGER
      );
    `);
    // YES resolved win (pYes=0.75, y=1 -> 0.0625), NO resolved win (pYes=0.25, y=0 -> 0.0625), plus early-exit NULL outcome (ignored)
    db.prepare('INSERT INTO paper_trades_v3 VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      't1', 12.5, 420, 0.75, 'YES', 'closed', 'active', nowMs - 3600_000,
    );
    db.prepare('INSERT INTO paper_trades_v3 VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      't2', 8.0, 220, 0.25, 'NO', 'closed', 'active', nowMs - 1800_000,
    );
    db.prepare('INSERT INTO paper_trades_v3 VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      't3', -2.0, -40, 0.60, null, 'closed', 'active', nowMs - 900_000,
    );
    db.close();

    const prevEnv = process.env.PAPER_TRADES_DB;
    process.env.PAPER_TRADES_DB = dbPath;
    try {
      const ledgerPath = appendExperimentLedger(tmpDir, { headSha: 'abc12345', branch: 'qwen4/core-auto' }, nowMs);
      assert.ok(ledgerPath && fs.existsSync(ledgerPath));
      const row = JSON.parse(fs.readFileSync(ledgerPath, 'utf8').trim());
      assert.equal(row.headSha, 'abc12345');
      assert.equal(row.liveKpis24h.zeroTradeStreak, 7);
      assert.equal(row.liveKpis24h.avgClvBps24h, 200);
      assert.equal(row.liveKpis24h.closedBrier24h, 0.0625);
      assert.equal(row.liveKpis24h.modernClosedPnlUsd24h, 18.5);
    } finally {
      if (prevEnv === undefined) delete process.env.PAPER_TRADES_DB;
      else process.env.PAPER_TRADES_DB = prevEnv;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-4: core-safety-guard escalates to C6_WAVE_ABORT after 3 loop trips & desk-watchdog decays DEGRADED_HALT after 30m', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-breakers-'));
  try {
    const guardPath = path.join(REPO_ROOT, 'scripts', 'core-auto', 'hooks', 'core-safety-guard.cjs');
    const runBash = (command) =>
      spawnSync(process.execPath, [guardPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
        encoding: 'utf8',
        env: { ...process.env, QWEN_CODE_STATE_DIR: tmpDir },
      });

    // Calls 1, 2 pass; call 3 trips loopTrips=1; call 4 trips loopTrips=2; call 5 trips C6_WAVE_ABORT (loopTrips=3)
    assert.equal(runBash('echo loop-test').status, 0);
    assert.equal(runBash('echo loop-test').status, 0);
    const t1 = runBash('echo loop-test');
    assert.equal(t1.status, 2);
    assert.match(t1.stderr, /C6_REPEAT_TOOL_LOOP/);
    const t2 = runBash('echo loop-test');
    assert.equal(t2.status, 2);
    assert.match(t2.stderr, /C6_REPEAT_TOOL_LOOP/);
    const t3 = runBash('echo loop-test');
    assert.equal(t3.status, 2);
    assert.match(t3.stderr, /C6_WAVE_ABORT/);
    assert.ok(fs.existsSync(path.join(tmpDir, 'wave-abort.json')));

    // An Edit call must be DENIED while wave-abort.json is active (no stray unverified edits or guard bypass)
    const editRes = spawnSync(process.execPath, [guardPath], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/desk/paper-recorder/foo.ts' } }),
      encoding: 'utf8',
      env: { ...process.env, QWEN_CODE_STATE_DIR: tmpDir },
    });
    assert.equal(editRes.status, 2);
    assert.match(editRes.stderr, /C6_WAVE_ABORT/);
    assert.equal(runBash('echo after-edit-bypass').status, 2);

    // core-auto-relay.cjs Stop hook fast-exits in 0 retries when wave-abort.json is active
    const relayPath = path.join(REPO_ROOT, 'scripts', 'core-auto', 'hooks', 'core-auto-relay.cjs');
    const stopRes = spawnSync(process.execPath, [relayPath], {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'abort-sess' }),
      encoding: 'utf8',
      env: {
        ...process.env,
        QWEN_CODE_STATE_DIR: tmpDir,
        QWEN_CODE_DISABLE_ROTATION_KILL: '1',
      },
    });
    assert.equal(stopRes.status, 0);
    assert.deepEqual(JSON.parse(stopRes.stdout.trim()), { continue: true });
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'relay-core.json'), 'utf8')).pausedReason, 'c6-wave-abort');

    // poly-risk-guard.cjs blocks --skip-clob-check in live desk turns
    const riskGuardPath = path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'hooks', 'poly-risk-guard.cjs');
    const skipRes = spawnSync(process.execPath, [riskGuardPath], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: {
          command: 'poly-ledger add --market 0x1234567890abcdef --side YES --size 15 --price 0.45 --prob 0.60 --confidence 0.75 --theme macro --thesis "Testing skip clob flag" --skip-clob-check',
        },
      }),
      encoding: 'utf8',
    });
    assert.equal(skipRes.status, 2);
    assert.match(skipRes.stderr, /P3_SKIP_CLOB_FORBIDDEN/);

    // Step 2: Devil Gate max_hops=1 enforcement on real CLI command `poly-ledger devil` (calls 1 & 2 pass, call 3 blocked)
    const runDevil = () =>
      spawnSync(process.execPath, [riskGuardPath], {
        input: JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'poly-ledger devil --market 0xdeadbeef123456 --side YES' },
        }),
        encoding: 'utf8',
        env: { ...process.env, POLYKIT_STATE_DIR: tmpDir },
      });
    assert.equal(runDevil().status, 0);
    assert.equal(runDevil().status, 0);
    const hop3 = runDevil();
    assert.equal(hop3.status, 2);
    assert.match(hop3.stderr, /P13_DEVIL_MAX_HOPS_EXCEEDED/);

    // Expired guard + expired wave-abort (>10m old) resets so a future wave is never permanently locked out
    const guardJson = path.join(tmpDir, 'bash-loop-guard.json');
    const abortJson = path.join(tmpDir, 'wave-abort.json');
    fs.writeFileSync(guardJson, JSON.stringify({ history: [{ cmd: 'echo old', ts: 1 }], loopTrips: 3, updatedAtMs: 1 }));
    fs.writeFileSync(abortJson, JSON.stringify({ code: 'C6_WAVE_ABORT', loopTrips: 3, abortedAtMs: 1 }));
    assert.equal(runBash('echo fresh-wave').status, 0);

    // New Phase 2 harness scripts are protected from Bash mutation
    assert.equal(runBash('rm -f scripts/core-auto/experiment-ledger.mjs').status, 2);
    assert.equal(runBash('echo x > scripts/polykit-metal/poly-supervisor-preflight.mjs').status, 2);

    // Watchdog 30m degraded-cooldown auto-decay
    const baseMs = Date.UTC(2026, 11, 12, 10, 0, 0);
    const fiveRestarts = [baseMs - 25 * 60_000, baseMs - 20 * 60_000, baseMs - 15 * 60_000, baseMs - 10 * 60_000, baseMs - 5 * 60_000];
    const halted = evaluateServiceHealth({
      name: 'poly',
      alive: false,
      restartTimestamps: fiveRestarts,
      nowMs: baseMs,
      config: DEFAULT_WATCHDOG_CONFIG,
    });
    assert.equal(halted.status, 'DEGRADED_HALT');
    assert.match(halted.reason, /retryIn=/);

    const recoveredProbe = evaluateServiceHealth({
      name: 'poly',
      alive: false,
      restartTimestamps: fiveRestarts,
      nowMs: baseMs + 26 * 60_000, // 31m since lastRestartMs -> exceeds 30m degradedCooldownMs
      config: DEFAULT_WATCHDOG_CONFIG,
    });
    assert.equal(recoveredProbe.status, 'RECOVERING');
    assert.equal(recoveredProbe.action, 'restart');
    assert.match(recoveredProbe.reason, /degraded-cooldown-probe/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
