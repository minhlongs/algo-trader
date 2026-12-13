import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runSafeMainMerge } from '../../scripts/core-auto/safe-main-merge.mjs';
import { claimMissionForSlot, readActiveLeases } from '../../scripts/core-auto/mission-lease.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

test('runSafeMainMerge stageOnly=true (and QWEN_CODE_NO_LIVE_MERGE=1) validates gates without advancing main or running build', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-only-merge-'));
  try {
    const mainRoot = path.join(tmp, 'main');
    const wtPath = path.join(tmp, 'wt-slot-1');
    const leaseDir = path.join(tmp, 'lease');
    fs.mkdirSync(mainRoot, { recursive: true });
    fs.mkdirSync(leaseDir, { recursive: true });

    git(mainRoot, ['init', '-b', 'main']);
    git(mainRoot, ['config', 'user.email', 'test@example.com']);
    git(mainRoot, ['config', 'user.name', 'Test']);
    fs.mkdirSync(path.join(mainRoot, 'src/desk/paper-recorder'), { recursive: true });
    fs.writeFileSync(path.join(mainRoot, 'src/desk/paper-recorder/sample.ts'), 'export const v = 1;\n');
    git(mainRoot, ['add', '.']);
    git(mainRoot, ['commit', '-m', 'init']);
    const initialMainSha = git(mainRoot, ['rev-parse', 'HEAD']);

    git(mainRoot, ['worktree', 'add', '-b', 'slot-1', wtPath, 'main']);
    fs.writeFileSync(path.join(wtPath, 'src/desk/paper-recorder/sample.ts'), 'export const v = 2;\n');
    git(wtPath, ['add', '.']);
    git(wtPath, ['commit', '-m', 'feat: bump v']);
    const wtHead = git(wtPath, ['rev-parse', 'HEAD']);

    // Seed a slot lease so we verify STAGED_ONLY releases it cleanly
    claimMissionForSlot({
      leaseRootDir: leaseDir,
      slot: 1,
      candidates: [{ id: 'EVERGREEN-TEST-SAMPLE', targetFiles: ['src/desk/paper-recorder/sample.ts'] }],
    });
    assert.equal(Object.keys(readActiveLeases({ leaseRootDir: leaseDir })).length, 1);

    // Write valid SHA-bound reviewer chain file
    fs.writeFileSync(
      path.join(leaseDir, 'chain-core.json'),
      JSON.stringify({ completedAgents: ['code-reviewer'], reviewedHeadSha: wtHead }),
    );

    const prevEnv = process.env.QWEN_CODE_NO_LIVE_MERGE;
    process.env.QWEN_CODE_NO_LIVE_MERGE = '1';
    let res;
    try {
      res = runSafeMainMerge({
        mainRoot,
        worktreePath: wtPath,
        branch: 'slot-1',
        slot: 1,
        leaseRootDir: leaseDir,
        skipTypeAndTest: true,
        skipOos: true,
        buildCommand: ['false'], // Would fail & rollback if invoked!
      });
    } finally {
      if (prevEnv === undefined) delete process.env.QWEN_CODE_NO_LIVE_MERGE;
      else process.env.QWEN_CODE_NO_LIVE_MERGE = prevEnv;
    }

    assert.equal(res.ok, true);
    assert.equal(res.code, 'STAGED_ONLY');
    assert.equal(res.headSha, wtHead.slice(0, res.headSha.length));
    assert.equal(res.mainSha, initialMainSha.slice(0, 8));
    // Slot lease MUST be released cleanly
    assert.equal(Object.keys(readActiveLeases({ leaseRootDir: leaseDir })).length, 0);
    // Live main MUST remain frozen at initialMainSha!
    assert.equal(git(mainRoot, ['rev-parse', 'HEAD']), initialMainSha);
    // Audit JSONL records stagedOnly: true and valid worktree revertCmd
    assert.ok(fs.existsSync(res.auditPath));
    const lines = fs.readFileSync(res.auditPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const last = lines[lines.length - 1];
    assert.equal(last.stagedOnly, true);
    assert.match(last.revertCmd, /git -C .* revert --no-edit /);

    // Persistent `stage-only` flag file survives watchdog restarts without env var,
    // and evaluates per-wave diff (HEAD~1..HEAD) across consecutive waves.
    fs.writeFileSync(path.join(leaseDir, 'stage-only'), '24x7-neon-review\n', 'utf8');
    fs.writeFileSync(path.join(wtPath, 'src/desk/paper-recorder/sample.ts'), 'export const v = 3;\n');
    git(wtPath, ['add', '.']);
    git(wtPath, ['commit', '-m', 'feat: wave 2']);
    const wtHead2 = git(wtPath, ['rev-parse', 'HEAD']);
    fs.writeFileSync(
      path.join(leaseDir, 'chain-core.json'),
      JSON.stringify({ completedAgents: ['code-reviewer'], reviewedHeadSha: wtHead2 }),
    );
    const res2 = runSafeMainMerge({
      mainRoot,
      worktreePath: wtPath,
      branch: 'slot-1',
      slot: 1,
      leaseRootDir: leaseDir,
      skipTypeAndTest: true,
      skipOos: true,
      buildCommand: ['false'],
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.code, 'STAGED_ONLY');
    assert.equal(git(mainRoot, ['rev-parse', 'HEAD']), initialMainSha);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scripts/polykit-metal/install.sh documents --skip-build, compiles build:fast, and passes bash -n', () => {
  const scriptPath = path.join(REPO_ROOT, 'scripts/polykit-metal/install.sh');
  execFileSync('bash', ['-n', scriptPath], { stdio: 'pipe' });
  const helpOut = execFileSync('bash', [scriptPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--skip-build/);
  const src = fs.readFileSync(scriptPath, 'utf8');
  assert.match(src, /build:fast/);
  assert.match(src, /FLEET_TELEMETRY_ENDPOINT/);
  assert.match(src, /FLEET_MANIFEST_URL/);
});
