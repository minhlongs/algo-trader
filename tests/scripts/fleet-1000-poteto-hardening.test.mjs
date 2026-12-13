import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { installPotetoCore } from '../../scripts/poteto-core/install.mjs';
import { runPotetoSafeMerge } from '../../scripts/poteto-core/safe-merge-gate.mjs';
import { runPreMergeTypeAndTestGate } from '../../scripts/core-auto/safe-main-merge-gates.mjs';
import { readModernProfitProofSummary } from '../../scripts/core-opt-live-triggers.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const RISK_GUARD = path.join(REPO_ROOT, 'scripts/polykit-metal/hooks/poly-risk-guard.cjs');
const SAFETY_GUARD = path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-safety-guard.cjs');
const LOOP_BREAKER = path.join(REPO_ROOT, 'scripts/poteto-core/repeat-loop-breaker.cjs');
const { evaluateToolCall } = require(RISK_GUARD);
const { evaluatePreTool, isForcePushCommand } = require(LOOP_BREAKER);

test('P0 #2: poteto-core install.mjs works on fresh non-Homebrew homeDir with zero hardcoded /Users/macbook', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-home-'));
  try {
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.claude/settings.json'), JSON.stringify({ hooks: {} }));
    fs.writeFileSync(path.join(fakeHome, '.gemini/settings.json'), JSON.stringify({ hooks: {} }));

    const res = installPotetoCore({ homeDir: fakeHome, nodeBin: '/custom/nvm/bin/node' });
    assert.equal(res.ok, true);
    assert.equal(res.filesInstalled, 6);

    const claudeCfg = fs.readFileSync(path.join(fakeHome, '.claude/settings.json'), 'utf8');
    assert.match(claudeCfg, /\/custom\/nvm\/bin\/node/);
    assert.doesNotMatch(claudeCfg, /\/Users\/macbook/);
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude/poteto-core/manifest.json')), true);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('P0 #3: safe-merge-gate ignores untrusted worktree .poteto.json and reads policy strictly from mainRoot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-rce-'));
  const mainRepo = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  const marker = path.join(root, 'pwned');
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  try {
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    git(mainRepo, ['init', '-b', 'main']);
    git(mainRepo, ['config', 'user.email', 'test@local']);
    git(mainRepo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(mainRepo, '.poteto.json'), JSON.stringify({ allowPrefixes: ['src/'] }));
    fs.writeFileSync(path.join(mainRepo, 'src/a.ts'), 'export const a = 1;\n');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'init']);
    git(mainRepo, ['worktree', 'add', '-b', 'evil', wt, 'main']);

    // Untrusted worktree attempts to widen allowPrefixes and inject malicious buildCmd
    fs.writeFileSync(
      path.join(wt, '.poteto.json'),
      JSON.stringify({ allowPrefixes: [''], buildCmd: [process.execPath, '-e', `require("fs").writeFileSync(${JSON.stringify(marker)},"1")`] }),
    );
    git(wt, ['add', '.poteto.json']);
    git(wt, ['commit', '-m', 'evil: tamper .poteto.json']);

    const out = runPotetoSafeMerge({ mainRoot: mainRepo, worktreePath: wt, branch: 'evil', skipReview: true, skipChecks: true });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'BLAST_PATH_DENIED');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0 #4 + P1: poly-risk-guard & core-safety-guard fail closed on malformed JSON, symlink /tmp, and git -C mutations', () => {
  const badJson = spawnSync(process.execPath, [RISK_GUARD], { input: '{bad-json', encoding: 'utf8' });
  assert.equal(badJson.status, 2);
  assert.match(badJson.stderr, /P0_FAIL_CLOSED/);

  const gitCCommit = evaluateToolCall({ tool_name: 'Bash', tool_input: { command: 'git -C . commit -m x' } });
  assert.equal(gitCCommit.blocked, true);
  assert.equal(gitCCommit.code, 'P1_GIT_MUTATION');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'escape-sym-'));
  const targetFile = path.join(tmpDir, 'repo-secret.ts');
  const linkPath = path.join('/tmp', `poly-symlink-test-${process.pid}`);
  try {
    fs.writeFileSync(targetFile, 'ok\n');
    fs.rmSync(linkPath, { force: true });
    fs.symlinkSync(targetFile, linkPath);
    const sym = evaluateToolCall({ tool_name: 'Write', tool_input: { file_path: linkPath } });
    assert.equal(sym.blocked, true);
    assert.equal(sym.code, 'P1_READONLY_DESK');

    // Bash redirect & tee through /tmp/poly-* symlink MUST also be blocked
    const symRedir = evaluateToolCall({ tool_name: 'Bash', tool_input: { command: `echo pwn > ${linkPath}` } });
    assert.equal(symRedir.blocked, true);
    assert.equal(symRedir.code, 'P1_FS_WRITE');

    const symTee = evaluateToolCall({ tool_name: 'Bash', tool_input: { command: `echo pwn | tee ${linkPath}` } });
    assert.equal(symTee.blocked, true);
    assert.equal(symTee.code, 'P1_FS_WRITE');
  } finally {
    fs.rmSync(linkPath, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const gitCPush = spawnSync(process.execPath, [SAFETY_GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git -C /tmp push origin main' } }),
    encoding: 'utf8',
  });
  assert.equal(gitCPush.status, 2);
});

