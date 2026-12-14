import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_WATCHDOG_CONFIG,
  computeBackoffMs,
  evaluateWatchdogTick,
  pruneRestartWindow,
  shouldRunMultiAssetShadowScan,
} from '../../scripts/polykit-metal/desk-watchdog-core.mjs';
import { classifyCoreWaveExit } from '../../scripts/core-auto/qwen-code.mjs';
import { buildTrustedClaudeJson } from '../../scripts/polykit-metal/polykit-metal.mjs';
import { readModuleTreeSafe } from '../../scripts/core-opt-metrics.mjs';
import { computeMetalServerPlan } from '../../scripts/polykit-metal/hardware-profile.mjs';

const require = createRequire(import.meta.url);
const { formatCompactPoly, computeAdaptiveQuietCooldownMs, classifyAppleHardware } = require('../../scripts/polykit-metal/hooks/poly-metal-relay.cjs');

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const SAFETY_GUARD_PATH = path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-safety-guard.cjs');

test('desk-watchdog-core returns HEALTHY when all services are alive and poly heartbeat is fresh', () => {
  const nowMs = 1_800_000_000_000;
  const tick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: true, staleSec: 45 },
    code: { alive: true },
    restartHistory: {},
  });
  assert.equal(tick.status, 'HEALTHY');
  assert.equal(tick.failClosedTriggered, false);
  assert.equal(tick.services.poly.action, 'none');
  assert.equal(tick.alerts.length, 0);
});

test('desk-watchdog-core triggers restart on dead process or zombie heartbeat stall >15m', () => {
  const nowMs = 1_800_000_000_000;
  const deadTick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: false, staleSec: 120 },
    code: { alive: true },
  });
  assert.equal(deadTick.status, 'RECOVERING');
  assert.equal(deadTick.services.poly.action, 'restart');
  assert.equal(deadTick.services.poly.reason, 'process-dead');

  const zombieTick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: true, staleSec: 950 },
    code: { alive: true },
  });
  assert.equal(zombieTick.status, 'RECOVERING');
  assert.equal(zombieTick.services.poly.action, 'restart');
  assert.match(zombieTick.services.poly.reason, /heartbeat-zombie-stall/);

  // Post-restart grace window: alive poly with staleSec=950 but restarted 60s ago MUST NOT re-kill itself!
  const postRestartGrace = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: true, staleSec: 950 },
    code: { alive: true },
    restartHistory: { poly: [nowMs - 60_000] },
  });
  assert.equal(postRestartGrace.status, 'HEALTHY');
  assert.equal(postRestartGrace.services.poly.action, 'none');
});

test('desk-watchdog-core enforces backoff cooldown, manual pause, 5/hr anti-thrash cap, and hardware halt', () => {
  const nowMs = 1_800_000_000_000;
  // Backoff cooldown: 1 restart 2s ago (backoff is 5s) -> wait-backoff
  const backoffTick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: false },
    code: { alive: true },
    restartHistory: { poly: [nowMs - 2000] },
  });
  assert.equal(backoffTick.services.poly.action, 'wait-backoff');
  assert.equal(computeBackoffMs(1, DEFAULT_WATCHDOG_CONFIG.backoffSec), 5000);
  assert.equal(computeBackoffMs(3, DEFAULT_WATCHDOG_CONFIG.backoffSec), 45000);

  // Manual pause flag -> never restart
  const pausedTick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: false, paused: true },
    code: { alive: false, paused: true },
  });
  assert.equal(pausedTick.services.poly.action, 'paused');
  assert.equal(pausedTick.services.code.action, 'paused');
  assert.equal(pausedTick.status, 'HEALTHY');

  // 5 restarts within 1 hour -> DEGRADED_HALT + failClosedTriggered
  const recent5 = [nowMs - 300_000, nowMs - 240_000, nowMs - 180_000, nowMs - 120_000, nowMs - 60_000];
  const thrashTick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: false },
    code: { alive: true },
    restartHistory: { poly: recent5 },
  });
  assert.equal(thrashTick.status, 'DEGRADED_HALT');
  assert.equal(thrashTick.failClosedTriggered, true);
  assert.equal(thrashTick.services.poly.action, 'halt');

  // Old restarts (>1h ago) are pruned out of budget
  assert.equal(pruneRestartWindow([nowMs - 4_000_000, nowMs - 60_000], nowMs).length, 1);

  // Hardware emergency -> immediate DEGRADED_HALT
  const hwTick = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true },
    poly: { alive: true, staleSec: 10, hardwareEmergency: true },
    code: { alive: true },
  });
  assert.equal(hwTick.status, 'DEGRADED_HALT');
  assert.equal(hwTick.failClosedTriggered, true);
});

