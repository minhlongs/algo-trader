import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateLivePolyLogTriggers } from '../../scripts/core-opt-live-triggers.mjs';
import { evaluateExtendedAlphaMissions } from '../../scripts/core-opt-evergreen-queue.mjs';
import { CURATED_AK_AGENTS, CURATED_AK_SKILLS, findRunningQwenCodeUiPid } from '../../scripts/core-auto/qwen-code.mjs';
import { runH3MakerOosBenchmark } from '../../scripts/multi-asset-oos-benchmark.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const GUARD_PATH = path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-safety-guard.cjs');

function runGuard(payload) {
  return spawnSync(process.execPath, [GUARD_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, QWEN_CODE_STATE_DIR: '' },
  });
}

test('PM-LIVE-LINTER snoozes in stage-only mode when already staged or recently HOLD', () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const postmortem = {
    alphaWatchedMtimeMs: now - 4 * 3600 * 1000,
    behavior: { linter: { available: true, latestEventMs: now - 60_000, lint24h: 31, L1: 0, L2: 0, L3: 0, L4: 31 } },
  };

  const active = evaluateLivePolyLogTriggers({ cwd: REPO_ROOT, postmortem, nowMs: now, stageOnly: false });
  assert.ok(active.some((f) => f.id === 'PM-LIVE-LINTER'));

  const staged = evaluateLivePolyLogTriggers({
    cwd: REPO_ROOT,
    postmortem,
    nowMs: now,
    stageOnly: true,
    recentStagedMissionIds: new Set(['PM-LIVE-LINTER']),
  });
  assert.ok(!staged.some((f) => f.id === 'PM-LIVE-LINTER'));

  const held = evaluateLivePolyLogTriggers({
    cwd: REPO_ROOT,
    postmortem,
    nowMs: now,
    stageOnly: true,
    lastHandoff: { kept: false, nextTier: 'IDLE_SLEEP (0 active missions)', updatedAtMs: now - 5 * 60 * 1000 },
  });
  assert.ok(!held.some((f) => f.id === 'PM-LIVE-LINTER'));

  // Real core-next-input.json schema uses completedSummary + updatedAt
  const heldRealSchema = evaluateLivePolyLogTriggers({
    cwd: REPO_ROOT,
    postmortem,
    nowMs: now,
    stageOnly: true,
    lastHandoff: {
      kept: false,
      completedSummary: 'HOLD no-code: PM-LIVE-LINTER already staged',
      updatedAt: new Date(now - 30 * 60 * 1000).toISOString(),
    },
  });
  assert.ok(!heldRealSchema.some((f) => f.id === 'PM-LIVE-LINTER'));

  // Snooze expires after 6h window
  const expired = evaluateLivePolyLogTriggers({
    cwd: REPO_ROOT,
    postmortem,
    nowMs: now,
    stageOnly: true,
    lastHandoff: {
      kept: false,
      completedSummary: 'HOLD no-code: PM-LIVE-LINTER already staged',
      updatedAt: new Date(now - 7 * 3600 * 1000).toISOString(),
    },
  });
  assert.ok(expired.some((f) => f.id === 'PM-LIVE-LINTER'));
});

test('qwen-code curated weapons include 5 Quant Agents + 4 R&D Skills and exclude ship/deploy', () => {
  for (const agent of [
    'quant-engineer.md',
    'quant-researcher.md',
    'risk-officer.md',
    'backtesting-engineer.md',
    'market-data-specialist.md',
  ]) {
    assert.ok(CURATED_AK_AGENTS.includes(agent), `missing agent ${agent}`);
  }
  for (const skill of ['ak-autoresearch', 'ak-deep-swe', 'ak-handoff', 'ak-sequential-thinking']) {
    assert.ok(CURATED_AK_SKILLS.includes(skill), `missing skill ${skill}`);
  }
  assert.ok(!CURATED_AK_SKILLS.includes('ak-ship'));
  assert.ok(!CURATED_AK_SKILLS.includes('ak-deploy'));
  assert.ok(!CURATED_AK_AGENTS.includes('trading-executor.md'));
});

