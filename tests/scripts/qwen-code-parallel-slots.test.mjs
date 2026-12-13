import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolveBackendEndpoint, resolveQwenCodeConfig } from '../../scripts/core-auto/qwen-code.mjs';
import { claimMissionForSlot, readActiveLeases, releaseSlotLease } from '../../scripts/core-auto/mission-lease.mjs';
import { runSafeMainMerge } from '../../scripts/core-auto/safe-main-merge.mjs';
import { discoverEvergreenMissions } from '../../scripts/core-opt-evergreen-queue.mjs';
import { pickMissionForSlot } from '../../scripts/core-opt-metrics.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

test('resolveQwenCodeConfig isolates worktree, branch, stateDir, claudeHome, and handoff per slot while sharing leaseRootDir', () => {
  const s1 = resolveQwenCodeConfig({}, 1);
  const s2 = resolveQwenCodeConfig({}, 2);
  assert.equal(s1.slot, 1);
  assert.equal(s2.slot, 2);
  assert.notEqual(s1.worktreePath, s2.worktreePath);
  assert.notEqual(s1.worktreeBranch, s2.worktreeBranch);
  assert.notEqual(s1.stateDir, s2.stateDir);
  assert.notEqual(s1.claudeHome, s2.claudeHome);
  assert.notEqual(s1.claudeSettingsPath, s2.claudeSettingsPath);
  assert.notEqual(s1.coreHandoffPath, s2.coreHandoffPath);
  assert.equal(s1.leaseRootDir, s2.leaseRootDir);
  assert.match(s2.worktreePath, /qwen4-core-auto-2$/);
  assert.equal(s2.worktreeBranch, 'qwen4/core-auto-2');
});

test('mission-lease enforces disjoint mission IDs and targetFiles across Slot 1 and Slot 2', () => {
  const leaseRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-test-'));
  const nowMs = Date.now();
  try {
    const candidates = [
      { id: 'PM-LIVE-LINTER', weight: 25, targetFiles: ['src/a.ts', 'src/b.ts'], testFile: 'src/__tests__/a.test.ts' },
      { id: 'ALPHA-03', weight: 24, targetFiles: ['src/a.ts'], testFile: 'src/__tests__/a.test.ts' },
      { id: 'PM-LIVE-DEVIL-AB', weight: 22, targetFiles: ['src/devil.ts'], testFile: 'src/__tests__/devil.test.ts' },
    ];
    const r1 = claimMissionForSlot({ leaseRootDir, slot: 1, pid: process.pid, candidates, nowMs });
    assert.equal(r1.mission?.id, 'PM-LIVE-LINTER');

    // Slot 2 must skip ALPHA-03 (shares src/a.ts with Slot 1) and claim disjoint PM-LIVE-DEVIL-AB
    const r2 = claimMissionForSlot({ leaseRootDir, slot: 2, pid: process.pid, candidates, nowMs });
    assert.equal(r2.mission?.id, 'PM-LIVE-DEVIL-AB');
    assert.equal(r2.conflictWithPeer, false);
    assert.equal(readActiveLeases({ leaseRootDir, nowMs }).length, 2);

    // Slot 3 with no disjoint candidate left must report conflictWithPeer
    const r3 = claimMissionForSlot({ leaseRootDir, slot: 3, pid: process.pid, candidates, nowMs });
    assert.equal(r3.mission, null);
    assert.equal(r3.conflictWithPeer, true);

    // Releasing Slot 1 frees PM-LIVE-LINTER
    releaseSlotLease({ leaseRootDir, slot: 1, nowMs });
    assert.equal(readActiveLeases({ leaseRootDir, nowMs }).length, 1);
  } finally {
    fs.rmSync(leaseRootDir, { recursive: true, force: true });
  }
});