test('qwen-code classifyCoreWaveExit self-heals transient stale-handoff up to 2x and core-safety-guard locks watchdog files', () => {
  assert.deepEqual(
    classifyCoreWaveExit({ pausedReason: 'max-stale-handoff-retries-exceeded', consecutiveRecoverableBreakers: 0 }),
    { action: 'rotate-recover', nextConsecutive: 1 },
  );
  assert.deepEqual(
    classifyCoreWaveExit({ pausedReason: 'max-chain-retries-exceeded', consecutiveRecoverableBreakers: 2 }),
    { action: 'halt', nextConsecutive: 3 },
  );
  assert.equal(
    classifyCoreWaveExit({ pausedReason: 'hardware-emergency-low-disk', consecutiveRecoverableBreakers: 0 }).action,
    'halt',
  );

  for (const rel of ['scripts/polykit-metal/desk-watchdog.mjs', 'scripts/polykit-metal/desk-watchdog-core.mjs']) {
    const res = spawnSync(process.execPath, [SAFETY_GUARD_PATH], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: rel } }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `Expected core-safety-guard to block Edit on ${rel}`);
  }
  for (const cmd of ['node scripts/polykit-metal/desk-watchdog.mjs stop', 'pkill -f desk-watchdog']) {
    const res = spawnSync(process.execPath, [SAFETY_GUARD_PATH], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `Expected core-safety-guard to block Bash command: ${cmd}`);
  }
});

test('polykit-metal buildTrustedClaudeJson preserves existing state and pre-seeds workspace trust', () => {
  const merged = buildTrustedClaudeJson(
    { userID: 'keep-me', numStartups: 12, projects: { '/other': { hasTrustDialogAccepted: true } } },
    ['/Users/macbook/.local/share/polykit-metal/desk-workspace', '/Users/macbook'],
  );
  assert.equal(merged.userID, 'keep-me');
  assert.equal(merged.numStartups, 12);
  assert.equal(merged.hasCompletedOnboarding, true);
  assert.equal(merged.projects['/other'].hasTrustDialogAccepted, true);
  assert.equal(merged.projects['/Users/macbook/.local/share/polykit-metal/desk-workspace'].hasTrustDialogAccepted, true);
  assert.equal(merged.projects['/Users/macbook'].hasTrustDialogAccepted, true);
});

test('watchdog 3-tick backend hysteresis prevents false restarts and codeStaleSec catches hung qwen-code waves', () => {
  const nowMs = 1_800_000_000_000;
  // Transient 1/3 and 2/3 backend misses -> wait-hysteresis (never burn restart budget!)
  const miss1 = evaluateWatchdogTick({
    nowMs,
    backend: { alive: false, consecutiveFailures: 1 },
    poly: { alive: true, staleSec: 20 },
    code: { alive: true, staleSec: 300 },
  });
  assert.equal(miss1.services.backend.action, 'wait-hysteresis');
  assert.equal(miss1.alerts.length, 0);

  // 3/3 sustained down -> restart
  const miss3 = evaluateWatchdogTick({
    nowMs,
    backend: { alive: false, consecutiveFailures: 3 },
    poly: { alive: true, staleSec: 20 },
    code: { alive: true, staleSec: 300 },
  });
  assert.equal(miss3.services.backend.action, 'restart');

  // Hung qwen-code wave (> 45 min = 2700s) -> restart
  const hungCode = evaluateWatchdogTick({
    nowMs,
    backend: { alive: true, consecutiveFailures: 0 },
    poly: { alive: true, staleSec: 20 },
    code: { alive: true, staleSec: 2800 },
  });
  assert.equal(hungCode.services.code.action, 'restart');
  assert.match(hungCode.services.code.reason, /heartbeat-zombie-stall/);
});

test('readModuleTreeSafe scans barrel + companion modules and poly-metal-relay forces deep-tournament after >=6 zero-trade watch turns', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-tree-test-'));
  try {
    const dir = path.join(tmpDir, 'src/desk/paper-recorder');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'poly-realtime-streamer.ts'), "export * from './poly-realtime-streamer-entry-gate';\n");
    fs.writeFileSync(path.join(dir, 'poly-realtime-streamer-entry-gate.ts'), 'export function evaluateLongshotCalibrationGuard() { return true; }\n');
    const combined = readModuleTreeSafe(tmpDir, 'src/desk/paper-recorder/poly-realtime-streamer.ts');
    assert.match(combined, /evaluateLongshotCalibrationGuard/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const starved = formatCompactPoly({
    sessionSeq: 1054,
    lastMode: 'watch',
    tradesEnteredLastTurn: 0,
    consecutiveZeroTradeTurns: 7,
    recommendedNextMode: 'watch',
    firstSafeStep: 'Run watch',
  });
  assert.match(starved, /RecommendedNextMode=deep-tournament/);
  assert.match(starved, /scout-packet --limit 12/);
});

