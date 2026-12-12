#!/usr/bin/env node
'use strict';

/**
 * core-auto-relay.cjs — Portable Stop + PreCompact closed-loop relay hook for `qwen-code`.
 *
 * Zero hardcoded `/Users/<user>` paths.
 *
 * Enforces:
 * 1. On every kept commit (`handoff.kept === true`): mandatory isolated `code-reviewer` subagent.
 * 2. On Tier-0 (`Trade Post-Mortem`) kept commits: mandatory AgentKit skill invocation
 *    (`ak-debug`, `ak-fix`, `ak-cook`, `ak-code-review`, `debug`, `fix`, or `cook`).
 * 3. Adaptive Apple Silicon SSD/memory hardware governor + 4-wave TUI session rotation.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

// 1 wave = 1 clean Claude session so Wave N+1 never inherits 70-90k tokens from Wave N and triggers 120-200s auto-compacts
const MAX_RELAYS_PER_SESSION = Number(process.env.QWEN_CODE_MAX_RELAYS) || 1;
const MAX_TRANSCRIPT_BYTES = Number(process.env.QWEN_CODE_MAX_TRANSCRIPT_BYTES) || 360_000;
const MAX_GATE_RETRIES = 2;

const ACCEPTED_AK_SKILLS = new Set([
  'ak-debug',
  'ak-fix',
  'ak-cook',
  'ak-code-review',
  'ak-test',
  'ak-plan',
  'debug',
  'fix',
  'cook',
  'code-review',
]);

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

function resolveMainRepoRoot() {
  if (process.env.QWEN_CODE_REPO_ROOT) {
    return path.resolve(process.env.QWEN_CODE_REPO_ROOT);
  }
  const commonGit = runCmdSafe('git', ['rev-parse', '--git-common-dir']);
  if (commonGit) {
    return path.dirname(path.resolve(commonGit));
  }
  return path.resolve(__dirname, '..', '..', '..');
}

function safeUsername() {
  try {
    return (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_');
  } catch {
    return 'op';
  }
}

function assertNotSymlink(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Symlink blocked: ${filePath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function resolveStatePaths() {
  const mainRepoRoot = resolveMainRepoRoot();
  const username = safeUsername();
  const stateDir =
    process.env.QWEN_CODE_STATE_DIR || path.join(os.tmpdir(), `qwen-code-${username}`);
  return {
    mainRepoRoot,
    stateDir,
    handoffPath:
      process.env.CORE_HANDOFF_PATH || path.join(mainRepoRoot, 'data', 'core-next-input.json'),
    trackerPath: process.env.QWEN_CODE_TRACKER_PATH || path.join(stateDir, 'relay-core.json'),
    chainPath: process.env.QWEN_CODE_CHAIN_PATH || path.join(stateDir, 'chain-core.json'),
    pausePath: path.join(stateDir, 'pause-core'),
  };
}

function readJsonSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
  } catch {
    return null;
  }
}

function writeJson(filePath, obj) {
  assertNotSymlink(path.dirname(filePath));
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  assertNotSymlink(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function isClaudeProcessCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s || /core-auto-relay\.cjs/.test(s) || /^caffeinate\b/.test(s)) return false;
  const firstToken = s.split(/\s+/)[0] || '';
  if (/(?:^|\/)claude(?:-real|\.exe)?$/.test(firstToken)) return true;
  if (/\/claude\/versions\/[\d.]+/.test(firstToken)) return true;
  if (/(?:^|\/)node(?:\d+)?$/.test(firstToken) && /@anthropic-ai\/claude-code/.test(s)) return true;
  return false;
}

function findClaudeAncestorPid() {
  let cur = process.ppid;
  for (let depth = 0; depth < 6 && cur > 1; depth++) {
    const info = runCmdSafe('ps', ['-o', 'ppid=,command=', '-p', String(cur)], 1000);
    if (!info) break;
    const m = info.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) break;
    const nextPpid = Number(m[1]);
    if (isClaudeProcessCommand(m[2])) return cur;
    cur = nextPpid;
  }
  return 0;
}

function scheduleInteractiveClaudeExit() {
  if (process.env.QWEN_CODE_DISABLE_ROTATION_KILL === '1') return;
  const claudePid = findClaudeAncestorPid();
  if (claudePid > 1) {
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

function sampleHardware() {
  if (process.env.QWEN_CODE_HW_MOCK_JSON) {
    try {
      return JSON.parse(process.env.QWEN_CODE_HW_MOCK_JSON);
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
  return { cpuCount, vmPressure, swapUsedMb, swapTotalMb, ssdFreeGb };
}

function checkHardwareSafety(hw) {
  if (hw.ssdFreeGb !== null && hw.ssdFreeGb < 8.0) {
    return {
      halt: true,
      note: `[HARDWARE-BRAKE EMERGENCY STOP] Free SSD ${hw.ssdFreeGb}GB < 8.0GB safety floor.`,
    };
  }
  if (hw.vmPressure >= 4) {
    return {
      halt: false,
      cooldownMs: 12_000,
      note: `\n[HARDWARE-GOVERNOR: vm_pressure=${hw.vmPressure}, cooled 12s]`,
    };
  }
  return { halt: false, cooldownMs: 0, note: '' };
}

function formatCompactCore(h) {
  if (!h) {
    return 'No data/core-next-input.json yet; run `node scripts/core-opt-metrics.mjs --wave-packet`.';
  }
  return [
    `PrevWave=${h.fromWave || '?'} (tier=${h.tierRan || 'auto'}, commit=${h.lastCommit || '?'}, score=${h.beforeScore ?? '?'}->${h.afterScore ?? '?'}, kept=${h.kept})`,
    `Summary=${String(h.completedSummary || '').slice(0, 180)}`,
    `NextTier=${h.nextTier || 'auto'} | Targets=${(h.nextTargetFiles || []).join(', ') || 'wave-packet'}`,
    `FirstSafeStep=${String(h.firstSafeStep || '').slice(0, 220)}`,
  ].join('\n');
}

function verifyAgentKitChain(handoff, chain, prevTracker, staleHandoff, cycleBaselineMs) {
  if (staleHandoff) return { ok: true };
  const retries = Number(prevTracker?.missingChainRetries || 0);
  const handoffUpdatedAtMs = Number(handoff?.updatedAtMs || 0);
  const updatedThisCycle = cycleBaselineMs > 0 && handoffUpdatedAtMs >= cycleBaselineMs;
  if (!updatedThisCycle || handoff?.kept !== true) {
    return { ok: true };
  }

  const spawned = Array.isArray(chain?.agentsSpawned)
    ? chain.agentsSpawned.map((s) => String(s).toLowerCase())
    : [];
  const completed = Array.isArray(chain?.completedAgents)
    ? chain.completedAgents.map((s) => String(s).toLowerCase())
    : Number(chain?.subagentsCompleted || 0) >= spawned.length
      ? spawned
      : [];
  const skills = Array.isArray(chain?.skillsCalled)
    ? chain.skillsCalled.map((s) => String(s).toLowerCase())
    : [];

  const combinedTierText = `${handoff?.tierRan || ''} ${handoff?.fromWave || ''} ${handoff?.completedSummary || ''}`;
  const isTier0 = /tier[\s_-]*0|\bpm-(?:0[1-9]|live)\b|\balpha-0[1-9]\b|post-?mortem/i.test(combinedTierText);
  const usedAkSkill = skills.some((sk) => ACCEPTED_AK_SKILLS.has(sk));

  if (isTier0 && !usedAkSkill) {
    if (retries >= MAX_GATE_RETRIES) {
      return {
        ok: false,
        halt: true,
        reason: '[AK-KIT HALT] Exceeded max retries on Tier-0 Trade Post-Mortem wave without invoking an AgentKit skill (`ak-debug` / `ak-fix` / `ak-cook`).',
      };
    }
    return {
      ok: false,
      reason:
        "[AK-KIT GATE] Tier-0 Trade Post-Mortem wave requires genuine AgentKit skill guidance (`Skill({ skill: 'ak-debug' })` and `Skill({ skill: 'ak-fix' })`). Load the skill, verify your historical trade replay test + isolated `code-reviewer`, re-run `--handoff-write`, then finish.",
    };
  }

  if (!completed.includes('code-reviewer')) {
    if (retries >= MAX_GATE_RETRIES) {
      return {
        ok: false,
        halt: true,
        reason: '[AK-KIT HALT] Exceeded max retries without completing mandatory isolated `code-reviewer` subagent.',
      };
    }
    return {
      ok: false,
      reason:
        "[AK-KIT GATE] Wave committed code without completing the mandatory isolated `code-reviewer` subagent. Call `Agent({ subagent_type: 'code-reviewer', run_in_background: false, ... })` on `git show HEAD`, fix or revert any blocker, re-run `--handoff-write`, then finish.",
    };
  }

  return { ok: true };
}

function checkShouldWake(worktreeCwd = process.cwd(), opts = {}) {
  const mainRepoRoot = opts.mainRepoRoot || resolveMainRepoRoot();
  const explicitIdle =
    opts.handoff &&
    opts.handoff.kept === false &&
    String(opts.handoff.nextTier || '').trim().toUpperCase().startsWith('IDLE_SLEEP');
  if (explicitIdle) {
    return { shouldWake: false, reason: 'explicit-idle-sleep-handoff' };
  }
  if (process.env.QWEN_CODE_FORCE_WAKE === '1') {
    return { shouldWake: true, reason: 'forced-by-env' };
  }
  const metricsScript = path.join(worktreeCwd, 'scripts', 'core-opt-metrics.mjs');
  if (!fs.existsSync(metricsScript)) {
    return { shouldWake: true, reason: 'metrics-script-not-found' };
  }
  const dbPath = process.env.PAPER_TRADES_DB || path.join(mainRepoRoot, 'data', 'paper-trades.db');
  const polyHandoffPath =
    process.env.POLY_HANDOFF_PATH || path.join(mainRepoRoot, 'data', 'poly-next-input.json');
  try {
    const raw = execFileSync(
      process.execPath,
      [
        '--no-warnings',
        metricsScript,
        '--should-wake',
        '--json',
        '--db',
        dbPath,
        '--poly-handoff',
        polyHandoffPath,
      ],
      {
        cwd: worktreeCwd,
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    const parsed = JSON.parse(raw);
    if (typeof parsed?.shouldWake === 'boolean') {
      return parsed;
    }
  } catch {
    return { shouldWake: false, reason: 'wake-probe-error-sleep' };
  }
  return { shouldWake: false, reason: 'idle-default' };
}

function resetChain(chainPath, sessionId) {
  const now = Date.now();
  writeJson(chainPath, {
    sessionId: sessionId || 'unknown',
    startedAtMs: now,
    updatedAtMs: now,
    todoCalls: 0,
    skillsCalled: [],
    agentsSpawned: [],
    completedAgents: [],
    subagentsCompleted: 0,
  });
}

function main() {
  const paths = resolveStatePaths();
  let payload = {};
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (raw) payload = JSON.parse(raw);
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
        systemMessage: `[CORE-AUTO COMPACT PRESERVATION]\nKeep this continuation state:\n${formatCompactCore(h)}`,
      })}\n`,
    );
    return;
  }

  if (event !== 'Stop' || fs.existsSync(paths.pausePath)) {
    process.stdout.write('{"continue":true}\n');
    return;
  }

  // Fast-exit on active C6_WAVE_ABORT (<10m) so Stop hook never loops demanding --handoff-write
  const abortPath = path.join(paths.stateDir, 'wave-abort.json');
  const abortInfo = readJsonSafe(abortPath);
  if (abortInfo && Number(abortInfo.abortedAtMs || 0) > 0 && now - Number(abortInfo.abortedAtMs) < 10 * 60 * 1000) {
    writeJson(paths.trackerPath, {
      sessionId: String(payload.session_id || 'unknown'),
      lastStopAtMs: now,
      pausedReason: 'c6-wave-abort',
      abortLoopTrips: Number(abortInfo.loopTrips || 3),
    });
    resetChain(paths.chainPath, 'aborted');
    scheduleInteractiveClaudeExit();
    process.stdout.write('{"continue":true}\n');
    return;
  }

  const sessionId = String(payload.session_id || 'unknown');
  const sessionStartEnv = Number(process.env.QWEN_CODE_SESSION_STARTED_AT_MS || 0);
  const prevTracker = readJsonSafe(paths.trackerPath) || {};
  const sameSession = prevTracker.sessionId === sessionId;
  const elapsedMs =
    sameSession && typeof prevTracker.lastStopAtMs === 'number' ? now - prevTracker.lastStopAtMs : Infinity;
  const prevRelayCount = sameSession ? Number(prevTracker.relayCount || 0) : 0;

  const handoff = readJsonSafe(paths.handoffPath);
  const handoffUpdatedAtMs = Number(handoff?.updatedAtMs || 0);
  const lastRelayAtMs = sameSession
    ? Number(prevTracker.lastRelayAtMs || prevTracker.lastStopAtMs || 0)
    : 0;

  const chainRaw = readJsonSafe(paths.chainPath);
  const chain = chainRaw && (!chainRaw.sessionId || chainRaw.sessionId === sessionId) ? chainRaw : null;
  const cycleBaselineMs = Math.max(Number(chain?.startedAtMs || 0), lastRelayAtMs, sameSession ? 0 : sessionStartEnv);
  const staleHandoff = cycleBaselineMs > 0 && handoffUpdatedAtMs < cycleBaselineMs;

  const fastFailCount = elapsedMs < 12_000 && staleHandoff ? Number(prevTracker.fastFailCount || 0) + 1 : 0;
  if (fastFailCount >= 2) {
    writeJson(paths.trackerPath, {
      sessionId,
      lastStopAtMs: now,
      fastFailCount,
      relayCount: prevRelayCount,
      pausedReason: 'fast-fail-circuit-breaker',
    });
    scheduleInteractiveClaudeExit();
    process.stdout.write('{"continue":true}\n');
    return;
  }

  const hwVerdict = checkHardwareSafety(sampleHardware());
  if (hwVerdict.halt) {
    writeJson(paths.trackerPath, {
      sessionId,
      lastStopAtMs: now,
      relayCount: prevRelayCount,
      pausedReason: 'hardware-emergency-low-disk',
    });
    assertNotSymlink(paths.pausePath);
    fs.writeFileSync(paths.pausePath, `${hwVerdict.note}\n`, { encoding: 'utf8', mode: 0o600 });
    scheduleInteractiveClaudeExit();
    process.stdout.write(`${JSON.stringify({ continue: true, systemMessage: hwVerdict.note })}\n`);
    return;
  }
  if (hwVerdict.cooldownMs > 0 && !process.env.QWEN_CODE_HW_MOCK_JSON) {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, hwVerdict.cooldownMs);
  }

  const chainCheck = verifyAgentKitChain(
    handoff,
    chain,
    sameSession ? prevTracker : {},
    staleHandoff,
    cycleBaselineMs,
  );
  if (!chainCheck.ok) {
    const nextMissing = (sameSession ? Number(prevTracker.missingChainRetries || 0) : 0) + 1;
    if (chainCheck.halt) {
      writeJson(paths.trackerPath, {
        sessionId,
        lastStopAtMs: Date.now(),
        lastRelayAtMs,
        fastFailCount,
        relayCount: prevRelayCount,
        missingChainRetries: nextMissing,
        pausedReason: 'max-chain-retries-exceeded',
      });
      scheduleInteractiveClaudeExit();
      process.stdout.write(`${JSON.stringify({ continue: true, systemMessage: chainCheck.reason })}\n`);
      return;
    }
    writeJson(paths.trackerPath, {
      sessionId,
      lastStopAtMs: Date.now(),
      lastRelayAtMs,
      fastFailCount,
      relayCount: prevRelayCount,
      missingChainRetries: nextMissing,
      staleRetries: sameSession ? Number(prevTracker.staleRetries || 0) : 0,
    });
    process.stdout.write(
      `${JSON.stringify({ decision: 'block', reason: `${chainCheck.reason}${hwVerdict.note}` })}\n`,
    );
    return;
  }

  const completedAtMs = Date.now();
  if (staleHandoff) {
    const staleRetries = (sameSession ? Number(prevTracker.staleRetries || 0) : 0) + 1;
    if (staleRetries > MAX_GATE_RETRIES) {
      writeJson(paths.trackerPath, {
        sessionId,
        lastStopAtMs: completedAtMs,
        lastRelayAtMs,
        fastFailCount,
        relayCount: prevRelayCount,
        staleRetries,
        pausedReason: 'max-stale-handoff-retries-exceeded',
      });
      scheduleInteractiveClaudeExit();
      process.stdout.write('{"continue":true}\n');
      return;
    }
    writeJson(paths.trackerPath, {
      sessionId,
      lastStopAtMs: completedAtMs,
      lastRelayAtMs,
      fastFailCount,
      relayCount: prevRelayCount,
      missingChainRetries: 0,
      staleRetries,
    });
    process.stdout.write(
      `${JSON.stringify({
        decision: 'block',
        reason: `[CORE-AUTO RELAY] Persist wave output via \`node scripts/core-opt-metrics.mjs --handoff-write --wave ... --tier-ran "..." --commit ... --before ... --after ... --kept ... --summary "..." --next-tier "..." --next-files "..." --first-step "..."\` before finishing.${hwVerdict.note}`,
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
    writeJson(paths.trackerPath, {
      sessionId,
      lastStopAtMs: completedAtMs,
      lastRelayAtMs: completedAtMs,
      fastFailCount: 0,
      relayCount: nextRelayCount,
      rotatedAtBytes: transcriptBytes,
      pausedReason: 'clean-session-rotation',
    });
    resetChain(paths.chainPath, 'rotated');
    scheduleInteractiveClaudeExit();
    process.stdout.write('{"continue":true}\n');
    return;
  }

  const wakeCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : process.cwd();
  const wake = checkShouldWake(wakeCwd, { mainRepoRoot: paths.mainRepoRoot, handoff });
  if (!wake.shouldWake) {
    writeJson(paths.trackerPath, {
      sessionId,
      lastStopAtMs: completedAtMs,
      lastRelayAtMs: completedAtMs,
      fastFailCount: 0,
      relayCount: nextRelayCount,
      pausedReason: 'idle-no-alpha-hypotheses',
      idleReason: wake.reason,
    });
    resetChain(paths.chainPath, 'idle');
    scheduleInteractiveClaudeExit();
    process.stdout.write(
      `${JSON.stringify({
        continue: true,
        systemMessage: `[CORE-AUTO IDLE] ${wake.reason} — exiting cleanly so qwen-code sleeps and reserves 100% CPU/GPU for qwen-poly.`,
      })}\n`,
    );
    return;
  }

  writeJson(paths.trackerPath, {
    sessionId,
    lastStopAtMs: completedAtMs,
    lastRelayAtMs: completedAtMs,
    fastFailCount: 0,
    relayCount: nextRelayCount,
    missingChainRetries: 0,
    staleRetries: 0,
  });
  resetChain(paths.chainPath, sessionId);

  process.stdout.write(
    `${JSON.stringify({
      decision: 'block',
      reason: `[CORE-AUTO AGENTKIT RELAY #${nextRelayCount}/${MAX_RELAYS_PER_SESSION}] Active PolyKit mission (${wake.nextMissionId || 'Alpha R&D'}). Previous wave output loaded:\n${formatCompactCore(handoff)}\n\nNever stop or ask open questions. Run \`/core-auto\` step-by-step: \`node scripts/core-opt-metrics.mjs --wave-packet\` -> prioritize TIER 0A Trade Post-Mortem / TIER 0B Alpha R&D (\`${wake.nextMissionId || 'PM/ALPHA'}\`) via \`Skill('ak-debug')\` + \`Skill('ak-fix')\`/\`Skill('ak-cook')\` + replay Vitest test + MANDATORY isolated foreground \`code-reviewer\` -> commit & \`--ff-only\` merge to \`main\` + \`m1-gate pnpm run build:fast\` -> \`--handoff-write\`. NEVER edit unrelated non-PolyKit files.${hwVerdict.note}`,
    })}\n`,
  );
}

if (require.main === module) {
  try {
    main();
  } catch {
    process.stdout.write('{"continue":true}\n');
  }
} else {
  module.exports = {
    verifyAgentKitChain,
    checkShouldWake,
    isClaudeProcessCommand,
    checkHardwareSafety,
    formatCompactCore,
  };
}
