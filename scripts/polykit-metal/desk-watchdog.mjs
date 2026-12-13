#!/usr/bin/env node
/**
 * desk-watchdog.mjs — Out-of-Process Institutional Self-Healing Watchdog (< 198 LOC).
 *
 * Monitors `:8091`/`:8090` backend (with 3-tick hysteresis + 8s timeout), `qwen-poly`
 * (15m zombie guard), and `qwen-code` (45m wave-stall guard) every 30s.
 * Respects `pause-all` / `pause-poly` / `pause-core`, enforces exponential backoff &
 * 5/hr anti-thrash cap, writes atomic `data/watchdog-status.json`, and fires macOS alerts.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WATCHDOG_CONFIG,
  computeDeterministicJitterMs,
  evaluateWatchdogTick,
  pruneRestartWindow,
  shouldRunMultiAssetShadowScan,
} from './desk-watchdog-core.mjs';
import {
  maybeExportFleetTelemetry,
  maybePollRemoteKillSwitch,
} from './fleet-watchdog-hooks.mjs';

let activeMultiAssetPid = 0;
const daemonBootMs = Date.now();
const fleetHookState = { telemetryPid: 0, manifestInFlight: false };

function killProcessGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(-pid, signal); } catch {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePaths() {
  let repoRoot = path.resolve(__dirname, '..', '..');
  try {
    const common = execFileSync('git', ['-C', __dirname, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    repoRoot = path.dirname(path.resolve(__dirname, common));
  } catch { /* fallback */ }
  const user = (() => { try { return (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_'); } catch { return 'op'; } })();
  const stateDir = path.resolve(
    process.env.POLYKIT_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'polykit-metal', 'state'),
  );
  const codeStateDir = path.join(os.tmpdir(), `qwen-code-${user}`);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(stateDir);
  if (st.isSymbolicLink() || !st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
    throw new Error(`Unsafe watchdog stateDir: ${stateDir}`);
  }
  try { fs.chmodSync(stateDir, 0o700); } catch { /* ignore */ }
  return {
    repoRoot, stateDir,
    pidPath: path.join(stateDir, 'desk-watchdog.pid'),
    logPath: path.join(stateDir, 'desk-watchdog.log'),
    historyPath: path.join(stateDir, 'desk-watchdog-history.json'),
    statusPath: path.join(repoRoot, 'data', 'watchdog-status.json'),
    handoffPath: path.join(repoRoot, 'data', 'poly-next-input.json'),
    coreHandoffPath: path.join(repoRoot, 'data', 'core-next-input.json'),
    coreChainPath: path.join(codeStateDir, 'chain-core.json'),
    coreUiPidPath: path.join(codeStateDir, 'qwen-code-ui.pid'),
    pauseAllPath: path.join(stateDir, 'pause-all'), pausePolyPath: path.join(stateDir, 'pause-poly'),
    pauseCorePath: path.join(codeStateDir, 'pause-core'), pauseCodePath: path.join(codeStateDir, 'pause-code'),
    polyTrackerPath: path.join(stateDir, 'relay-poly.json'), codeTrackerPath: path.join(codeStateDir, 'relay-core.json'),
    polyScript: path.join(repoRoot, 'scripts', 'polykit-metal', 'polykit-metal.mjs'),
    codeScript: path.join(repoRoot, 'scripts', 'core-auto', 'qwen-code.mjs'),
  };
}

const readJsonSafe = (p, fb = {}) => { try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fb; } catch { return fb; } };
const mtimeMsSafe = (p) => { try { return fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0; } catch { return 0; } };
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const logLine = (paths, msg) => {
  try {
    if (fs.existsSync(paths.logPath) && fs.statSync(paths.logPath).size >= MAX_LOG_BYTES) {
      try { fs.renameSync(paths.logPath, `${paths.logPath}.1`); } catch { /* ignore */ }
    }
    fs.appendFileSync(paths.logPath, `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch { /* ignore */ }
};

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function findPids(pattern) {
  const res = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8', timeout: 5000 });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout.trim().split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
}

function isWatchdogPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); } catch { return false; }
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
  return res.status === 0 && /desk-watchdog\.mjs\s+daemon/.test(String(res.stdout || ''));
}

async function probeBackendHealth() {
  try { if ((await fetch('http://127.0.0.1:8091/health', { signal: AbortSignal.timeout(8000) })).ok) return true; } catch { /* fallback */ }
  try {
    const gwOk = (await fetch('http://127.0.0.1:8091/gateway/health', { signal: AbortSignal.timeout(3000) })).ok;
    const llamaOk = gwOk && (await fetch('http://127.0.0.1:8090/health', { signal: AbortSignal.timeout(6000) })).ok;
    if (llamaOk) return true;
  } catch { /* down or wedged */ }
  return false;
}

function notifyDegradedHalt(message) {
  if (process.platform !== 'darwin') return;
  try {
    const safe = String(message).replace(/[\r\n]+/g, ' ').slice(0, 180);
    spawnSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "PolyKit v4 WATCHDOG HALT"', '-e', 'end run', safe], { timeout: 5000 });
  } catch { /* non-fatal */ }
}

function sleepSyncMs(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, Math.max(1, ms));
}

function terminateTree(pids) {
  if (!Array.isArray(pids) || pids.length === 0) return;
  for (const pid of pids) {
    try { spawnSync('pkill', ['-TERM', '-P', String(pid)], { timeout: 3000 }); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const stillAlive = pids.filter((pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    if (stillAlive.length === 0) return;
    sleepSyncMs(150);
  }
  for (const pid of pids) {
    try { spawnSync('pkill', ['-KILL', '-P', String(pid)], { timeout: 2000 }); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

function maybeTriggerMultiAssetShadowScan(paths, history, nowMs, pauseAll, halted) {
  const lastRunMs = Number(history.lastMultiAssetScanMs || 0);
  const jitterMs = computeDeterministicJitterMs(`${os.hostname()}:${paths.repoRoot}`, 300_000);
  if (!shouldRunMultiAssetShadowScan({ nowMs, lastRunMs, bootMs: daemonBootMs, jitterMs, paused: pauseAll, halted, inFlight: activeMultiAssetPid > 0 })) {
    return;
  }
  try {
    const compiledCli = path.join(paths.repoRoot, 'dist', 'desk', 'cli', 'cashclaw-cli.js');
    const spawnArgs = fs.existsSync(compiledCli)
      ? ['--no-warnings', compiledCli, 'paper-ledger', 'multi-asset-scan', '--live', '--record-shadow']
      : ['--import', 'tsx', 'src/desk/cli/cashclaw-cli.ts', 'paper-ledger', 'multi-asset-scan', '--live', '--record-shadow'];
    const child = spawn(process.execPath, spawnArgs, { cwd: paths.repoRoot, detached: true, stdio: 'ignore' });
    const pid = Number(child.pid || 0);
    if (pid <= 1) return;
    activeMultiAssetPid = pid;
    history.lastMultiAssetScanMs = nowMs;
    let settled = false;
    let killEscalator = null;
    const done = (tag) => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      if (killEscalator) clearTimeout(killEscalator);
      if (activeMultiAssetPid === pid) activeMultiAssetPid = 0;
      logLine(paths, `[MULTI-ASSET] ${tag}`);
    };
    const termTimer = setTimeout(() => {
      killProcessGroup(pid, 'SIGTERM');
      killEscalator = setTimeout(() => { killProcessGroup(pid, 'SIGKILL'); done('timeout-sigkill'); }, 5_000);
    }, 25_000);
    child.once('close', (code) => done(`exit=${code ?? 'sig'}`));
    child.once('error', (err) => done(`err=${err?.message || err}`));
  } catch (err) {
    activeMultiAssetPid = 0;
    logLine(paths, `[MULTI-ASSET] spawn-err=${err?.message || err}`);
  }
}

async function runTick(paths, { executeRecovery = true, writeStatus = executeRecovery } = {}) {
  const nowMs = Date.now();
  const history = readJsonSafe(paths.historyPath, { backend: [], poly: [], code: [], backendFailures: 0, lastAlertMs: 0 });
  const pauseAll = fs.existsSync(paths.pauseAllPath);
  const polyTracker = readJsonSafe(paths.polyTrackerPath, {});
  const codeTracker = readJsonSafe(paths.codeTrackerPath, {});
  const handoff = readJsonSafe(paths.handoffPath, {});

  const backendAlive = await probeBackendHealth();
  const backendFailures = backendAlive ? 0 : Number(history.backendFailures || 0) + 1;
  const polyPids = findPids('polykit-metal\\.mjs ui');
  const readSlotPid = (pidFile) => {
    try {
      if (!fs.existsSync(pidFile)) return null;
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 1) return null;
      const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 }).trim();
      return /qwen-code\.mjs/.test(cmd) ? pid : null;
    } catch {
      return null;
    }
  };
  const slot1Pid = readSlotPid(paths.coreUiPidPath);
  const codePids = slot1Pid ? [slot1Pid] : findPids('qwen-code\\.mjs ui$');
  const slot2Dir = path.join(path.dirname(paths.coreUiPidPath), 'slot-2');
  const slot2PidFile = path.join(slot2Dir, 'qwen-code-ui.pid');
  const slot2Pid = readSlotPid(slot2PidFile);
  // Slot 2 is strictly opt-in via POLYKIT_CODE_SLOTS (1-tab peak-speed default; never auto-spawn from leftover worktree dir)
  const slot2Enabled = Boolean(process.env.POLYKIT_CODE_SLOTS?.includes('2'));
  const polyUpdatedAtMs = Math.max(Number(handoff.updatedAtMs || 0), Number(handoff.heartbeatAtMs || 0));
  const polyStaleSec = polyUpdatedAtMs > 0 ? Math.max(0, Math.round((nowMs - polyUpdatedAtMs) / 1000)) : null;
  const codeIntentionallyIdle = codeTracker.pausedReason === 'idle-no-alpha-hypotheses';
  const codeProgressMs = Math.max(
    mtimeMsSafe(paths.coreChainPath),
    mtimeMsSafe(paths.coreHandoffPath),
    mtimeMsSafe(paths.coreUiPidPath),
  );
  const codeStaleSec =
    !codeIntentionallyIdle && codeProgressMs > 0
      ? Math.max(0, Math.round((nowMs - codeProgressMs) / 1000))
      : null;

  const codeEnabled =
    process.env.POLYKIT_WATCH_CODE === '1' ||
    codePids.length > 0 ||
    fs.existsSync(path.join(paths.repoRoot, '.worktrees', 'qwen4-core-auto'));
  const codePaused =
    !codeEnabled || pauseAll || fs.existsSync(paths.pauseCorePath) || fs.existsSync(paths.pauseCodePath);

  const tick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: backendAlive, paused: pauseAll, consecutiveFailures: backendFailures },
    poly: { alive: polyPids.length > 0, paused: pauseAll || fs.existsSync(paths.pausePolyPath), staleSec: polyStaleSec, hardwareEmergency: polyTracker.pausedReason === 'hardware-emergency-low-disk' },
    code: { alive: codePids.length > 0, paused: codePaused, staleSec: codeStaleSec, hardwareEmergency: codeTracker.pausedReason === 'hardware-emergency-low-disk' },
    restartHistory: history,
    config: DEFAULT_WATCHDOG_CONFIG,
  });

  if (executeRecovery) {
    // Prune expired hourly restart timestamps on every tick so restart budgets decay automatically
    for (const k of ['backend', 'poly', 'code', 'code_2']) {
      if (Array.isArray(history[k])) history[k] = pruneRestartWindow(history[k], nowMs);
    }
    history.backendFailures = backendFailures;
    const recover = (key, pids, scriptPath, args, timeoutMs = 45_000) => {
      const pruned = pruneRestartWindow(history[key] || [], nowMs);
      // After 30m degraded-cooldown probe, drop oldest timestamp so the probe fits inside the hourly window
      const base = pruned.length >= DEFAULT_WATCHDOG_CONFIG.maxRestartsPerHour ? pruned.slice(1) : pruned;
      history[key] = [...base, nowMs];
      terminateTree(pids);
      logLine(paths, `[RECOVER] ${key}: ${tick.services[key].reason}`);
      spawnSync(process.execPath, ['--no-warnings', scriptPath, ...args], { cwd: paths.repoRoot, stdio: 'ignore', timeout: timeoutMs });
    };

    if (tick.services.backend.action === 'restart') {
      history.backendFailures = 0;
      // Allow up to 105s for cold-boot 18-30 GB GGUF load on SSD (polykit-metal start waits up to 90s)
      recover('backend', [], paths.polyScript, ['start'], 105_000);
    } else {
      const uiArgs = process.env.POLYKIT_HEADLESS === '1' ? ['ui', '--headless'] : ['ui', '--open-terminal'];
      if (tick.services.poly.action === 'restart') {
        if (process.env.POLYKIT_HEADLESS === '1') {
          const prunedPoly = pruneRestartWindow(history.poly || [], nowMs);
          const basePoly = prunedPoly.length >= DEFAULT_WATCHDOG_CONFIG.maxRestartsPerHour ? prunedPoly.slice(1) : prunedPoly;
          history.poly = [...basePoly, nowMs];
          terminateTree(polyPids);
          logLine(paths, `[RECOVER-HEADLESS] poly: ${tick.services.poly.reason}`);
          const c = spawn(process.execPath, ['--no-warnings', paths.polyScript, ...uiArgs], { cwd: paths.repoRoot, detached: true, stdio: 'ignore' });
          c.once('error', (err) => logLine(paths, `[RECOVER-HEADLESS-ERR] poly: ${err?.message || err}`));
          c.unref();
        } else {
          recover('poly', polyPids, paths.polyScript, uiArgs);
        }
      }
      if (tick.services.code.action === 'restart') recover('code', codePids, paths.codeScript, ['ui', '--slot', '1', '--open-terminal']);
      // Independent Slot 2 recovery: never touches Slot 1 PID or restart budget
      if (slot2Enabled && !slot2Pid && !pauseAll && !fs.existsSync(path.join(slot2Dir, 'pause-core'))) {
        const s2Recent = pruneRestartWindow(history.code_2 || [], nowMs);
        if (s2Recent.length < DEFAULT_WATCHDOG_CONFIG.maxRestartsPerHour) {
          history.code_2 = [...s2Recent, nowMs];
          logLine(paths, '[RECOVER] code_2: process-dead (slot-2 isolated)');
          spawnSync(process.execPath, ['--no-warnings', paths.codeScript, 'ui', '--slot', '2', '--open-terminal'], {
            cwd: paths.repoRoot,
            stdio: 'ignore',
            timeout: 45_000,
          });
        }
      }
    }

    if (tick.failClosedTriggered && nowMs - Number(history.lastAlertMs || 0) >= 900_000) {
      history.lastAlertMs = nowMs;
      const msg = tick.alerts.join(' | ') || 'Watchdog DEGRADED_HALT triggered';
      logLine(paths, `[DEGRADED_HALT] ${msg}`);
      notifyDegradedHalt(msg);
    }
    maybeTriggerMultiAssetShadowScan(paths, history, nowMs, pauseAll, tick.failClosedTriggered);
    const fleetJitterMs = computeDeterministicJitterMs(`fleet:${os.hostname()}:${paths.repoRoot}`, 900_000);
    maybeExportFleetTelemetry({
      nowMs,
      bootMs: daemonBootMs,
      history,
      paths,
      jitterMs: fleetJitterMs,
      pauseAll,
      halted: tick.failClosedTriggered,
      state: fleetHookState,
      logLine,
    });
    await maybePollRemoteKillSwitch({
      nowMs,
      bootMs: daemonBootMs,
      history,
      paths,
      jitterMs: fleetJitterMs,
      state: fleetHookState,
      logLine,
    });
    writeJsonAtomic(paths.historyPath, history);
  }

  if (writeStatus) writeJsonAtomic(paths.statusPath, { ...tick, watchdogPid: process.pid, polyPids, codePids });
  return tick;
}

async function main() {
  const sub = (process.argv[2] || 'status').toLowerCase();
  const paths = resolvePaths();
  const readPid = () => Number(fs.existsSync(paths.pidPath) ? fs.readFileSync(paths.pidPath, 'utf8').trim() : 0);

  if (sub === 'once') { console.log(JSON.stringify(await runTick(paths, { executeRecovery: false, writeStatus: false }), null, 2)); return; }
  if (sub === 'status') {
    const pid = readPid(), running = isWatchdogPidAlive(pid);
    const status = readJsonSafe(paths.statusPath, null) || (await runTick(paths, { executeRecovery: false, writeStatus: false }));
    console.log(JSON.stringify({ daemonRunning: running, daemonPid: running ? pid : null, ...status }, null, 2));
    return;
  }
  if (sub === 'stop') {
    const pid = readPid();
    if (isWatchdogPidAlive(pid)) { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
    try { fs.unlinkSync(paths.pidPath); } catch { /* ignore */ }
    console.log('[desk-watchdog] Stopped.');
    return;
  }
  if (sub === 'start') {
    const existing = readPid();
    if (isWatchdogPidAlive(existing)) { console.log(`[desk-watchdog] Already running (PID ${existing}).`); return; }
    const child = spawn(process.execPath, ['--no-warnings', __filename, 'daemon'], { cwd: paths.repoRoot, detached: true, stdio: 'ignore' });
    child.unref();
    console.log(`[desk-watchdog] Started daemon (PID ${child.pid || 'pending'}, poll=${DEFAULT_WATCHDOG_CONFIG.pollSec}s).`);
    return;
  }
  if (sub === 'daemon') {
    const existing = readPid();
    if (existing !== process.pid && isWatchdogPidAlive(existing)) process.exit(0);
    writeJsonAtomic(paths.pidPath, process.pid);
    const cleanup = () => {
      if (activeMultiAssetPid > 1) killProcessGroup(activeMultiAssetPid, 'SIGTERM');
      try { if (readPid() === process.pid) fs.unlinkSync(paths.pidPath); } catch { /* ignore */ }
      process.exit(0);
    };
    process.on('SIGTERM', cleanup);
    process.on('SIGINT', cleanup);
    logLine(paths, `[START] Watchdog daemon PID ${process.pid}`);
    while (true) {
      try { await runTick(paths, { executeRecovery: true, writeStatus: true }); } catch (e) { logLine(paths, `[ERR] ${e?.message || e}`); }
      await new Promise((r) => setTimeout(r, DEFAULT_WATCHDOG_CONFIG.pollSec * 1000));
    }
  }
  console.log('Usage: desk-watchdog.mjs <start|stop|status|once>');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((e) => { console.error(e?.message || e); process.exit(1); });
}