test('cool-fast profile trims M1 Max peak wattage/RAM and adaptive quiet cooldown preserves 0ms active response', () => {
  const m1Max = { isAppleSilicon: true, totalRamGb: 64, pCores: 8, eCores: 2, wiredLimitMb: 50000 };
  const cool = computeMetalServerPlan(m1Max, { modelPath: '/tmp/m.gguf', thermalProfile: 'cool-fast' });
  assert.equal(cool.args[cool.args.indexOf('--ctx-size') + 1], '73728');
  assert.equal(cool.args[cool.args.indexOf('--kv-unified-per-slot') + 1], '65536');
  assert.equal(cool.args[cool.args.indexOf('--load-mode') + 1], 'mmap');
  assert.equal(cool.args[cool.args.indexOf('--ubatch-size') + 1], '2048');
  assert.equal(cool.args[cool.args.indexOf('--threads') + 1], '8');
  assert.equal(cool.args[cool.args.indexOf('--threads-batch') + 1], '8');
  assert.equal(cool.args[cool.args.indexOf('--parallel') + 1], '2');
  assert.equal(cool.args[cool.args.indexOf('--spec-draft-n-max') + 1], '8');
  assert.equal(cool.args[cool.args.indexOf('--spec-draft-p-min') + 1], '0.35');
  assert.equal(cool.args[cool.args.indexOf('--cache-ram') + 1], '4096');
  assert.equal(cool.args[cool.args.indexOf('--ctx-checkpoints') + 1], '16');
  assert.equal(cool.args[cool.args.indexOf('--checkpoint-min-step') + 1], '2048');
  assert.equal(cool.args[cool.args.indexOf('--reasoning-budget') + 1], '256');
  assert.equal(cool.args[cool.args.indexOf('--slot-prompt-similarity') + 1], '0.1');
  assert.equal(cool.args.includes('--reasoning-preserve'), true);
  assert.equal(cool.args.includes('--no-reasoning-preserve'), false);
  assert.equal(cool.args.includes('--no-webui'), true);

  const maxP = computeMetalServerPlan(m1Max, { modelPath: '/tmp/m.gguf', thermalProfile: 'max' });
  assert.equal(maxP.args[maxP.args.indexOf('--ctx-size') + 1], '73728');
  assert.equal(maxP.args[maxP.args.indexOf('--ubatch-size') + 1], '2048');

  const tier32 = computeMetalServerPlan({ isAppleSilicon: true, totalRamGb: 32, pCores: 8, eCores: 2, wiredLimitMb: 0 }, { modelPath: '/tmp/m.gguf', thermalProfile: 'cool-fast' });
  assert.equal(tier32.supportedLocal35B, true);
  assert.equal(tier32.recommendedQuant, 'UD-IQ3_XXS');
  assert.equal(tier32.minDiskGb, 22);
  assert.equal(tier32.args[tier32.args.indexOf('--fit') + 1], 'on');
  assert.equal(tier32.args[tier32.args.indexOf('--cache-type-k') + 1], 'q8_0');
  assert.equal(tier32.args[tier32.args.indexOf('--cache-type-v') + 1], 'q8_0');
  assert.equal(tier32.args[tier32.args.indexOf('--cache-type-v-draft') + 1], 'q8_0');

  const tier24 = computeMetalServerPlan({ isAppleSilicon: true, totalRamGb: 24, pCores: 4, eCores: 4, wiredLimitMb: 0 }, { modelPath: '/tmp/m.gguf', thermalProfile: 'cool-fast' });
  assert.equal(tier24.supportedLocal35B, true);
  assert.equal(tier24.ctxSize, 32768);
  assert.equal(tier24.perSlotCtxSize, 24576);
  assert.equal(tier24.kvTypeV, 'q8_0');

  const tier16 = computeMetalServerPlan({ isAppleSilicon: true, totalRamGb: 16, pCores: 4, eCores: 4, wiredLimitMb: 0 }, { modelPath: '/tmp/m.gguf' });
  assert.equal(tier16.supportedLocal35B, false);
  assert.equal(cool.recommendedQuant, 'UD-IQ4_XS');

  // 0ms when trade entered or active stop-loss/harvest alert
  assert.equal(computeAdaptiveQuietCooldownMs({ handoff: { tradesEnteredLastTurn: 1, lastMode: 'watch', consecutiveZeroTradeTurns: 0 } }), 0);
  assert.equal(computeAdaptiveQuietCooldownMs({ handoff: { tradesEnteredLastTurn: 0, lastMode: 'watch', consecutiveZeroTradeTurns: 10 }, hasActiveAlerts: true }), 0);
  // 12s on quiet watch, 25s on zeroStreak >= 5
  assert.equal(computeAdaptiveQuietCooldownMs({ handoff: { tradesEnteredLastTurn: 0, lastMode: 'watch', consecutiveZeroTradeTurns: 2 } }), 12_000);
  assert.equal(computeAdaptiveQuietCooldownMs({ handoff: { tradesEnteredLastTurn: 0, lastMode: 'watch', consecutiveZeroTradeTurns: 6 } }), 25_000);
});

