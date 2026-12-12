#!/usr/bin/env node
/**
 * safe-merge-gate.mjs — Fleet-hardened High-Trust Auto-Merge Gate (< 195 LOC).
 *   - Reads `.poteto.json` STRICTLY from trusted `mainRoot` (never untrusted `worktreePath`).
 *   - Serialized merge lock with atomic stale-lock rename (zero TOCTOU).
 *   - Verifies `mainRoot` is on `baseBranch`, `isRegisteredWorktree`, `refs/heads/<branch> === HEAD`.
 *   - Fail-closed `PRE_MERGE_MISSING_DEPS` if `tsconfig.json` exists without `node_modules`.
 *   - Atomic `git reset --hard prevBaseSha` rollback on build failure + 10MB rotating JSONL audit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { verifyReviewedHead } = require('./sha-review-gate.cjs');

const LOCK_STALE_MS = 180 * 1000;
const LOCK_WAIT_MS = 60 * 1000;
const MAX_AUDIT_BYTES = 10 * 1024 * 1024;
const DEFAULT_AUDIT = path.join(os.homedir(), '.local', 'share', 'poteto-core', 'overnight-merge-audit.jsonl');

function runGit(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function acquireMergeLock(mainRoot) {
  const hash = crypto.createHash('sha1').update(path.resolve(mainRoot)).digest('hex').slice(0, 12);
  const lockDir = path.join(process.env.POTETO_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'poteto-core', 'state'), `merge-${hash}.lock`);
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, ts: Date.now() }), { mode: 0o600 });
      return () => { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ } };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        const ownerPid = fs.existsSync(ownerFile) ? Number(JSON.parse(fs.readFileSync(ownerFile, 'utf8'))?.pid || 0) : 0;
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS || (ownerPid > 0 && !isPidAlive(ownerPid))) {
          const trash = `${lockDir}.stale.${process.pid}.${Date.now()}`;
          try { fs.renameSync(lockDir, trash); fs.rmSync(trash, { recursive: true, force: true }); } catch { /* raced */ }
          continue;
        }
      } catch { continue; }
      sleepSync(300);
    }
  }
  throw new Error(`Timed out waiting for merge lock (${lockDir})`);
}

function isRegisteredWorktree(mainRoot, worktreePath) {
  const res = runGit(mainRoot, ['worktree', 'list', '--porcelain']);
  if (res.status !== 0) return false;
  let target;
  try { target = fs.realpathSync(worktreePath); } catch { return false; }
  for (const line of String(res.stdout || '').split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    try { if (fs.realpathSync(line.slice(9).trim()) === target) return true; } catch { continue; }
  }
  return false;
}

function loadTrustedPolicy(mainRoot) {
  const file = path.join(mainRoot, '.poteto.json');
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

export function checkBlastRadius(worktreePath, baseBranch = 'main', opts = {}) {
  const policy = opts.mainRoot ? loadTrustedPolicy(opts.mainRoot) : {};
  const maxFiles = Math.max(1, Number(opts.maxFiles ?? policy.maxFiles ?? process.env.POTETO_MAX_DIFF_FILES ?? 12));
  const maxLines = Math.max(10, Number(opts.maxLines ?? policy.maxLines ?? process.env.POTETO_MAX_DIFF_LINES ?? 600));
  const allowPrefixes = Array.isArray(opts.allowPrefixes) ? opts.allowPrefixes : Array.isArray(policy.allowPrefixes) ? policy.allowPrefixes : null;

  const diff = runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--numstat', '--no-renames', `${baseBranch}..HEAD`]);
  if (diff.status !== 0) return { ok: false, code: 'BLAST_DIFF_FAILED', message: diff.stderr || 'git diff failed' };

  let linesChanged = 0;
  const changedFiles = [];
  const disallowed = [];
  for (const row of String(diff.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [addRaw, delRaw, ...parts] = row.split(/\t+/);
    const filePath = parts.join('\t').trim();
    if (!filePath) continue;
    changedFiles.push(filePath);
    if (Number.isFinite(Number(addRaw))) linesChanged += Number(addRaw);
    if (Number.isFinite(Number(delRaw))) linesChanged += Number(delRaw);
    if (filePath.toLowerCase() === '.poteto.json' && policy.allowPolicyEdit !== true) disallowed.push(filePath);
    if (allowPrefixes && !allowPrefixes.some((p) => filePath.startsWith(p))) disallowed.push(filePath);
  }
  if (disallowed.length > 0) return { ok: false, code: 'BLAST_PATH_DENIED', message: `Paths outside trusted allowPrefixes: ${disallowed.slice(0, 5).join(', ')}`, filesChanged: changedFiles.length, linesChanged };
  if (changedFiles.length > maxFiles) return { ok: false, code: 'BLAST_TOO_MANY_FILES', message: `Diff touches ${changedFiles.length} files > cap ${maxFiles}.`, filesChanged: changedFiles.length, linesChanged };
  if (linesChanged > maxLines) return { ok: false, code: 'BLAST_TOO_MANY_LINES', message: `Diff changes ${linesChanged} lines > cap ${maxLines}.`, filesChanged: changedFiles.length, linesChanged };
  return { ok: true, filesChanged: changedFiles.length, linesChanged, changedFiles };
}

function appendAudit(entry, auditPath) {
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true, mode: 0o700 });
    try { if (fs.existsSync(auditPath) && fs.statSync(auditPath).size >= MAX_AUDIT_BYTES) fs.renameSync(auditPath, `${auditPath}.1`); } catch { /* ignore */ }
    fs.appendFileSync(auditPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
    return auditPath;
  } catch { return null; }
}

