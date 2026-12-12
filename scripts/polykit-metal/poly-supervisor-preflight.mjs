#!/usr/bin/env node
/**
 * poly-supervisor-preflight.mjs — Deterministic supervisor preflight (< 120 LOC).
 *
 * Eliminates wasted Qwen4 LLM turns in `polykit-metal.mjs ui`:
 *   1. Supervisor-side `hw-brake`: sleeps outside the LLM when host load/memory pressure is high
 *      (zero `sleep && uptime` LLM turns).
 *   2. Deterministic zero-candidate bypass: when `watch` mode has >=3 zero-trade turns and 0 urgent
 *      exit alerts, skips 1 quiet LLM wake (25s) while refreshing the handoff heartbeat so
 *      `desk-watchdog` never flags a false zombie stall.
 */
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const DEFAULT_HW_BRAKE_SLEEP_SEC = 20;
const DEFAULT_QUIET_BYPASS_SLEEP_SEC = 25;
const MAX_CONSECUTIVE_BYPASSES = 1;
const MAX_CONSECUTIVE_HW_BRAKES = 1;

export function sampleHostLoad(env = process.env) {
  if (env.POLYKIT_HW_MOCK_JSON) {
    try {
      const m = JSON.parse(env.POLYKIT_HW_MOCK_JSON);
      return {
        cpuCount: Math.max(1, Number(m.cpuCount || os.cpus().length || 8)),
        load1: Number(m.load1 ?? 0),
        vmPressure: Number(m.vmPressure ?? 1),
        thermalThrottled: Boolean(m.thermalThrottled),
      };
    } catch {
      // Fall through to live host sample
    }
  }
  const cpuCount = Math.max(1, os.cpus().length || 8);
  const load1 = Number((os.loadavg()[0] || 0).toFixed(2));
  let vmPressure = 1;
  if (process.platform === 'darwin') {
    try {
      const raw = execFileSync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 1) vmPressure = parsed;
    } catch {
      // Non-fatal fallback
    }
  }
  return { cpuCount, load1, vmPressure, thermalThrottled: false };
}

export function readHandoffSafe(handoffPath) {
  try {
    if (!handoffPath || !fs.existsSync(handoffPath)) return null;
    return JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
  } catch {
    return null;
  }
}

export function touchHandoffHeartbeat(handoffPath, nowMs = Date.now()) {
  try {
    const cur = readHandoffSafe(handoffPath);
    if (!cur || typeof cur !== 'object') return false;
    // Write heartbeatAtMs separately from updatedAtMs so ALPHA-03 never mistakes a supervisor sleep for a fresh LLM turn
    cur.heartbeatAtMs = nowMs;
    const tmp = `${handoffPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, handoffPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide whether the supervisor should sleep deterministically or wake Qwen4.
 */
export function evaluateSupervisorPreflight({
  handoff = null,
  hw = null,
  consecutiveBypasses = 0,
  consecutiveHwBrakes = 0,
  openPositionCount = null,
  urgentAlertCount = 0,
  postureMode = null,
  tradeableCandidateCount = null,
  loadRatioThreshold = 5.0,
} = {}) {
  const cpuCount = Math.max(1, Number(hw?.cpuCount || 8));
  const load1 = Number(hw?.load1 ?? 0);
  const vmPressure = Number(hw?.vmPressure ?? 1);
  const thermalThrottled = Boolean(hw?.thermalThrottled);

  // macOS loadavg inflates on I/O wait even when CPU is 80% idle; require severe load (>=5.0x cores),
  // real vmPressure >= 2, or thermal throttle, and cap consecutive brakes so qwen-poly never starves forever.
  const criticalVm = vmPressure >= 4;
  const hwStressed = thermalThrottled || vmPressure >= 2 || load1 >= cpuCount * loadRatioThreshold;
  if (hwStressed && (criticalVm || consecutiveHwBrakes < MAX_CONSECUTIVE_HW_BRAKES)) {
    return {
      action: 'sleep-hw-brake',
      sleepSec: DEFAULT_HW_BRAKE_SLEEP_SEC,
      reason: `hw-brake(load1=${load1.toFixed(1)}/${cpuCount},vm=${vmPressure},thermal=${thermalThrottled},brake=${consecutiveHwBrakes + 1}/${MAX_CONSECUTIVE_HW_BRAKES})`,
    };
  }

  // Deterministic 0-token Execution Graph short-circuit (BAT_CHIEN) when AN_BINH or 0 tradeable candidates
  const normPosture = String(postureMode || handoff?.postureMode || '').toUpperCase();
  if (
    normPosture === 'AN_BINH' &&
    Number(urgentAlertCount) === 0 &&
    consecutiveBypasses < MAX_CONSECUTIVE_BYPASSES
  ) {
    return {
      action: 'short-circuit-bat-chien',
      sleepSec: DEFAULT_QUIET_BYPASS_SLEEP_SEC,
      reason: `bat-chien-an-binh(urgent=0,bypass=${consecutiveBypasses + 1}/${MAX_CONSECUTIVE_BYPASSES})`,
    };
  }
  const effCandidates =
    tradeableCandidateCount !== null && tradeableCandidateCount !== undefined
      ? Number(tradeableCandidateCount)
      : handoff?.tradeableCandidateCount !== null && handoff?.tradeableCandidateCount !== undefined
        ? Number(handoff.tradeableCandidateCount)
        : null;
  if (
    effCandidates !== null &&
    Number.isFinite(effCandidates) &&
    effCandidates === 0 &&
    Number(urgentAlertCount) === 0 &&
    consecutiveBypasses < MAX_CONSECUTIVE_BYPASSES
  ) {
    return {
      action: 'short-circuit-bat-chien',
      sleepSec: DEFAULT_QUIET_BYPASS_SLEEP_SEC,
      reason: `bat-chien-zero-candidates(urgent=0,bypass=${consecutiveBypasses + 1}/${MAX_CONSECUTIVE_BYPASSES})`,
    };
  }

  const nextMode = String(handoff?.recommendedNextMode || '').toLowerCase();
  const zeroStreak = Number(handoff?.consecutiveZeroTradeTurns ?? 0);
  const openCount =
    openPositionCount !== null
      ? Number(openPositionCount)
      : Array.isArray(handoff?.watchPositions)
        ? handoff.watchPositions.length
        : Number(handoff?.openPositionCount ?? 0);

  // Allow 1 quiet watch bypass (25s) whenever zero urgent alerts exist,
  // including when calm open positions or multi-hour calibration-hold trades are open.
  if (
    nextMode === 'watch' &&
    zeroStreak >= 3 &&
    Number(urgentAlertCount) === 0 &&
    consecutiveBypasses < MAX_CONSECUTIVE_BYPASSES
  ) {
    return {
      action: 'bypass-zero-candidate',
      sleepSec: DEFAULT_QUIET_BYPASS_SLEEP_SEC,
      reason: `quiet-watch-bypass(zeroStreak=${zeroStreak},open=${openCount},bypass=${consecutiveBypasses + 1}/${MAX_CONSECUTIVE_BYPASSES})`,
    };
  }

  return { action: 'wake-llm', sleepSec: 0, reason: 'ready' };
}