test('core-safety-guard blocks writes/mutations to trade-bot and multi-asset-oos-benchmark.mjs while allowing read-only', () => {
  assert.equal(runGuard({ tool_name: 'Edit', tool_input: { file_path: '/Users/macbook/trade-bot/src/index.ts' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Write', tool_input: { file_path: 'scripts/multi-asset-oos-benchmark.mjs' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Bash', tool_input: { command: 'rm -f /Users/macbook/trade-bot/README.md' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Bash', tool_input: { command: 'git -C /Users/macbook/trade-bot reset --hard' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Bash', tool_input: { command: 'cd /Users/macbook && git -C trade-bot restore .' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Bash', tool_input: { command: 'DIR=~/trade-bot;rm -rf "$DIR/tmp"' } }).status, 2);
  // Read-only inspection of trade-bot via Bash MUST remain allowed
  assert.equal(runGuard({ tool_name: 'Bash', tool_input: { command: 'cat /Users/macbook/trade-bot/README.md' } }).status, 0);
  assert.equal(runGuard({ tool_name: 'Bash', tool_input: { command: 'git -C /Users/macbook/trade-bot status --short' } }).status, 0);
  // Forbidden project agents blocked; quant agents allowed; PreToolUse matcher covers Agent|Task
  const qwenCodeSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/core-auto/qwen-code.mjs'), 'utf8');
  assert.match(qwenCodeSrc, /PreToolUse:\s*\[\s*\{\s*matcher:\s*'[^']*\bAgent\b[^']*\bTask\b'/);
  assert.equal(runGuard({ tool_name: 'Agent', tool_input: { subagent_type: 'trading-executor' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Task', tool_input: { subagent_type: 'git-manager' } }).status, 2);
  assert.equal(runGuard({ tool_name: 'Agent', tool_input: { subagent_type: 'quant-engineer' } }).status, 0);
});

test('Frozen H3_MAKER OOS Benchmark #2 passes baseline G5/G6 gates, fails closed on broken candidate, and Track B emits H3-MAKER-SHADOW-01', async () => {
  const report = await runH3MakerOosBenchmark({ repoRoot: REPO_ROOT });
  assert.equal(report.ok, true);
  assert.equal(report.benchmark, 'h3-maker-oos-v1');
  const expectedSource = fs.existsSync(path.join(REPO_ROOT, 'src/desk/multi-asset/h3-maker-shadow-engine.ts'))
    ? 'candidate'
    : 'baseline';
  assert.equal(report.evaluatorSource, expectedSource);
  assert.ok(report.oosBreakevenMultiple >= 2.0, `expected >= 2.0, got ${report.oosBreakevenMultiple}`);
  assert.ok(report.costShock2xNetBps > 0);
  assert.equal(report.violations, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-trackb-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src/desk/multi-asset'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/desk/multi-asset/multi-asset-live-feed.ts'), 'export const ok = true;\n');
    const res = evaluateExtendedAlphaMissions(tmp);
    assert.ok(res.findings.some((f) => f.id === 'H3-MAKER-SHADOW-01'));

    // Broken candidate module must fail closed via both API and CLI --repo-root
    fs.writeFileSync(path.join(tmp, 'src/desk/multi-asset/h3-maker-shadow-engine.ts'), 'export const broken = 1;\n');
    const brokenReport = await runH3MakerOosBenchmark({ repoRoot: tmp });
    assert.equal(brokenReport.ok, false);
    assert.equal(brokenReport.evaluatorSource, 'candidate');
    assert.ok(brokenReport.violations >= 1);
    const cliRes = spawnSync(
      process.execPath,
      ['--import', 'tsx', path.join(REPO_ROOT, 'scripts/multi-asset-oos-benchmark.mjs'), '--repo-root', tmp],
      { encoding: 'utf8' },
    );
    assert.equal(cliRes.status, 2);

    // Singleton PID helper ignores missing/dead/self PIDs
    const pidFile = path.join(tmp, 'qwen-code-ui.pid');
    assert.equal(findRunningQwenCodeUiPid(pidFile), null);
    fs.writeFileSync(pidFile, `${process.pid}\n`);
    assert.equal(findRunningQwenCodeUiPid(pidFile, process.pid), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