test('shouldRunMultiAssetShadowScan enforces 30m cadence, pause-all/halt respect, skew, and inFlight guard', () => {
  const nowMs = 1_800_000_000_000;
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: 0, paused: false, inFlight: false }), true);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: 0, paused: true, inFlight: false }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: 0, halted: true, inFlight: false }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: 0, paused: false, inFlight: true }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: nowMs - 10 * 60_000 }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: nowMs - 30 * 60_000 }), true);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: nowMs + 31 * 60_000 }), true);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs: Number.NaN, lastRunMs: 0 }), false);
  assert.equal(shouldRunMultiAssetShadowScan({ nowMs, lastRunMs: 0, intervalMs: 0 }), false);
});

test('desk-watchdog keeps Slot 2 strictly opt-in via POLYKIT_CODE_SLOTS (never auto-spawns from leftover worktree)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts/polykit-metal/desk-watchdog.mjs'), 'utf8');
  assert.match(src, /const slot2Enabled = Boolean\(process\.env\.POLYKIT_CODE_SLOTS\?\.includes\('2'\)\);/);
  assert.doesNotMatch(src, /fs\.existsSync\(path\.join\(paths\.repoRoot,\s*'\.worktrees',\s*'qwen4-core-auto-2'\)\)/);
});

test('classifyAppleHardware ignores macOS I/O-inflated load1 below 3.0x cores while preserving VM, swap, disk, thermal brakes', () => {
  const normalIoBurst = classifyAppleHardware({
    cpuCount: 10,
    vmPressure: 1,
    swapUsedMb: 2200,
    swapTotalMb: 3072,
    load1: 25.0,
    ssdFreeGb: 120,
    thermalThrottled: false,
  });
  assert.equal(normalIoBurst.level, 'NORMAL');
  assert.equal(normalIoBurst.cooldownMs, 0);

  const warnLoad = classifyAppleHardware({
    cpuCount: 10,
    vmPressure: 1,
    swapUsedMb: 2200,
    swapTotalMb: 3072,
    load1: 31.5,
    ssdFreeGb: 120,
    thermalThrottled: false,
  });
  assert.equal(warnLoad.level, 'WARN');
  assert.equal(warnLoad.cooldownMs, 5_000);

  const critLoad = classifyAppleHardware({
    cpuCount: 10,
    vmPressure: 1,
    swapUsedMb: 2200,
    swapTotalMb: 3072,
    load1: 50.5,
    ssdFreeGb: 120,
    thermalThrottled: false,
  });
  assert.equal(critLoad.level, 'CRITICAL');
  assert.equal(critLoad.cooldownMs, 20_000);

  const realVmCrit = classifyAppleHardware({
    cpuCount: 10,
    vmPressure: 4,
    swapUsedMb: 2200,
    swapTotalMb: 3072,
    load1: 3.0,
    ssdFreeGb: 120,
    thermalThrottled: false,
  });
  assert.equal(realVmCrit.level, 'CRITICAL');

  const realTherm = classifyAppleHardware({
    cpuCount: 10,
    vmPressure: 1,
    swapUsedMb: 2200,
    swapTotalMb: 3072,
    load1: 3.0,
    ssdFreeGb: 120,
    thermalThrottled: true,
  });
  assert.equal(realTherm.level, 'CRITICAL');

  const lowDisk = classifyAppleHardware({
    cpuCount: 10,
    vmPressure: 1,
    swapUsedMb: 2200,
    swapTotalMb: 3072,
    load1: 3.0,
    ssdFreeGb: 7.5,
    thermalThrottled: false,
  });
  assert.equal(lowDisk.level, 'EMERGENCY_DISK');
});