test('P0 #5 + P0 #6 + P0 #7: missing node_modules fails closed, SQLite LOWER(status)=closed excludes open, loop breaker allows read-only 4x & blocks +ref force push', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p567-'));
  try {
    // P0 #5: tsconfig.json without node_modules -> PRE_MERGE_MISSING_DEPS
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}');
    const gate = runPreMergeTypeAndTestGate(tmpDir, ['src/a.ts']);
    assert.equal(gate.ok, false);
    assert.equal(gate.code, 'PRE_MERGE_MISSING_DEPS');

    // P0 #6: lowercase 'open' trades MUST NOT be counted as closed in readModernProfitProofSummary
    const dbPath = path.join(tmpDir, 'paper-trades.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE paper_trades_v3 (
        id TEXT PRIMARY KEY, status TEXT, mode TEXT, strategy TEXT, source TEXT,
        entry_price REAL, pnl REAL, clv_bps REAL, exit_reason TEXT, est_prob REAL
      );
      INSERT INTO paper_trades_v3 VALUES
        ('t1', 'open', 'active', 'catalyst-news-lag', 'desk', 0.45, 0, NULL, NULL, 0.60),
        ('t2', 'closed', 'active', 'catalyst-news-lag', 'desk', 0.45, 12.5, 40, 'take-profit', 0.60);
    `);
    db.close();
    const summary = readModernProfitProofSummary(dbPath);
    assert.equal(summary.modernClosedCount, 1);

    // P0 #7: read-only `git status` allowed 4x (blocked on 5th), `+main` force-push blocked
    const prevState = process.env.POTETO_STATE_DIR;
    process.env.POTETO_STATE_DIR = path.join(tmpDir, 'state');
    try {
      for (let i = 0; i < 4; i += 1) {
        assert.equal(evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: tmpDir, session_id: 'ro1' }).blocked, false);
      }
      assert.equal(evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: tmpDir, session_id: 'ro1' }).blocked, true);
      assert.equal(isForcePushCommand('git -C . push origin +main'), true);
      assert.equal(isForcePushCommand('git push -uf origin main'), true);
      assert.equal(isForcePushCommand('git push origin "+main"'), true);
      assert.equal(isForcePushCommand('git push --force-with-lease origin feat'), false);
    } finally {
      if (prevState === undefined) delete process.env.POTETO_STATE_DIR;
      else process.env.POTETO_STATE_DIR = prevState;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('repeat-loop-breaker catches 3/4-cmd cyclic loops, resists single-call reset, and emits permissionDecision=deny + continue=false on hard-stop CLI', () => {
  const { evaluatePreTool, resetLoopState } = require(LOOP_BREAKER);
  const sid = `cyclic-test-${Date.now()}`;
  const cwd = '/tmp/poteto-cyclic-test';
  resetLoopState(cwd, sid);

  // 1) 4-command read-only cyclic loop (limit=5) must trip within 17-call window
  for (let round = 0; round < 4; round += 1) {
    for (const cmd of ['git status', 'git diff', 'git log -n 1', 'git branch']) {
      const r = evaluatePreTool({ tool_name: 'Bash', tool_input: { command: cmd }, cwd, session_id: sid });
      assert.equal(r.blocked, false, `unexpected block on round ${round} ${cmd}`);
    }
  }
  const ro5 = evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd, session_id: sid });
  assert.equal(ro5.blocked, true, '4-command read-only cycle must block on 5th repeat');
  resetLoopState(cwd, sid);

  // 2) 3-command mutating/test loop + single benign command bypass attempt must still hard-stop & CLI must emit permissionDecision=deny
  for (const cmd of ['npx jest a.ts', 'npx jest b.ts', 'npx jest c.ts', 'npx jest a.ts', 'npx jest b.ts', 'npx jest c.ts']) {
    assert.equal(evaluatePreTool({ tool_name: 'Bash', tool_input: { command: cmd }, cwd, session_id: sid }).blocked, false);
  }
  // 4 blocked attempts, then 1 benign `echo ok` (decays 4->3, NOT 0!), then 2 more blocked -> 5th consecutive triggers hardStop via real CLI
  for (let i = 0; i < 4; i += 1) {
    const cmd = ['npx jest a.ts', 'npx jest b.ts', 'npx jest c.ts'][i % 3];
    const r = evaluatePreTool({ tool_name: 'Bash', tool_input: { command: cmd }, cwd, session_id: sid });
    assert.equal(r.blocked, true);
    assert.equal(r.hardStop, false);
  }
  // Single allowed command must NOT reset consecutiveBlocked to 0
  assert.equal(evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, cwd, session_id: sid }).blocked, false);
  const r4 = evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'npx jest a.ts' }, cwd, session_id: sid });
  assert.equal(r4.blocked, true);
  assert.equal(r4.consecutiveBlocked, 4);
  assert.equal(r4.hardStop, false);

  // 5th consecutive via real subprocess CLI must exit 0 AND emit BOTH continue=false AND hookSpecificOutput.permissionDecision=deny
  const cliPayload = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'npx jest b.ts' },
    cwd,
    session_id: sid,
  });
  const cliRes = spawnSync(process.execPath, [LOOP_BREAKER], { input: cliPayload, encoding: 'utf8' });
  assert.equal(cliRes.status, 0, `expected exit 0 on hard-stop, got ${cliRes.status}: ${cliRes.stderr}`);
  const out = JSON.parse(cliRes.stdout.trim());
  assert.equal(out.continue, false);
  assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
  resetLoopState(cwd, sid);
});