test('discoverEvergreenMissions returns multiple candidates for 2-tab parallelism', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-multi-'));
  try {
    const prDir = path.join(dir, 'src/desk/paper-recorder');
    fs.mkdirSync(path.join(prDir, '__tests__'), { recursive: true });
    fs.writeFileSync(path.join(prDir, 'mod-alpha.ts'), 'export function runAlpha() { return 1; }\n');
    fs.writeFileSync(path.join(prDir, 'mod-beta.ts'), 'export function runBeta() { return 2; }\n');
    const found = discoverEvergreenMissions(dir, { maxFindings: 6 });
    assert.equal(found.length, 2);
    assert.notEqual(found[0].id, found[1].id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runSafeMainMerge serializes 2 worktree slots with automatic rebase onto advanced main', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-merge-'));
  const leaseRootDir = path.join(root, 'leases');
  const mainRepo = path.join(root, 'main');
  const wt1 = path.join(root, 'wt1');
  const wt2 = path.join(root, 'wt2');
  try {
    fs.mkdirSync(mainRepo, { recursive: true });
    const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(mainRepo, ['init', '-b', 'main']);
    git(mainRepo, ['config', 'user.email', 'test@local']);
    git(mainRepo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'v0\n');
    git(mainRepo, ['add', 'base.txt']);
    git(mainRepo, ['commit', '-m', 'init']);
    git(mainRepo, ['worktree', 'add', '-b', 'slot-1', wt1, 'main']);
    git(mainRepo, ['worktree', 'add', '-b', 'slot-2', wt2, 'main']);

    fs.writeFileSync(path.join(wt1, 'a.txt'), 'from slot 1\n');
    git(wt1, ['add', 'a.txt']);
    git(wt1, ['commit', '-m', 'feat: slot 1']);

    fs.writeFileSync(path.join(wt2, 'b.txt'), 'from slot 2\n');
    git(wt2, ['add', 'b.txt']);
    git(wt2, ['commit', '-m', 'feat: slot 2']);

    // Fail-closed: missing chain-core.json must refuse merge with MISSING_REVIEWER
    const denied = runSafeMainMerge({ mainRoot: mainRepo, worktreePath: wt1, branch: 'slot-1', slot: 1, leaseRootDir, skipBuild: true, skipOos: true });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'MISSING_REVIEWER');

    const m1 = runSafeMainMerge({ mainRoot: mainRepo, worktreePath: wt1, branch: 'slot-1', slot: 1, leaseRootDir, skipBuild: true, skipOos: true, skipReviewerCheck: true });
    assert.equal(m1.ok, true);
    assert.equal(m1.rebased, false);

    // Slot 2 branched before Slot 1 merged -> must auto-rebase and merge cleanly
    const m2 = runSafeMainMerge({ mainRoot: mainRepo, worktreePath: wt2, branch: 'slot-2', slot: 2, leaseRootDir, skipBuild: true, skipOos: true, skipReviewerCheck: true });
    assert.equal(m2.ok, true);
    assert.equal(m2.rebased, true);
    assert.equal(fs.existsSync(path.join(mainRepo, 'a.txt')), true);
    assert.equal(fs.existsSync(path.join(mainRepo, 'b.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('colab-max-speed-server.sh emits tier-accurate flags for G4 96GB (8-slot VRAM-resident), H100 80GB (5-slot), and L4 24GB', () => {
  const shPath = path.join(REPO_ROOT, 'scripts/core-auto/colab-max-speed-server.sh');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-sh-test-'));
  try {
    const stubBin = path.join(tmpDir, 'llama-server');
    fs.writeFileSync(
      stubBin,
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "--help" ]]; then echo "--load-mode --lazy-mode --fit --kv-unified-per-slot --cache-ram --cache-idle-slots --no-cache-idle-slots --spec-type --cache-type-k-draft --cache-type-v-draft --reasoning-preserve --reasoning-budget --threads --threads-batch --poll --ctx-checkpoints --checkpoint-min-step"; exit 0; fi\nprintf "%s\n" "$*"\n',
      { mode: 0o755 },
    );
    const runTier = (vramMb) => {
      const r = spawnSync('bash', [shPath], {
        env: { ...process.env, LLAMA_BIN: stubBin, MODEL_PATH: '/tmp/fake.gguf', VRAM_MB: String(vramMb), ENABLE_TUNNEL: '0' },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, `tier VRAM_MB=${vramMb} failed: ${r.stderr}`);
      return r.stdout;
    };
    const g4 = runTier(97887);
    assert.match(g4, /--parallel 8/);
    assert.match(g4, /--ctx-size 1048576/);
    assert.match(g4, /--kv-unified-per-slot 393216/);
    assert.match(g4, /--batch-size 2048 --ubatch-size 512/);
    assert.match(g4, /--cache-type-k q8_0 --cache-type-v q8_0/);
    assert.match(g4, /--cache-ram 0/);
    assert.match(g4, /--no-cache-idle-slots/);
    assert.match(g4, /--slot-prompt-similarity 0\.5/);
    assert.match(g4, /--ctx-checkpoints 16 --checkpoint-min-step 4096/);
    assert.match(g4, /--reasoning-preserve/);
    assert.match(g4, /--poll 0/);
    assert.doesNotMatch(g4, /--cache-reuse/);

    const h100 = runTier(81559);
    assert.match(h100, /--parallel 5/);
    assert.match(h100, /--ctx-size 655360/);
    assert.match(h100, /--kv-unified-per-slot 262144/);
    assert.match(h100, /--batch-size 2048 --ubatch-size 512/);
    assert.match(h100, /--cache-ram 0/);
    assert.match(h100, /--no-cache-idle-slots/);
    assert.match(h100, /--ctx-checkpoints 16 --checkpoint-min-step 4096/);
    assert.match(h100, /--reasoning-preserve/);

    const a100 = runTier(40960);
    assert.match(a100, /--parallel 3/);
    assert.match(a100, /--ctx-size 262144/);
    assert.match(a100, /--kv-unified-per-slot 131072/);
    assert.match(a100, /--batch-size 2048 --ubatch-size 512/);
    assert.match(a100, /--ctx-checkpoints 12 --checkpoint-min-step 4096/);
    assert.match(a100, /--reasoning-preserve/);

    const l4 = runTier(23034);
    assert.match(l4, /--parallel 3/);
    assert.match(l4, /--ctx-size 131072/);
    assert.match(l4, /--kv-unified-per-slot 131072/);
    assert.match(l4, /--cache-type-k q4_0 --cache-type-v q4_0/);
    assert.match(l4, /--slot-prompt-similarity 0\.5/);
    assert.match(l4, /--ctx-checkpoints 12 --checkpoint-min-step 4096/);
    assert.match(l4, /--reasoning-preserve/);

    // Overriding CTX_SIZE below default PER_SLOT_CTX must clamp PER_SLOT_CTX <= CTX_SIZE
    const clamped = spawnSync('bash', [shPath], {
      env: { ...process.env, LLAMA_BIN: stubBin, MODEL_PATH: '/tmp/fake.gguf', VRAM_MB: '97887', CTX_SIZE: '262144', CTX_CHECKPOINTS: '08', ENABLE_TUNNEL: '0' },
      encoding: 'utf8',
    });
    assert.equal(clamped.status, 0, `clamped G4 run failed: ${clamped.stderr}`);
    assert.match(clamped.stdout, /--kv-unified-per-slot 262144/);
    assert.match(clamped.stdout, /--ctx-checkpoints 8/);

    const badCp = spawnSync('bash', [shPath], {
      env: { ...process.env, LLAMA_BIN: stubBin, MODEL_PATH: '/tmp/fake.gguf', VRAM_MB: '97887', CTX_CHECKPOINTS: '-1', ENABLE_TUNNEL: '0' },
      encoding: 'utf8',
    });
    assert.equal(badCp.status, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pickMissionForSlot honors claimed lease and gives Slot 2 a disjoint mission from Slot 1', () => {
  const leaseRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-slot-'));
  try {
    const report = {
      postmortem: {
        findings: [
          { id: 'PM-LIVE-LINTER', weight: 25, targetFiles: ['src/a.ts'], testFile: 'src/__tests__/a.test.ts' },
          { id: 'PM-LIVE-DEVIL-AB', weight: 22, targetFiles: ['src/b.ts'], testFile: 'src/__tests__/b.test.ts' },
        ],
      },
      alpha: { findings: [] },
    };
    // Slot 1 claims PM-LIVE-DEVIL-AB with a live owner PID (process.pid)
    claimMissionForSlot({
      leaseRootDir,
      slot: 1,
      pid: process.pid,
      candidates: [report.postmortem.findings[1]],
    });
    // Slot 1 must keep its claimed mission (not silently flip back to findings[0])
    const s1 = pickMissionForSlot(report, 1, { leaseRootDir });
    assert.equal(s1?.id, 'PM-LIVE-DEVIL-AB');
    // Slot 2 must pick disjoint PM-LIVE-LINTER
    const s2 = pickMissionForSlot(report, 2, { leaseRootDir });
    assert.equal(s2?.id, 'PM-LIVE-LINTER');
  } finally {
    fs.rmSync(leaseRootDir, { recursive: true, force: true });
  }
});

test('resolveBackendEndpoint locks ALL qwen-code slots to Colab :20129 and never falls back to Local Metal :8091', async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-colab-only-'));
  try {
    fs.mkdirSync(path.join(fakeHome, '.local', 'share', 'polykit-metal'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.local', 'share', 'polykit-metal', 'api-key.secret'), 'metal-secret-token\n');
    const alwaysUp = async () => true;

    // Without OmniRoute credentials, must fail closed and NEVER spill onto Local Metal :8091
    await assert.rejects(
      () => resolveBackendEndpoint({ home: fakeHome, slot: 2 }, {}, alwaysUp),
      /Colab OmniRoute/i,
    );

    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:20129/api', ANTHROPIC_AUTH_TOKEN: 'omni-token' } }),
    );
    const ep1 = await resolveBackendEndpoint({ home: fakeHome, slot: 1 }, {}, alwaysUp);
    const ep2 = await resolveBackendEndpoint({ home: fakeHome, slot: 2 }, {}, alwaysUp);

    assert.equal(ep1.mode, 'colab-omniroute-20129');
    assert.equal(ep1.model, 'qwen4-code');
    assert.equal(ep1.maxContextTokens, '131072');
    assert.equal(ep2.mode, 'colab-omniroute-20129');
    assert.equal(ep2.baseUrl, 'http://127.0.0.1:20129/api');
    assert.equal(ep2.model, 'qwen4-code');
    assert.equal(ep2.maxContextTokens, '65536');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('core-safety-guard breaks degenerate consecutive identical Bash loops on 3rd repeat (C6_REPEAT_TOOL_LOOP)', async () => {
  const { spawnSync } = await import('node:child_process');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-guard-'));
  const guardPath = path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-safety-guard.cjs');
  try {
    const runBash = (cmd) =>
      spawnSync(process.execPath, [guardPath], {
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
        env: { ...process.env, QWEN_CODE_STATE_DIR: stateDir },
        encoding: 'utf8',
      });
    assert.equal(runBash('git log --oneline -1').status, 0);
    assert.equal(runBash('git status --short').status, 0);
    assert.equal(runBash('git log --oneline -1').status, 0);
    assert.equal(runBash('git status --short').status, 0);
    const third = runBash('git log --oneline -1');
    assert.equal(third.status, 2);
    assert.match(third.stderr, /C6_REPEAT_TOOL_LOOP/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('qwen-code rotates cleanly after 1 wave (MAX_RELAYS_PER_SESSION=1) and uses 85% autocompact window on Slot 1', () => {
  const relaySrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-auto-relay.cjs'), 'utf8');
  assert.match(relaySrc, /MAX_RELAYS_PER_SESSION\s*=\s*Number\(process\.env\.QWEN_CODE_MAX_RELAYS\)\s*\|\|\s*1/);

  const qwenCodeSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/core-auto/qwen-code.mjs'), 'utf8');
  assert.match(qwenCodeSrc, /QWEN_CODE_AUTO_COMPACT_WINDOW\s*\|\|\s*\(Number\(cfg\.slot \|\| 1\) === 1 \? 112000 : 52000\)/);
});


