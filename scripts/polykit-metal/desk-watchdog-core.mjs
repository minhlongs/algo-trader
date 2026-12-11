#!/usr/bin/env node
/**
 * desk-watchdog-core.mjs — Pure Self-Healing Watchdog State Machine (< 160 LOC).
 *
 * Evaluates liveness, zombie heartbeat stalls, manual pause flags, exponential backoff,
 * hourly restart budgets (anti-thrash), and Dead-Man's Switch fail-closed alerts for
 * `backend` (:8091/:8090), `poly` (qwen-poly), and `code` (qwen-code).
 */

export const DEFAULT_WATCHDOG_CONFIG = Object.freeze({
  pollSec: 30,
  polyStaleSec: 900, // 15 min without poly-next-input.json update => zombie stall
  maxRestartsPerHour: 5,
  backoffSec: [5, 15, 45, 90, 180],
});

const HOUR_MS = 3_600_000;

export function pruneRestartWindow(timestampsMs, nowMs, windowMs = HOUR_MS) {
  if (!Array.isArray(timestampsMs)) return [];
  const cutoff = nowMs - windowMs;
  return timestampsMs.filter((t) => typeof t === 'number' && Number.isFinite(t) && t >= cutoff && t <= nowMs + 60_000);
}

export function computeBackoffMs(restartsInWindow, backoffSec = DEFAULT_WATCHDOG_CONFIG.backoffSec) {
  if (!restartsInWindow || restartsInWindow <= 0) return 0;
  const idx = Math.min(restartsInWindow - 1, backoffSec.length - 1);
  return Math.max(0, Number(backoffSec[idx] || 0)) * 1000;
}

export function evaluateServiceHealth({
  name,
  alive,
  paused = false,
  staleSec = null,
  maxStaleSec = null,
  hardwareEmergency = false,
  restartTimestamps = [],
  nowMs,
  config = DEFAULT_WATCHDOG_CONFIG,
}) {
  const recent = pruneRestartWindow(restartTimestamps, nowMs);
  const restartsLastHour = recent.length;

  if (hardwareEmergency) {
    return {
      name,
      status: 'DEGRADED_HALT',
      action: 'halt',
      reason: 'hardware-emergency-low-disk',
      restartsLastHour,
      staleSec,
    };
  }
  if (paused) {
    return {
      name,
      status: 'PAUSED',
      action: 'paused',
      reason: 'manual-pause-flag',
      restartsLastHour,
      staleSec,
    };
  }

  const lastRestartMs = recent.length > 0 ? Math.max(...recent) : 0;
  const effectiveStaleSec =
    staleSec == null
      ? null
      : lastRestartMs > 0
        ? Math.min(staleSec, Math.max(0, (nowMs - lastRestartMs) / 1000))
        : staleSec;
  const isZombie = alive && maxStaleSec != null && effectiveStaleSec != null && effectiveStaleSec > maxStaleSec;
  if (alive && !isZombie) {
    return {
      name,
      status: 'HEALTHY',
      action: 'none',
      reason: 'ok',
      restartsLastHour,
      staleSec: effectiveStaleSec,
    };
  }

  const failureReason = !alive ? 'process-dead' : `heartbeat-zombie-stall(${Math.round(effectiveStaleSec)}s>${maxStaleSec}s)`;
  if (restartsLastHour >= config.maxRestartsPerHour) {
    return {
      name,
      status: 'DEGRADED_HALT',
      action: 'halt',
      reason: `restart-budget-exceeded(${restartsLastHour}/${config.maxRestartsPerHour}):${failureReason}`,
      restartsLastHour,
      staleSec: effectiveStaleSec,
    };
  }

  const backoffMs = computeBackoffMs(restartsLastHour, config.backoffSec);
  if (lastRestartMs > 0 && nowMs - lastRestartMs < backoffMs) {
    return {
      name,
      status: 'RECOVERING',
      action: 'wait-backoff',
      reason: `backoff-cooldown:${failureReason}`,
      restartsLastHour,
      staleSec,
    };
  }

  return {
    name,
    status: 'RECOVERING',
    action: 'restart',
    reason: failureReason,
    restartsLastHour,
    staleSec,
  };
}

export function evaluateWatchdogTick({
  nowMs = Date.now(),
  backend,
  poly,
  code,
  restartHistory = {},
  config = DEFAULT_WATCHDOG_CONFIG,
}) {
  const services = {
    backend: evaluateServiceHealth({
      name: 'backend',
      alive: Boolean(backend?.alive),
      paused: Boolean(backend?.paused),
      hardwareEmergency: Boolean(backend?.hardwareEmergency),
      restartTimestamps: restartHistory.backend || [],
      nowMs,
      config,
    }),
    poly: evaluateServiceHealth({
      name: 'poly',
      alive: Boolean(poly?.alive),
      paused: Boolean(poly?.paused),
      staleSec: poly?.staleSec ?? null,
      maxStaleSec: config.polyStaleSec,
      hardwareEmergency: Boolean(poly?.hardwareEmergency),
      restartTimestamps: restartHistory.poly || [],
      nowMs,
      config,
    }),
    code: evaluateServiceHealth({
      name: 'code',
      alive: Boolean(code?.alive),
      paused: Boolean(code?.paused),
      hardwareEmergency: Boolean(code?.hardwareEmergency),
      restartTimestamps: restartHistory.code || [],
      nowMs,
      config,
    }),
  };

  const list = [services.backend, services.poly, services.code];
  const alerts = list
    .filter((s) => s.status === 'DEGRADED_HALT' || s.action === 'restart')
    .map((s) => `[${s.name}] ${s.status}: ${s.reason}`);

  const hasHalt = list.some((s) => s.status === 'DEGRADED_HALT');
  const hasRecovering = list.some((s) => s.status === 'RECOVERING');
  const status = hasHalt ? 'DEGRADED_HALT' : hasRecovering ? 'RECOVERING' : 'HEALTHY';

  return {
    timestampIso: new Date(nowMs).toISOString(),
    status,
    failClosedTriggered: hasHalt,
    services,
    alerts,
    restartsLastHourTotal: list.reduce((acc, s) => acc + s.restartsLastHour, 0),
  };
}
