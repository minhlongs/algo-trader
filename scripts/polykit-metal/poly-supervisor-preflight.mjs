#!/usr/bin/env node
/**
 * poly-supervisor-preflight.mjs — Deterministic supervisor preflight (< 120 LOC).
 *
 * Eliminates wasted Qwen4 LLM turns in `polykit-metal.mjs ui`:
 *   1. Supervisor-side `hw-brake`: sleeps outside the LLM when host load/memory pressure is high
 *      (zero `sleep && uptime` LLM turns).
 *   2. Deterministic zero-candidate bypass: when `watch` mode has >=3 zero-trade turns, 0 open
 *      positions, and 0 urgent exit alerts, skips up to 2 consecutive LLM wakes while refreshing
 *      the handoff heartbeat so `desk-watchdog` never flags a false zombie stall.
 */
import fs from 'node:fs';
import os from 'node:os';

const DEFAULT_HW_BRAKE_SLEEP_SEC = 60;
const DEFAULT_QUIET_BYPASS_SLEEP_SEC = 90;
const MAX_CONSECUTIVE_BYPASSES = 2;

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
  return { cpuCount, load1, vmPressure: 1, thermalThrottled: false };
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
  openPositionCount = null,
  urgentAlertCount = 0,
  loadRatioThreshold = 1.35,
} = {}) {
  const cpuCount = Math.max(1, Number(hw?.cpuCount || 8));
  const load1 = Number(hw?.load1 ?? 0);
  const vmPressure = Number(hw?.vmPressure ?? 1);
  const thermalThrottled = Boolean(hw?.thermalThrottled);

  if (thermalThrottled || vmPressure >= 2 || load1 >= cpuCount * loadRatioThreshold) {
    return {
      action: 'sleep-hw-brake',
      sleepSec: DEFAULT_HW_BRAKE_SLEEP_SEC,
      reason: `hw-brake(load1=${load1.toFixed(1)}/${cpuCount},vm=${vmPressure},thermal=${thermalThrottled})`,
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

  if (
    nextMode === 'watch' &&
    zeroStreak >= 3 &&
    openCount === 0 &&
    Number(urgentAlertCount) === 0 &&
    consecutiveBypasses < MAX_CONSECUTIVE_BYPASSES
  ) {
    return {
      action: 'bypass-zero-candidate',
      sleepSec: DEFAULT_QUIET_BYPASS_SLEEP_SEC,
      reason: `quiet-watch-bypass(zeroStreak=${zeroStreak},open=0,bypass=${consecutiveBypasses + 1}/${MAX_CONSECUTIVE_BYPASSES})`,
    };
  }

  return { action: 'wake-llm', sleepSec: 0, reason: 'ready' };
}
