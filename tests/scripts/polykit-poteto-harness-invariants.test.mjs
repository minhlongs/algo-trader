import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { runSafeMainMerge } from '../../scripts/core-auto/safe-main-merge.mjs';
import { checkBlastRadiusGate, parseBoundedInt } from '../../scripts/core-auto/safe-main-merge-gates.mjs';
import { discoverEvergreenMissions } from '../../scripts/core-opt-evergreen-queue.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const RISK_GUARD_PATH = path.join(REPO_ROOT, 'scripts/polykit-metal/hooks/poly-risk-guard.cjs');
const SAFETY_GUARD_PATH = path.join(REPO_ROOT, 'scripts/core-auto/hooks/core-safety-guard.cjs');
const CHAIN_RECORDER_PATH = path.join(REPO_ROOT, 'scripts/core-auto/hooks/ak-step-chain-recorder.cjs');

const { evaluateToolCall } = require(RISK_GUARD_PATH);
const { recordChainEvent } = require(CHAIN_RECORDER_PATH);

test('P0 #1: poly-risk-guard blocks inline-arm KILL and enforces strict (market_id, side) isolation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-devil-inv-'));
  const dbPath = path.join(tmpDir, 'paper-trades.db');
  const nowMs = Date.now();
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE poly_devil_reviews (
        id TEXT PRIMARY KEY, market_id TEXT NOT NULL, question TEXT NOT NULL, side TEXT NOT NULL,
        arm TEXT NOT NULL, verdict TEXT NOT NULL, adj_p_yes REAL, reason TEXT NOT NULL,
        is_probe INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      INSERT INTO poly_devil_reviews VALUES
        ('r1', 'mkt-inline-kill', 'Q1', 'YES', 'inline', 'KILL', 0.14, 'deterministic-veto: BLOCK_TAKER_LONGSHOT', 0, 0, ${nowMs}),
        ('r2', 'mkt-side-iso', 'Q2', 'NO', 'subagent', 'PASS', 0.30, 'clean no thesis', 0, 120, ${nowMs});
    `);
    db.close();

    const evalCmd = (cmd) =>
      evaluateToolCall({ tool_name: 'Bash', tool_input: { command: cmd } }, { dbPath, now: nowMs, requireDevilReview: true });

    // 1. Inline-arm deterministic KILL MUST be blocked (no 50% bypass)
    const rKill = evalCmd(
      'poly-ledger add --market mkt-inline-kill --side YES --size 15 --price 0.45 --prob 0.60 --confidence 0.80 --theme btc --thesis "strong catalyst with clear counter risk"',
    );
    assert.equal(rKill.blocked, true);
    assert.equal(rKill.code, 'P3_DEVIL_KILL');

    // 2. PASS on NO MUST NOT unlock YES on the same market
    const rCross = evalCmd(
      'poly-ledger add --market mkt-side-iso --side YES --size 20 --price 0.45 --prob 0.60 --confidence 0.80 --theme btc --thesis "strong catalyst with clear counter risk"',
    );
    assert.equal(rCross.blocked, true);
    assert.equal(rCross.code, 'P3_DEVIL_REVIEW_REQUIRED');

    // 3. Matching (market_id, NO) PASS is allowed
    const rPass = evalCmd(
      'poly-ledger add --market mkt-side-iso --side NO --size 20 --price 0.45 --prob 0.35 --confidence 0.80 --theme btc --thesis "strong catalyst with clear counter risk"',
    );
    assert.equal(rPass.blocked, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0 #2 + P1 #4 + P2 #6: safe-main-merge enforces SHA-bound review, blast-radius cap, atomic rollback, and JSONL audit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-merge-inv-'));
  const leaseRootDir = path.join(root, 'leases');
  const mainRepo = path.join(root, 'main');
  const wt = path.join(root, 'wt1');
  try {
    fs.mkdirSync(path.join(mainRepo, 'src/desk/paper-recorder'), { recursive: true });
    const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git(mainRepo, ['init', '-b', 'main']);
    git(mainRepo, ['config', 'user.email', 'test@local']);
    git(mainRepo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(mainRepo, 'src/desk/paper-recorder/base.ts'), 'export const v = 1;\n');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'init']);
    const initialMainSha = git(mainRepo, ['rev-parse', 'HEAD']).trim();
    git(mainRepo, ['worktree', 'add', '-b', 'slot-1', wt, 'main']);

    // Commit an allowed file edit
    fs.writeFileSync(path.join(wt, 'src/desk/paper-recorder/base.ts'), 'export const v = 2;\n');
    git(wt, ['add', '.']);
    git(wt, ['commit', '-m', 'feat: update base']);
    const wtHead = git(wt, ['rev-parse', 'HEAD']).trim();

    // 1. Missing OR stale reviewedHeadSha MUST fail closed with REVIEW_SHA_MISMATCH
    fs.mkdirSync(leaseRootDir, { recursive: true });
    const chainPath = path.join(leaseRootDir, 'chain-core.json');
    fs.writeFileSync(chainPath, JSON.stringify({ completedAgents: ['code-reviewer'] }));
    const missingShaRes = runSafeMainMerge({
      mainRoot: mainRepo,
      worktreePath: wt,
      branch: 'slot-1',
      slot: 1,
      leaseRootDir,
      skipBuild: true,
      skipOos: true,
      skipTypeAndTest: true,
    });
    assert.equal(missingShaRes.ok, false);
    assert.equal(missingShaRes.code, 'REVIEW_SHA_MISMATCH');

    fs.writeFileSync(chainPath, JSON.stringify({ completedAgents: ['code-reviewer'], reviewedHeadSha: 'deadbeef0000' }));
    const staleRes = runSafeMainMerge({
      mainRoot: mainRepo,
      worktreePath: wt,
      branch: 'slot-1',
      slot: 1,
      leaseRootDir,
      skipBuild: true,
      skipOos: true,
      skipTypeAndTest: true,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.code, 'REVIEW_SHA_MISMATCH');

    // 2. Matching reviewedHeadSha + failing buildCommand MUST atomically rollback main to initialMainSha
    fs.writeFileSync(chainPath, JSON.stringify({ completedAgents: ['code-reviewer'], reviewedHeadSha: wtHead }));
    const failBuild = runSafeMainMerge({
      mainRoot: mainRepo,
      worktreePath: wt,
      branch: 'slot-1',
      slot: 1,
      leaseRootDir,
      skipBuild: false,
      buildCommand: [process.execPath, '-e', 'process.exit(1)'],
      skipOos: true,
      skipTypeAndTest: true,
    });
    assert.equal(failBuild.ok, false);
    assert.equal(failBuild.code, 'BUILD_FAILED_ROLLED_BACK');
    assert.equal(git(mainRepo, ['rev-parse', 'HEAD']).trim(), initialMainSha);

    // 3. Passing build MUST merge and append data/overnight-merge-audit.jsonl
    const okMerge = runSafeMainMerge({
      mainRoot: mainRepo,
      worktreePath: wt,
      branch: 'slot-1',
      slot: 1,
      leaseRootDir,
      skipBuild: false,
      buildCommand: [process.execPath, '-e', 'process.exit(0)'],
      skipOos: true,
      skipTypeAndTest: true,
    });
    assert.equal(okMerge.ok, true);
    const auditFile = path.join(mainRepo, 'data/overnight-merge-audit.jsonl');
    assert.equal(fs.existsSync(auditFile), true);
    const entry = JSON.parse(fs.readFileSync(auditFile, 'utf8').trim());
    assert.equal(entry.headSha, okMerge.headSha);
    assert.match(entry.revertCmd, /git revert --no-edit/);

    // 4. Blast-radius allowlist blocks rename-prefix bypass (`git mv` allowed -> disallowed path)
    git(wt, ['mv', 'src/desk/paper-recorder/base.ts', 'evil-root.ts']);
    git(wt, ['commit', '-m', 'bad: rename allowed file outside allowlist']);
    const blast = checkBlastRadiusGate(wt);
    assert.equal(blast.ok, false);
    assert.equal(blast.code, 'BLAST_RADIUS_PATH_DENIED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1 #3 + P1 #4: core-safety-guard fails closed on malformed JSON and chain-recorder invalidates SHA on git commit', () => {
  const bad = spawnSync(process.execPath, [SAFETY_GUARD_PATH], { input: '{broken-json', encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /FAIL-CLOSED/);

  const prot = spawnSync(process.execPath, [SAFETY_GUARD_PATH], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'scripts/core-auto/safe-main-merge-gates.mjs' } }),
    encoding: 'utf8',
  });
  assert.equal(prot.status, 2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-sha-'));
  const chainPath = path.join(tmp, 'chain-core.json');
  try {
    const c1 = recordChainEvent(
      { hook_event_name: 'SubagentStop', session_id: 's1', agent_type: 'code-reviewer' },
      { chainPath, headSha: 'abc12345' },
    );
    assert.equal(c1.reviewedHeadSha, 'abc12345');

    const c2 = recordChainEvent(
      { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'git commit --amend --no-edit' } },
      { chainPath },
    );
    assert.equal(c2.completedAgents.includes('code-reviewer'), false);
    assert.equal(c2.reviewedHeadSha, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1 #5: discoverEvergreenMissions emits EVERGREEN-INVARIANT for tested modules lacking invariant tests', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-inv-'));
  try {
    const prDir = path.join(dir, 'src/desk/paper-recorder');
    fs.mkdirSync(path.join(prDir, '__tests__'), { recursive: true });
    fs.writeFileSync(path.join(prDir, 'kelly-math.ts'), 'export function calcKelly(p: number) { return p; }\n');
    fs.writeFileSync(path.join(prDir, '__tests__/kelly-math.test.ts'), "import { calcKelly } from '../kelly-math';\n");

    const found = discoverEvergreenMissions(dir, { maxFindings: 6 });
    assert.equal(found.length, 1);
    assert.equal(found[0].id, 'EVERGREEN-INVARIANT-KELLY-MATH');

    fs.writeFileSync(path.join(prDir, '__tests__/kelly-math.invariant.test.ts'), '// invariant covered\n');
    assert.equal(discoverEvergreenMissions(dir, { maxFindings: 6 }).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkBlastRadiusGate separates test-file line budget (1500) from strict production cap (600)', () => {
  // M2: direct parseBoundedInt fail-closed checks + env isolation
  assert.equal(parseBoundedInt(undefined, 600, 10), 600);
  assert.equal(parseBoundedInt('', 600, 10), 600);
  assert.equal(parseBoundedInt('NaN', 600, 10), 600);
  assert.equal(parseBoundedInt('Infinity', 600, 10), 600);
  assert.equal(parseBoundedInt(-5, 600, 10), 10);
  assert.equal(parseBoundedInt(1500.9, 600, 10), 1500);

  const savedEnv = {
    files: process.env.QWEN_CODE_MAX_DIFF_FILES,
    lines: process.env.QWEN_CODE_MAX_DIFF_LINES,
    testLines: process.env.QWEN_CODE_MAX_TEST_DIFF_LINES,
  };
  delete process.env.QWEN_CODE_MAX_DIFF_FILES;
  delete process.env.QWEN_CODE_MAX_DIFF_LINES;
  delete process.env.QWEN_CODE_MAX_TEST_DIFF_LINES;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-radius-split-'));
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  try {
    git(root, ['init', '-b', 'main']);
    git(root, ['config', 'user.email', 'test@local']);
    git(root, ['config', 'user.name', 'Test']);
    fs.mkdirSync(path.join(root, 'src/desk/paper-recorder/__tests__'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/mod.ts'), 'export const x = 1;\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'init']);

    git(root, ['checkout', '-b', 'wave-test']);
    const prodLines = Array.from({ length: 35 }, (_, i) => `export const p${i} = ${i};`).join('\n') + '\n';
    const invTestLines = Array.from({ length: 740 }, (_, i) => `// invariant test line ${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/mod.ts'), prodLines);
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/__tests__/mod.invariant.test.ts'), invTestLines);
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'wave: small prod fix + large invariant suite']);

    const okRes = checkBlastRadiusGate(root);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.prodLinesChanged <= 600, true);
    assert.equal(okRes.testLinesChanged, 740);

    // Production diff > 600 lines MUST still fail
    const bigProd = Array.from({ length: 620 }, (_, i) => `export const q${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/mod.ts'), bigProd);
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'oversized prod']);
    const prodFail = checkBlastRadiusGate(root);
    assert.equal(prodFail.ok, false);
    assert.equal(prodFail.code, 'BLAST_RADIUS_TOO_MANY_LINES');
    assert.match(prodFail.message, /Production diff/);

    // Non-__tests__ file named *.test.ts counts as production (cannot evade prod cap)
    git(root, ['reset', '--hard', 'HEAD~1']);
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/disguised.test.ts'), bigProd);
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'disguised prod file']);
    const disguisedFail = checkBlastRadiusGate(root);
    assert.equal(disguisedFail.ok, false);
    assert.equal(disguisedFail.code, 'BLAST_RADIUS_TOO_MANY_LINES');
    assert.match(disguisedFail.message, /Production diff/);

    // Oversized test suite > 1500 lines MUST still fail bounded test cap
    git(root, ['reset', '--hard', 'HEAD~1']);
    const hugeTest = Array.from({ length: 1600 }, (_, i) => `// huge test line ${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/__tests__/mod.invariant.test.ts'), hugeTest);
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'oversized test']);
    const testFail = checkBlastRadiusGate(root);
    assert.equal(testFail.ok, false);
    assert.equal(testFail.code, 'BLAST_RADIUS_TOO_MANY_LINES');
    assert.match(testFail.message, /Test diff/);

    // M1: binary file diff (-\t-) fails closed instead of counting as 0 lines
    git(root, ['reset', '--hard', 'HEAD~1']);
    fs.writeFileSync(path.join(root, 'src/desk/paper-recorder/payload.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'binary payload']);
    const binFail = checkBlastRadiusGate(root);
    assert.equal(binFail.ok, false);
    assert.equal(binFail.code, 'BLAST_RADIUS_BINARY_DENIED');

    // M1: leading-space path cannot evade allowlist via trim()
    git(root, ['reset', '--hard', 'HEAD~1']);
    fs.mkdirSync(path.join(root, ' src/desk/paper-recorder'), { recursive: true });
    fs.writeFileSync(path.join(root, ' src/desk/paper-recorder/spoof.ts'), 'export const s = 1;\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'leading-space path spoof']);
    const spaceFail = checkBlastRadiusGate(root);
    assert.equal(spaceFail.ok, false);
    assert.equal(spaceFail.code, 'BLAST_RADIUS_PATH_DENIED');
  } finally {
    if (savedEnv.files === undefined) delete process.env.QWEN_CODE_MAX_DIFF_FILES;
    else process.env.QWEN_CODE_MAX_DIFF_FILES = savedEnv.files;
    if (savedEnv.lines === undefined) delete process.env.QWEN_CODE_MAX_DIFF_LINES;
    else process.env.QWEN_CODE_MAX_DIFF_LINES = savedEnv.lines;
    if (savedEnv.testLines === undefined) delete process.env.QWEN_CODE_MAX_TEST_DIFF_LINES;
    else process.env.QWEN_CODE_MAX_TEST_DIFF_LINES = savedEnv.testLines;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
