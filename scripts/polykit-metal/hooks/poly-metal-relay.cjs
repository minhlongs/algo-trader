#!/usr/bin/env node
'use strict';
process.removeAllListeners('warning');

/**
 * poly-metal-relay.cjs — Portable 1-Slot Apple Metal Closed-Loop Relay & Hardware Brake Hook.
 *
 * Designed for physical Apple Silicon (M1/M2/M3/M4 Max & Ultra) running local Metal llama-server:
 *   - Zero hardcoded paths: dynamically resolves repo root, paper-trades.db, poly-next-input.json,
 *     and per-user 0700 state directory.
 *   - Enforces 1-Slot In-Context 3-Gate War-Room (`[LAWYER]`, `[DEVIL]`, `[EXECUTOR]`) when a trade
 *     is entered (`entered > 0`), eliminating 3x cold subagent prefills while keeping full adversarial rigor.
 *   - Core-adaptive Apple Silicon hardware brake (swap, VM pressure, disk floor, thermal state).
 *   - Rotates interactive Claude Code TUI (`claude` or `claude-real`) cleanly every 4 cycles / 360 KB
 *     so 1-slot KV cache stays compact and fast 24/7.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { lintCycle, appendLintRecord } = require('./poly-quant-linter.cjs');
const { computeDynamicPostureLimits } = require('./poly-risk-guard.cjs');
const { writeHudSnapshot, emitTerminalTabTitle, readHudPortfolioSnapshot } = require('../hud/poly-hud-writer.cjs');

function readCyclePacketQuiet(maxBytes = 65536, minMtimeMs = 0) {
  const pktPath = process.env.POLYKIT_CYCLE_PACKET;
  if (!pktPath || !fs.existsSync(pktPath)) return '';
  try {
    if (minMtimeMs > 0) {
      const st = fs.statSync(pktPath);
      if (st.mtimeMs < minMtimeMs) return '';
    }
    return fs.readFileSync(pktPath, 'utf8').slice(0, maxBytes);
  } catch {
    return '';
  }
}

function resolvePaths(overrides = {}) {
  const repoRoot = path.resolve(
    overrides.repoRoot || process.env.POLYKIT_REPO_ROOT || process.env.CK_PROJECT_ROOT || process.cwd(),
  );
  const username = (() => {
    try {
      return os.userInfo().username || 'operator';
    } catch {
      return 'operator';
    }
  })().replace(/[^a-zA-Z0-9._-]/g, '_');

  const stateDir = path.resolve(
    overrides.stateDir ||
      process.env.POLYKIT_STATE_DIR ||
      path.join(os.homedir(), '.local', 'share', 'polykit-metal', 'state'),
  );
  const handoffPath = path.resolve(
    overrides.handoffPath || process.env.POLY_HANDOFF_PATH || path.join(repoRoot, 'data', 'poly-next-input.json'),
  );
  const dbPath = path.resolve(
    overrides.dbPath || process.env.PAPER_TRADES_DB || path.join(repoRoot, 'data', 'paper-trades.db'),
  );
  return {
    repoRoot,
    stateDir,
    handoffPath,
    dbPath,
    trackerPath: path.join(stateDir, 'relay-poly.json'),
    pauseAllPath: path.join(stateDir, 'pause-all'),
    pausePolyPath: path.join(stateDir, 'pause-poly'),
    brakeLogPath: path.join(stateDir, 'hw-brake.log'),
  };
}

const MAX_RELAYS_PER_SESSION = Number(process.env.POLYKIT_MAX_RELAYS_PER_SESSION) || 3;
const MAX_TRANSCRIPT_BYTES = Number(process.env.POLYKIT_MAX_TRANSCRIPT_BYTES) || 360_000;
const MAX_GATE_RETRIES = 2;

function ensureSecureStateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Non-fatal
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(filePath, obj) {
  ensureSecureStateDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal
  }
}

function formatCompactPoly(h) {
  if (!h) return 'No data/poly-next-input.json found yet; run `poly-ledger handoff --show`.';
  const skips = Object.keys(h.skipMarkets || {}).length;
  const rawStreak = Number(h.consecutiveZeroTradeTurns ?? 0);
  const zeroStreak = Number.isFinite(rawStreak) ? rawStreak : 0;
  const prevMode = h.lastMode || 'watch';
  const forceDeepRotation = zeroStreak >= 6 && prevMode === 'watch';
  const nextMode = forceDeepRotation ? 'deep-tournament' : (h.recommendedNextMode || 'watch');
  const pktPath = process.env.POLYKIT_CYCLE_PACKET || '/tmp/poly-cycle-packet.md';
  const firstStep = forceDeepRotation
    ? `Run \`poly-ledger scout-packet --limit 12 --out ${pktPath} && head -n 120 ${pktPath}\` (anti-starvation rotation after >=6 zero-trade watch turns; keep strict risk & UMA vetoes)`
    : String(h.firstSafeStep || '').slice(0, 220);
  return [
    `Seq=#${h.sessionSeq ?? 0} | PrevMode=${prevMode} (entered=${h.tradesEnteredLastTurn ?? 0}, zeroStreak=${zeroStreak})`,
    `PrevSummary=${String(h.lastSummary || '').slice(0, 120)}`,
    `RecommendedNextMode=${nextMode} | ActiveSkipCooldowns=${skips}`,
    `FirstSafeStep=${firstStep}`,
  ].join('\n');
}

function runCmdSafe(cmd, args, timeoutMs = 2000) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function isClaudeProcessCommand(cmd) {
  if (!cmd || /poly-metal-relay\.cjs|\bcaffeinate\b/.test(cmd)) return false;
  return (
    /(?:^|\/)claude(?:-real|\.exe)?(?:\s|$)/.test(cmd) ||
    /\/claude\/versions\/[\d.]+(?:-beta[\w.-]*)?(?:\s|$)/.test(cmd) ||
    /@anthropic-ai\/claude-code\//.test(cmd)
  );
}

function findClaudeAncestorPid() {
  let cur = process.ppid;
  for (let depth = 0; depth < 6 && cur > 1; depth++) {
    const info = runCmdSafe('ps', ['-o', 'ppid=,command=', '-p', String(cur)], 1000);
    if (!info) break;
    const m = info.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) break;
    const nextPpid = Number(m[1]);
    const cmd = m[2];
    if (isClaudeProcessCommand(cmd)) {
      return cur;
    }
    cur = nextPpid;
  }
  return 0;
}

function scheduleInteractiveClaudeExit() {
  if (process.env.POLYKIT_DISABLE_ROTATION_KILL === '1') return;
  const claudePid = findClaudeAncestorPid();
  if (claudePid > 1 && Number.isInteger(claudePid)) {
    try {
      const child = spawn('/bin/sh', ['-c', `sleep 0.25 && kill -TERM ${claudePid} 2>/dev/null || true`], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    } catch {
      // Non-fatal
    }
  }
}

function sampleAppleHardware() {
  if (process.env.POLYKIT_HW_MOCK_JSON) {
    try {
      return JSON.parse(process.env.POLYKIT_HW_MOCK_JSON);
    } catch {
      // Fall through
    }
  }
  const cpuCount = Math.max(4, os.cpus().length || 8);
  const vmPressure = Number(runCmdSafe('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])) || 1;
  const swapRaw = runCmdSafe('sysctl', ['-n', 'vm.swapusage']);
  const totalM = swapRaw.match(/total\s*=\s*([\d.]+)([MG])/i);
  const usedM = swapRaw.match(/used\s*=\s*([\d.]+)([MG])/i);
  const toMb = (m) => (m ? (m[2].toUpperCase() === 'G' ? Number(m[1]) * 1024 : Number(m[1])) : 0);
  const swapUsedMb = Math.round(toMb(usedM));
  const swapTotalMb = Math.round(toMb(totalM));
  const load1 = Number((os.loadavg()[0] || 0).toFixed(2));
  const thermOut = runCmdSafe('pmset', ['-g', 'therm']);
  const thermalThrottled = /CPU_Speed_Limit\s*=\s*([0-8]\d|\d)\b/i.test(thermOut);

  let ssdFreeGb = null;
  const dfOut = runCmdSafe('df', ['-Pk', os.homedir()]);
  const dfLines = dfOut.split('\n');
  if (dfLines.length >= 2) {
    const cols = dfLines[1].trim().split(/\s+/);
    const availKb = Number(cols[3]);
    if (Number.isFinite(availKb) && availKb > 0) {
      ssdFreeGb = Number((availKb / (1024 * 1024)).toFixed(2));
    }
  }
  return { cpuCount, vmPressure, swapUsedMb, swapTotalMb, load1, ssdFreeGb, thermalThrottled };
}

function classifyAppleHardware(hw) {
  const reasons = [];
  const ssd = hw.ssdFreeGb;
  const swapPct = hw.swapTotalMb > 0 ? hw.swapUsedMb / hw.swapTotalMb : 0;
  const cpuCount = Math.max(4, Number(hw.cpuCount) || 10);
  // Align with poly-supervisor-preflight.mjs: macOS loadavg inflates on I/O wait even while Metal GPU & RAM are healthy.
  const warnLoad = Number((cpuCount * 3.0).toFixed(1));
  const critLoad = Number((cpuCount * 5.0).toFixed(1));

  if (ssd != null && ssd < 8.0) {
    return { level: 'EMERGENCY_DISK', cooldownMs: 0, reasons: [`ssd=${ssd}GB<8.0GB`] };
  }
  if (hw.vmPressure >= 4) reasons.push(`vm_pressure=${hw.vmPressure}`);
  // Use absolute swap thresholds (macOS grows vm.swapusage dynamically in 1 GB chunks so % is often 75-95% even when healthy)
  if (hw.swapUsedMb >= 16384) reasons.push(`swap=${hw.swapUsedMb}MB`);
  if (hw.load1 >= critLoad) reasons.push(`load1=${hw.load1}>=${critLoad}`);
  if (hw.thermalThrottled) reasons.push('thermal_throttle=active');
  if (reasons.length > 0) {
    return { level: 'CRITICAL', cooldownMs: 20_000, reasons };
  }

  if (hw.vmPressure >= 2) reasons.push(`vm_pressure=${hw.vmPressure}`);
  if (hw.swapUsedMb >= 8192) reasons.push(`swap=${hw.swapUsedMb}MB`);
  if (hw.load1 >= warnLoad) reasons.push(`load1=${hw.load1}>=${warnLoad}`);
  if (ssd != null && ssd < 12.0) reasons.push(`ssd=${ssd}GB<12GB`);
  if (reasons.length > 0) {
    return { level: 'WARN', cooldownMs: 5_000, reasons };
  }
  return { level: 'NORMAL', cooldownMs: 0, reasons: [] };
}

function parseSafeCooldownMs(raw, fallbackMs) {
  const n = Number(raw ?? fallbackMs);
  // Strictly below Claude Code's 60s Stop hook timeout
  return Number.isFinite(n) && n > 0 ? Math.min(n, 45_000) : 0;
}

function computeAdaptiveQuietCooldownMs({ handoff, hasActiveAlerts = false, dbTrades = 0 } = {}) {
  if (hasActiveAlerts || dbTrades > 0) return 0;
  const entered = Number(handoff?.tradesEnteredLastTurn ?? 0);
  if (Number.isFinite(entered) && entered > 0) return 0;
  const streak = Number(handoff?.consecutiveZeroTradeTurns ?? 0);
  const mode = String(handoff?.lastMode || 'watch').toLowerCase();
  if (Number.isFinite(streak) && streak >= 5) {
    return parseSafeCooldownMs(process.env.POLYKIT_QUIET_STREAK_COOLDOWN_MS, 25_000);
  }
  if (mode === 'watch') {
    return parseSafeCooldownMs(process.env.POLYKIT_QUIET_WATCH_COOLDOWN_MS, 12_000);
  }
  return 0;
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function countDbTradesSince(sinceMs, dbFile) {
  if (!sinceMs || sinceMs <= 0 || !fs.existsSync(dbFile)) return 0;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbFile, { open: true, readOnly: true });
    try {
      const row = db
        .prepare('SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE created_at >= ?')
        .get(sinceMs);
      return Number(row?.cnt || 0);
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

function verifyInContextWarRoom(lastMessage, enteredTrades, retries) {
  if (enteredTrades <= 0) return { ok: true };
  const msg = String(lastMessage || '');
  const hasLawyer = /\[(?:1\.\s*)?(?:UMA\s+)?LAWYER\]|UMA\s+Lawyer\s*:/i.test(msg);
  const hasDevil = /\[(?:2\.\s*)?DEVIL(?:'S\s+ADVOCATE)?\]|Devil's\s+Advocate\s*:/i.test(msg);
  const hasExecutor = /\[(?:3\.\s*)?(?:RISK\s+)?EXECUTOR\]|Quarter-Kelly|Risk\s+Executor\s*:/i.test(msg);
  if (hasLawyer && hasDevil && hasExecutor) return { ok: true };
  if (retries >= MAX_GATE_RETRIES) {
    return {
      ok: false,
      halt: true,
      reason: '[POLYKIT-METAL HALT] Trade entered without completing the mandatory 3-Gate In-Context War-Room ([LAWYER], [DEVIL], [EXECUTOR]) after max retries.',
    };
  }
  return {
    ok: false,
    reason:
      '[POLYKIT-METAL GATE] Trade entry recorded (`entered > 0`), so you MUST explicitly document the 3-Gate In-Context War-Room (`[LAWYER]`, `[DEVIL]`, `[EXECUTOR]`) in your turn summary and update `poly-ledger handoff --write` before finishing.',
  };
}

function main() {
  const paths = resolvePaths();
  let payload = {};
  try {
    const stdin = fs.readFileSync(0, 'utf8').trim();
    if (stdin) payload = JSON.parse(stdin);
  } catch {
    payload = {};
  }

  const event = String(payload.hook_event_name || '');
  const now = Date.now();

  if (event === 'PreCompact') {
    const h = readJsonSafe(paths.handoffPath);
    process.stdout.write(
      `${JSON.stringify({
        continue: true,
        systemMessage: `[POLYKIT-METAL COMPACT PRESERVATION]\nKeep this exact continuation input after compaction:\n${formatCompactPoly(h)}`,
      })}\n`,
    );
    return;
  }

  if (
    event !== 'Stop' ||
    fs.existsSync(paths.pauseAllPath) ||
    fs.existsSync(paths.pausePolyPath)
  ) {
    process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
    return;
  }

  const sessionId = String(payload.session_id || 'unknown');
  const prevTracker = readJsonSafe(paths.trackerPath) || {};
  const sameSession = prevTracker.sessionId === sessionId;
  const envSessionStart = Number(process.env.POLYKIT_SESSION_STARTED_AT_MS || 0);
  const sessionStartedAtMs = sameSession
    ? Number(prevTracker.sessionStartedAtMs || envSessionStart || now)
    : Number(envSessionStart || now);
  const lastRelayAtMs = sameSession ? Number(prevTracker.lastRelayAtMs || 0) : 0;
  const cycleBaselineMs = Math.max(lastRelayAtMs, sessionStartedAtMs);
  const elapsedMs = sameSession && typeof prevTracker.lastStopAtMs === 'number'
    ? now - prevTracker.lastStopAtMs
    : Infinity;
  const prevRelayCount = sameSession ? Number(prevTracker.relayCount || 0) : 0;

  const handoff = readJsonSafe(paths.handoffPath);
  const handoffUpdatedAtMs = typeof handoff?.updatedAtMs === 'number' ? handoff.updatedAtMs : 0;
  const staleHandoff = cycleBaselineMs > 0 && handoffUpdatedAtMs < cycleBaselineMs;

  const fastFailCount = elapsedMs < 10_000 && staleHandoff ? Number(prevTracker.fastFailCount || 0) + 1 : 0;
  if (fastFailCount >= 2) {
    writeJson(paths.trackerPath, {
      sessionId,
      sessionStartedAtMs,
      lastStopAtMs: now,
      fastFailCount,
      relayCount: prevRelayCount,
      pausedReason: 'fast-fail-circuit-breaker',
    });
    scheduleInteractiveClaudeExit();
    process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
    return;
  }

  const hw = sampleAppleHardware();
  const hwVerdict = classifyAppleHardware(hw);
  let hwNote = '';
  if (hwVerdict.level === 'EMERGENCY_DISK') {
    const msg = `[POLYKIT-METAL EMERGENCY STOP] Free disk ${hw.ssdFreeGb}GB < 8.0GB floor. Halting auto-relay cleanly.`;
    try {
      ensureSecureStateDir(paths.stateDir);
      fs.writeFileSync(paths.pausePolyPath, `${msg}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.appendFileSync(paths.brakeLogPath, `${new Date().toISOString()} [HALT] ${msg}\n`, 'utf8');
    } catch {
      // Non-fatal
    }
    writeJson(paths.trackerPath, {
      sessionId,
      sessionStartedAtMs,
      lastStopAtMs: now,
      relayCount: prevRelayCount,
      pausedReason: 'hardware-emergency-low-disk',
    });
    scheduleInteractiveClaudeExit();
    process.stdout.write(`${JSON.stringify({ continue: true, systemMessage: msg })}\n`);
    return;
  }
  if (hwVerdict.level !== 'NORMAL') {
    try {
      ensureSecureStateDir(paths.stateDir);
      if (fs.existsSync(paths.brakeLogPath) && fs.statSync(paths.brakeLogPath).size >= 2 * 1024 * 1024) {
        try { fs.renameSync(paths.brakeLogPath, `${paths.brakeLogPath}.1`); } catch { /* ignore */ }
      }
      fs.appendFileSync(
        paths.brakeLogPath,
        `${new Date().toISOString()} [${hwVerdict.level}] ${hwVerdict.reasons.join(',')} cool=${hwVerdict.cooldownMs}ms\n`,
        'utf8',
      );
    } catch {
      // Non-fatal
    }
    sleepSync(hwVerdict.cooldownMs);
    hwNote = `\n[HARDWARE-BRAKE ${hwVerdict.level}: cooled ${hwVerdict.cooldownMs / 1000}s (${hwVerdict.reasons.join(', ')})]`;
  }

  const prevLintRetries = sameSession ? Number(prevTracker.lintRetries || 0) : 0;
  const packetText = readCyclePacketQuiet(65536, cycleBaselineMs);
  const lint = lintCycle({
    lastMessage: payload.last_assistant_message,
    handoff,
    packetText,
    lintRetries: prevLintRetries,
  });
  try {
    appendLintRecord(paths.stateDir, {
      ts: new Date().toISOString(),
      sessionId,
      seq: Number(handoff?.sessionSeq ?? 0),
      entered: Number(handoff?.tradesEnteredLastTurn ?? 0),
      findings: lint.findings,
    });
  } catch {
    // Non-fatal linter log error
  }
  if (lint.blockReason) {
    writeJson(paths.trackerPath, {
      sessionId,
      sessionStartedAtMs,
      lastStopAtMs: Date.now(),
      lastRelayAtMs,
      relayCount: prevRelayCount,
      missingWarRoomRetries: sameSession ? Number(prevTracker.missingWarRoomRetries || 0) : 0,
      staleRetries: sameSession ? Number(prevTracker.staleRetries || 0) : 0,
      lintRetries: prevLintRetries + 1,
    });
    process.stdout.write(`${JSON.stringify({ decision: 'block', reason: `${lint.blockReason}${hwNote}` })}\n`);
    return;
  }
  const advisoryNotes = lint.findings
    .filter((f) => f.severity === 'advisory')
    .slice(0, 3)
    .map((f) => `[LINT] ${f.code}: ${f.note}`)
    .join('\n');
  const lintNote = advisoryNotes ? `\n${advisoryNotes}` : '';

  const dbTrades = countDbTradesSince(cycleBaselineMs, paths.dbPath);
  const enteredTrades = Math.max(staleHandoff ? 0 : Number(handoff?.tradesEnteredLastTurn ?? 0), dbTrades);
  const warRoomRetries = sameSession ? Number(prevTracker.missingWarRoomRetries || 0) : 0;
  const warRoomCheck = verifyInContextWarRoom(payload.last_assistant_message, enteredTrades, warRoomRetries);
  if (!warRoomCheck.ok) {
    if (warRoomCheck.halt) {
      writeJson(paths.trackerPath, {
        sessionId,
        sessionStartedAtMs,
        lastStopAtMs: Date.now(),
        lastRelayAtMs,
        relayCount: prevRelayCount,
        missingWarRoomRetries: warRoomRetries + 1,
        pausedReason: 'max-chain-retries-exceeded',
      });
      scheduleInteractiveClaudeExit();
      process.stdout.write(`${JSON.stringify({ continue: true, systemMessage: warRoomCheck.reason })}\n`);
      return;
    }
    writeJson(paths.trackerPath, {
      sessionId,
      sessionStartedAtMs,
      lastStopAtMs: Date.now(),
      lastRelayAtMs,
      relayCount: prevRelayCount,
      missingWarRoomRetries: warRoomRetries + 1,
      staleRetries: sameSession ? Number(prevTracker.staleRetries || 0) : 0,
      lintRetries: prevLintRetries,
    });
    process.stdout.write(`${JSON.stringify({ decision: 'block', reason: `${warRoomCheck.reason}${hwNote}` })}\n`);
    return;
  }

  const completedAtMs = Date.now();
  if (staleHandoff) {
    const staleRetries = (sameSession ? Number(prevTracker.staleRetries || 0) : 0) + 1;
    if (staleRetries > MAX_GATE_RETRIES) {
      writeJson(paths.trackerPath, {
        sessionId,
        sessionStartedAtMs,
        lastStopAtMs: completedAtMs,
        lastRelayAtMs,
        relayCount: prevRelayCount,
        staleRetries,
        lintRetries: prevLintRetries,
        pausedReason: 'max-stale-handoff-retries-exceeded',
      });
      scheduleInteractiveClaudeExit();
      process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
      return;
    }
    writeJson(paths.trackerPath, {
      sessionId,
      sessionStartedAtMs,
      lastStopAtMs: completedAtMs,
      lastRelayAtMs,
      relayCount: prevRelayCount,
      staleRetries,
      lintRetries: prevLintRetries,
    });
    process.stdout.write(
      `${JSON.stringify({
        decision: 'block',
        reason: `[POLYKIT-METAL RELAY] Persist your cycle output immediately via \`poly-ledger handoff --write --mode-ran <watch|deep-tournament> --entered <n> --skip-markets "<ids>" --watch-pos "<pos>" --summary "..." --first-step "..."\` before finishing.${hwNote}`,
      })}\n`,
    );
    return;
  }

  const nextRelayCount = prevRelayCount + 1;
  let transcriptBytes = 0;
  if (typeof payload.transcript_path === 'string' && payload.transcript_path) {
    try {
      transcriptBytes = fs.statSync(payload.transcript_path).size;
    } catch {
      transcriptBytes = 0;
    }
  }

  if (nextRelayCount >= MAX_RELAYS_PER_SESSION || transcriptBytes >= MAX_TRANSCRIPT_BYTES) {
    writeHudSnapshot(paths.stateDir, {
      seq: handoff?.sessionSeq ?? 0,
      relayCount: nextRelayCount,
      maxRelays: MAX_RELAYS_PER_SESSION,
      lastMode: handoff?.lastMode || 'watch',
      nextMode: handoff?.recommendedNextMode || 'watch',
      status: 'ROTATING',
    });
    writeJson(paths.trackerPath, {
      sessionId,
      sessionStartedAtMs,
      lastStopAtMs: completedAtMs,
      lastRelayAtMs: completedAtMs,
      relayCount: nextRelayCount,
      rotatedAtBytes: transcriptBytes,
      pausedReason: 'clean-session-rotation',
    });
    scheduleInteractiveClaudeExit();
    process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
    return;
  }

  let quietMs = 0;
  if (hwVerdict.level === 'NORMAL') {
    const hasActiveAlerts = /STOP_LOSS_WARNING|HARVEST_READY|THU_QUAN/i.test(packetText);
    quietMs = computeAdaptiveQuietCooldownMs({ handoff, hasActiveAlerts, dbTrades });
    if (quietMs > 0) {
      writeHudSnapshot(paths.stateDir, {
        seq: handoff?.sessionSeq ?? 0,
        relayCount: nextRelayCount,
        maxRelays: MAX_RELAYS_PER_SESSION,
        lastMode: handoff?.lastMode || 'watch',
        nextMode: handoff?.recommendedNextMode || 'watch',
        status: `Cool ${Math.round(quietMs / 1000)}s`,
      });
      sleepSync(quietMs);
      hwNote = `\n[THERMAL-COOL-FAST: quiet cycle cooled ${(quietMs / 1000).toFixed(0)}s to keep M1 Max fan silent]`;
    }
  }

  const nextCycleSeq = (handoff?.sessionSeq ?? 0) + 1;
  const portfolioSnap = readHudPortfolioSnapshot(paths.dbPath, 3);
  const posturePatch = portfolioSnap
    ? { posture: computeDynamicPostureLimits(portfolioSnap.dailyPnl, portfolioSnap.openMtm, 50, 0.05, 50, null).mode }
    : {};
  const hudAfter = writeHudSnapshot(paths.stateDir, {
    ...(portfolioSnap || {}),
    ...posturePatch,
    seq: nextCycleSeq,
    relayCount: nextRelayCount,
    maxRelays: MAX_RELAYS_PER_SESSION,
    lastMode: handoff?.lastMode || 'watch',
    nextMode: handoff?.recommendedNextMode || 'watch',
    status: hwVerdict.level !== 'NORMAL' ? `HW-${hwVerdict.level}` : 'ACTIVE',
  });
  if (hudAfter?.state) emitTerminalTabTitle(hudAfter.state);

  writeJson(paths.trackerPath, {
    sessionId,
    sessionStartedAtMs,
    lastStopAtMs: completedAtMs,
    lastRelayAtMs: completedAtMs,
    relayCount: nextRelayCount,
    missingWarRoomRetries: 0,
    staleRetries: 0,
    lintRetries: 0,
  });

  process.stdout.write(
    `${JSON.stringify({
      decision: 'block',
      reason:
        `[RELAY #${nextCycleSeq} (${nextRelayCount}/${MAX_RELAYS_PER_SESSION})] ${formatCompactPoly(handoff).replace(/\n+/g, ' | ')}\n` +
        `Run /poly-live (0 subagents): follow RecommendedNextMode, audit actionable edge via [LAWYER]->[DEVIL]->[EXECUTOR], then persist \`poly-ledger handoff --write\` + \`poly-ledger scorecard\`.${lintNote}${hwNote}`,
    })}\n`,
  );
}

if (require.main === module) {
  try {
    main();
  } catch {
    process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
  }
} else {
  module.exports = {
    resolvePaths,
    formatCompactPoly,
    readCyclePacketQuiet,
    classifyAppleHardware,
    computeAdaptiveQuietCooldownMs,
    verifyInContextWarRoom,
    isClaudeProcessCommand,
  };
}
