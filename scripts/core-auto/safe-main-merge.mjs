#!/usr/bin/env node
/**
 * safe-main-merge.mjs — Serialized Atomic Main Merge + Auto-Rebase + OOS Re-Verify + Build Lock (< 155 LOC).
 *
 * Guarantees zero `.git/index.lock` races, zero non-ff merge failures, and zero concurrent `dist/`
 * writes when 2+ `qwen-code` slots run in parallel.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseSlotLease, resolveLeaseRootDir } from './mission-lease.mjs';
import {
  appendOvernightAudit,
  checkBlastRadiusGate,
  runPreMergeTypeAndTestGate,
  verifyOosNonRegression,
} from './safe-main-merge-gates.mjs';
import { appendExperimentLedger } from './experiment-ledger.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCK_STALE_MS = 180 * 1000;
const LOCK_WAIT_MS = 90 * 1000;

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, Math.max(1, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireMainMergeLock(lockDir, slot, waitMs = LOCK_WAIT_MS) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  const ownerFile = path.join(lockDir, 'owner.json');
  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(ownerFile, JSON.stringify({ slot, pid: process.pid, ts: Date.now() }), { mode: 0o600 });
      return () => {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // Ignore
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        let ownerPid = 0;
        if (fs.existsSync(ownerFile)) {
          ownerPid = Number(JSON.parse(fs.readFileSync(ownerFile, 'utf8'))?.pid || 0);
        }
        const stale = Date.now() - st.mtimeMs > LOCK_STALE_MS || (ownerPid > 0 && !isPidAlive(ownerPid));
        if (stale) {
          const staleTrash = `${lockDir}.stale.${process.pid}.${Date.now()}`;
          try {
            fs.renameSync(lockDir, staleTrash);
            fs.rmSync(staleTrash, { recursive: true, force: true });
          } catch {
            // Another waiter already moved/reclaimed the stale lock
          }
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(500);
    }
  }
  throw new Error(`Timed out waiting for serialized main merge lock (${lockDir})`);
}

function runGit(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 });
}

function isRegisteredWorktree(mainRoot, worktreePath) {
  const res = runGit(mainRoot, ['worktree', 'list', '--porcelain']);
  if (res.status !== 0) return false;
  let realTarget;
  try {
    realTarget = fs.realpathSync(worktreePath);
  } catch {
    return false;
  }
  for (const line of String(res.stdout || '').split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    try {
      if (fs.realpathSync(line.slice('worktree '.length).trim()) === realTarget) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function runSafeMainMerge({
  mainRoot,
  worktreePath,
  branch,
  slot = 1,
  chainPath = '',
  leaseRootDir = resolveLeaseRootDir(),
  skipBuild = false,
  skipOos = false,
  skipReviewerCheck = false,
  skipBlastRadius = false,
  skipTypeAndTest = false,
  stageOnly = /^(1|true|yes)$/i.test(String(process.env.QWEN_CODE_NO_LIVE_MERGE || '').trim()),
  buildCommand = null,
} = {}) {
  const effectiveStageOnly = Boolean(stageOnly) || fs.existsSync(path.join(leaseRootDir, 'stage-only'));
  const lockDir = path.join(leaseRootDir, 'main-merge.lock');
  const releaseLock = acquireMainMergeLock(lockDir, slot);
  try {
    if (!isRegisteredWorktree(mainRoot, worktreePath)) {
      return { ok: false, code: 'UNREGISTERED_WORKTREE', message: `Worktree ${worktreePath} is not registered under ${mainRoot}.` };
    }

    let reviewedHeadSha = '';
    if (!skipReviewerCheck) {
      const defaultChainDir = slot === 1 ? leaseRootDir : path.join(leaseRootDir, `slot-${slot}`);
      const resolvedChainPath = chainPath || path.join(defaultChainDir, 'chain-core.json');
      if (!resolvedChainPath || path.basename(resolvedChainPath) !== 'chain-core.json' || !fs.existsSync(resolvedChainPath)) {
        return { ok: false, code: 'MISSING_REVIEWER', message: `Slot ${slot} chain file missing (${resolvedChainPath}).` };
      }
      try {
        const realRoot = fs.realpathSync(leaseRootDir);
        const realChain = fs.realpathSync(resolvedChainPath);
        if (realChain !== realRoot && !realChain.startsWith(`${realRoot}${path.sep}`)) {
          return { ok: false, code: 'MISSING_REVIEWER', message: `Chain file outside canonical state dir.` };
        }
      } catch {
        return { ok: false, code: 'MISSING_REVIEWER', message: `Chain file realpath check failed.` };
      }
      let done = [];
      try {
        const chain = JSON.parse(fs.readFileSync(resolvedChainPath, 'utf8'));
        done = Array.isArray(chain?.completedAgents)
          ? chain.completedAgents.map((s) => String(s).toLowerCase())
          : [];
        reviewedHeadSha = String(chain?.reviewedHeadSha || '').trim();
      } catch {
        return { ok: false, code: 'MISSING_REVIEWER', message: `Slot ${slot} chain file unreadable/malformed.` };
      }
      if (!done.includes('code-reviewer')) {
        return { ok: false, code: 'MISSING_REVIEWER', message: `Slot ${slot} has not completed code-reviewer.` };
      }
    }

    const mainBranch = runGit(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
    if (mainBranch !== 'main') {
      return { ok: false, code: 'MAIN_WRONG_BRANCH', message: `Main repo ${mainRoot} is on "${mainBranch}", expected "main".` };
    }

    const mainDirty = runGit(mainRoot, ['status', '--porcelain', '--untracked-files=no']).stdout.trim();
    if (mainDirty) {
      return { ok: false, code: 'MAIN_DIRTY', message: `Main repo has uncommitted tracked changes:\n${mainDirty}` };
    }

    const wtDirty = runGit(worktreePath, ['status', '--porcelain', '--untracked-files=no']).stdout.trim();
    if (wtDirty) {
      return { ok: false, code: 'WORKTREE_DIRTY', message: `Worktree ${worktreePath} has uncommitted changes.` };
    }

    const preRebaseHead = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
    if (!skipReviewerCheck && (!reviewedHeadSha || !preRebaseHead || preRebaseHead !== reviewedHeadSha)) {
      return {
        ok: false,
        code: 'REVIEW_SHA_MISMATCH',
        message: `code-reviewer signed off "${reviewedHeadSha ? reviewedHeadSha.slice(0, 8) : 'missing'}" but worktree HEAD is "${preRebaseHead ? preRebaseHead.slice(0, 8) : 'unknown'}". Re-run code-reviewer on latest HEAD.`,
      };
    }

    // Auto-rebase if peer slot advanced `main` while this slot was working
    const isAncestor = runGit(worktreePath, ['merge-base', '--is-ancestor', 'main', 'HEAD']).status === 0;
    let rebased = false;
    if (!isAncestor) {
      const rb = runGit(worktreePath, ['rebase', 'main']);
      if (rb.status !== 0) {
        runGit(worktreePath, ['rebase', '--abort']);
        return { ok: false, code: 'REBASE_CONFLICT', message: `Rebase onto main conflicted (aborted cleanly): ${rb.stderr || rb.stdout}` };
      }
      rebased = true;
    }

    // Fail-closed: ensure mainRoot's refs/heads/<branch> equals the exact verified worktree HEAD
    const headRev = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD']);
    const branchRev = runGit(mainRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    if (headRev.status !== 0 || branchRev.status !== 0 || headRev.stdout.trim() !== branchRev.stdout.trim()) {
      return { ok: false, code: 'BRANCH_HEAD_MISMATCH', message: `Branch ${branch} does not match worktree HEAD.` };
    }

    // Gate 1: Blast-radius diff cap (allowlist + file/LOC caps).
    // In stageOnly (24/7 staging) mode, ALWAYS enforce the path allowlist & binary denylist
    // across the full unmerged range (main..HEAD), then enforce per-wave file/LOC caps on HEAD~1..HEAD.
    let blast = { ok: true, filesChanged: 0, linesChanged: 0, changedFiles: [] };
    if (!skipBlastRadius) {
      if (effectiveStageOnly) {
        const fullAllowCheck = checkBlastRadiusGate(worktreePath, {
          baseRef: 'main',
          maxFiles: Number.MAX_SAFE_INTEGER,
          maxLines: Number.MAX_SAFE_INTEGER,
          maxTestLines: Number.MAX_SAFE_INTEGER,
        });
        if (!fullAllowCheck.ok) return fullAllowCheck;
      }
      const hasParent = effectiveStageOnly && runGit(worktreePath, ['rev-parse', '--verify', 'HEAD~1']).status === 0;
      blast = checkBlastRadiusGate(worktreePath, hasParent ? { baseRef: 'HEAD~1' } : {});
      if (!blast.ok) return blast;
    }

    // Gate 2: Pre-merge tsc --noEmit + affected vitest on rebased candidate commit
    let typeTest = { ok: true, tscOk: null, vitestOk: null, testedFiles: [] };
    if (!skipTypeAndTest) {
      typeTest = runPreMergeTypeAndTestGate(worktreePath, blast.changedFiles);
      if (!typeTest.ok) return typeTest;
    }

    // Gate 3: Frozen OOS non-regression (candidate.alphaFitness >= main.alphaFitness)
    let oosResult = { ok: true, alphaFitnessBefore: null, alphaFitnessAfter: null };
    if (!skipOos) {
      oosResult = verifyOosNonRegression(mainRoot, worktreePath);
      if (!oosResult.ok) return oosResult;
    }

    const prevMainSha = runGit(mainRoot, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
    if (effectiveStageOnly) {
      const stagedSha = execFileSync('git', ['-C', worktreePath, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
      releaseSlotLease({ leaseRootDir, slot });
      const auditPath = appendOvernightAudit(mainRoot, {
        slot,
        branch,
        headSha: stagedSha,
        prevMainSha: prevMainSha.slice(0, 8),
        rebased,
        stagedOnly: true,
        filesChanged: blast.filesChanged,
        linesChanged: blast.linesChanged,
        tscOk: typeTest.tscOk,
        vitestOk: typeTest.vitestOk,
        alphaFitnessBefore: oosResult.alphaFitnessBefore,
        alphaFitnessAfter: oosResult.alphaFitnessAfter,
        revertCmd: `git -C ${JSON.stringify(worktreePath)} revert --no-edit ${stagedSha}`,
      });
      return {
        ok: true,
        code: 'STAGED_ONLY',
        headSha: stagedSha,
        mainSha: prevMainSha.slice(0, 8),
        branch,
        rebased,
        auditPath,
      };
    }

    const merge = runGit(mainRoot, ['merge', '--ff-only', branch]);
    if (merge.status !== 0) {
      return { ok: false, code: 'MERGE_FAILED', message: merge.stderr || merge.stdout };
    }

    if (!skipBuild) {
      let res;
      if (Array.isArray(buildCommand) && buildCommand.length > 0) {
        res = spawnSync(buildCommand[0], buildCommand.slice(1), {
          cwd: mainRoot,
          encoding: 'utf8',
          timeout: 180_000,
        });
      } else {
        const m1Gate = path.join(os.homedir(), '.local', 'bin', 'm1-gate');
        const useGate = fs.existsSync(m1Gate);
        res = spawnSync(useGate ? m1Gate : 'pnpm', useGate ? ['pnpm', 'run', 'build:fast'] : ['run', 'build:fast'], {
          cwd: mainRoot,
          encoding: 'utf8',
          timeout: 180_000,
        });
      }
      if (res.status !== 0) {
        // Atomic rollback of main to prevMainSha so broken build never stays on main
        runGit(mainRoot, ['reset', '--hard', prevMainSha]);
        return {
          ok: false,
          code: 'BUILD_FAILED_ROLLED_BACK',
          rolledBackTo: prevMainSha.slice(0, 8),
          message: `build:fast failed; main rolled back to ${prevMainSha.slice(0, 8)}: ${(res.stderr || res.stdout || '').slice(-400)}`,
        };
      }
    }

    releaseSlotLease({ leaseRootDir, slot });
    const headSha = execFileSync('git', ['-C', mainRoot, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    const auditPath = appendOvernightAudit(mainRoot, {
      slot,
      branch,
      headSha,
      prevMainSha: prevMainSha.slice(0, 8),
      rebased,
      filesChanged: blast.filesChanged,
      linesChanged: blast.linesChanged,
      tscOk: typeTest.tscOk,
      vitestOk: typeTest.vitestOk,
      alphaFitnessBefore: oosResult.alphaFitnessBefore,
      alphaFitnessAfter: oosResult.alphaFitnessAfter,
      revertCmd: `git revert --no-edit ${headSha}`,
    });
    appendExperimentLedger(mainRoot, {
      slot,
      branch,
      headSha,
      prevMainSha: prevMainSha.slice(0, 8),
      filesChanged: blast.filesChanged,
      linesChanged: blast.linesChanged,
      alphaFitnessBefore: oosResult.alphaFitnessBefore,
      alphaFitnessAfter: oosResult.alphaFitnessAfter,
    });
    return { ok: true, code: 'MERGED', headSha, rebased, auditPath };
  } finally {
    releaseLock();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback = '') => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const slot = Math.max(1, Number(getArg('--slot', process.env.QWEN_CODE_SLOT || '1')) || 1);
  const mainRoot = path.resolve(getArg('--main', process.env.QWEN_CODE_REPO_ROOT || path.resolve(__dirname, '..', '..')));
  const defaultWt = slot === 1 ? path.join(mainRoot, '.worktrees', 'qwen4-core-auto') : path.join(mainRoot, '.worktrees', `qwen4-core-auto-${slot}`);
  const worktreePath = path.resolve(getArg('--worktree', process.env.QWEN_CODE_WORKTREE || defaultWt));
  const branch = getArg('--branch', process.env.QWEN_CODE_BRANCH || (slot === 1 ? 'qwen4/core-auto' : `qwen4/core-auto-${slot}`));
  const stageOnly = args.includes('--stage-only') || /^(1|true|yes)$/i.test(String(process.env.QWEN_CODE_NO_LIVE_MERGE || '').trim());
  // Always derive canonical chain-core.json from leaseRootDir in CLI mode (ignore untrusted --chain overrides)
  const out = runSafeMainMerge({ mainRoot, worktreePath, branch, slot, stageOnly });
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 2);
}