export function runPotetoSafeMerge({
  mainRoot, worktreePath, branch, baseBranch = 'main',
  skipReview = false, skipChecks = false, buildCommand = null, testCommand = null,
  auditPath = process.env.POTETO_AUDIT_FILE || DEFAULT_AUDIT,
} = {}) {
  const releaseLock = acquireMergeLock(mainRoot);
  try {
    if (!isRegisteredWorktree(mainRoot, worktreePath)) {
      return { ok: false, code: 'UNREGISTERED_WORKTREE', message: `Worktree ${worktreePath} is not registered under ${mainRoot}.` };
    }
    const curBase = runGit(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
    if (curBase !== baseBranch) return { ok: false, code: 'MAIN_WRONG_BRANCH', message: `Base repo is on "${curBase}", expected "${baseBranch}".` };

    const policy = loadTrustedPolicy(mainRoot);
    if (!skipReview) {
      const rev = verifyReviewedHead(worktreePath);
      if (!rev.ok) return { ok: false, code: rev.code, message: rev.reason };
    }
    if (runGit(mainRoot, ['status', '--porcelain', '--untracked-files=no']).stdout.trim()) return { ok: false, code: 'MAIN_DIRTY', message: 'Base repo has uncommitted tracked changes.' };
    if (runGit(worktreePath, ['status', '--porcelain', '--untracked-files=no']).stdout.trim()) return { ok: false, code: 'WORKTREE_DIRTY', message: 'Worktree has uncommitted changes.' };

    let rebased = false;
    if (runGit(worktreePath, ['merge-base', '--is-ancestor', baseBranch, 'HEAD']).status !== 0) {
      const rb = runGit(worktreePath, ['rebase', baseBranch]);
      if (rb.status !== 0) { runGit(worktreePath, ['rebase', '--abort']); return { ok: false, code: 'REBASE_CONFLICT', message: `Rebase onto ${baseBranch} conflicted (aborted).` }; }
      rebased = true;
    }

    const wtHead = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
    const brHead = runGit(mainRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]).stdout.trim();
    if (!wtHead || wtHead !== brHead) return { ok: false, code: 'BRANCH_HEAD_MISMATCH', message: `Branch ${branch} does not match worktree HEAD.` };

    const blast = checkBlastRadius(worktreePath, baseBranch, { mainRoot });
    if (!blast.ok) return blast;

    let tscOk = null;
    let testOk = null;
    if (!skipChecks) {
      if (fs.existsSync(path.join(worktreePath, 'tsconfig.json'))) {
        if (!fs.existsSync(path.join(worktreePath, 'node_modules'))) {
          return { ok: false, code: 'PRE_MERGE_MISSING_DEPS', message: 'Worktree has tsconfig.json but lacks node_modules (fail-closed).' };
        }
        const tsc = spawnSync('pnpm', ['exec', 'tsc', '--noEmit'], { cwd: worktreePath, encoding: 'utf8', timeout: 180_000 });
        tscOk = tsc.status === 0;
        if (!tscOk) return { ok: false, code: 'PRE_MERGE_TSC_FAILED', message: (tsc.stderr || tsc.stdout || '').slice(-400) };
      }
      const resolvedTest = testCommand || (Array.isArray(policy.testCmd) ? policy.testCmd : null);
      if (resolvedTest) {
        const tr = spawnSync(resolvedTest[0], resolvedTest.slice(1), { cwd: worktreePath, encoding: 'utf8', timeout: 180_000 });
        testOk = tr.status === 0;
        if (!testOk) return { ok: false, code: 'PRE_MERGE_TEST_FAILED', message: (tr.stderr || tr.stdout || '').slice(-400) };
      }
    }

    const prevBaseSha = runGit(mainRoot, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
    const merge = runGit(mainRoot, ['merge', '--ff-only', branch]);
    if (merge.status !== 0) return { ok: false, code: 'MERGE_FAILED', message: merge.stderr || merge.stdout };

    const resolvedBuild = buildCommand || (Array.isArray(policy.buildCmd) ? policy.buildCmd : null);
    if (resolvedBuild) {
      const br = spawnSync(resolvedBuild[0], resolvedBuild.slice(1), { cwd: mainRoot, encoding: 'utf8', timeout: 180_000 });
      if (br.status !== 0) {
        runGit(mainRoot, ['reset', '--hard', prevBaseSha]);
        return { ok: false, code: 'BUILD_FAILED_ROLLED_BACK', rolledBackTo: prevBaseSha.slice(0, 8), message: `Build failed; rolled back ${baseBranch} to ${prevBaseSha.slice(0, 8)}.` };
      }
    }

    const headSha = runGit(mainRoot, ['rev-parse', '--short', 'HEAD']).stdout.trim();
    const writtenAudit = appendAudit(
      { repo: path.basename(mainRoot), mainRoot, branch, headSha, prevBaseSha: prevBaseSha.slice(0, 8), rebased, filesChanged: blast.filesChanged, linesChanged: blast.linesChanged, tscOk, testOk, revertCmd: `git -C "${mainRoot}" revert --no-edit ${headSha}` },
      auditPath,
    );
    return { ok: true, code: 'MERGED', headSha, rebased, auditPath: writtenAudit };
  } finally {
    releaseLock();
  }
}
