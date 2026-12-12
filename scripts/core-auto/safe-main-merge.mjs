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

const __filename = fileURLToPath(import.meta.url);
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
          fs.rmSync(lockDir, { recursive: true, force: true });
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

export function runSafeMainMerge({
  mainRoot,
  worktreePath,
  branch,
  slot = 1,
  chainPath = '',
  leaseRootDir = resolveLeaseRootDir(),
  skipBuild = false,
  skipOos = false,
} = {}) {
  const lockDir = path.join(leaseRootDir, 'main-merge.lock');
  const releaseLock = acquireMainMergeLock(lockDir, slot);
  try {
    if (chainPath && fs.existsSync(chainPath)) {
      const chain = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      const done = Array.isArray(chain?.completedAgents)
        ? chain.completedAgents.map((s) => String(s).toLowerCase())
        : [];
      if (!done.includes('code-reviewer')) {
        return { ok: false, code: 'MISSING_REVIEWER', message: `Slot ${slot} has not completed code-reviewer.` };
      }
    }

    const mainDirty = runGit(mainRoot, ['status', '--porcelain', '--untracked-files=no']).stdout.trim();
    if (mainDirty) {
      return { ok: false, code: 'MAIN_DIRTY', message: `Main repo has uncommitted tracked changes:\n${mainDirty}` };
    }

    const wtDirty = runGit(worktreePath, ['status', '--porcelain', '--untracked-files=no']).stdout.trim();
    if (wtDirty) {
      return { ok: false, code: 'WORKTREE_DIRTY', message: `Worktree ${worktreePath} has uncommitted changes.` };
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

    if (!skipOos) {
      const benchPath = path.join(worktreePath, 'scripts', 'alpha-rd-benchmark.mjs');
      if (fs.existsSync(benchPath)) {
        const oos = spawnSync(process.execPath, ['--import', 'tsx', benchPath, '--json'], {
          cwd: worktreePath,
          encoding: 'utf8',
          timeout: 90_000,
        });
        if (oos.status !== 0) {
          return { ok: false, code: 'OOS_BENCHMARK_FAILED', message: `OOS benchmark failed after rebase: ${oos.stderr || oos.stdout}` };
        }
        const parsed = JSON.parse(String(oos.stdout || '{}').trim());
        if (Array.isArray(parsed.gateFailures) && parsed.gateFailures.length > 0) {
          return { ok: false, code: 'OOS_GATE_FAILED', message: `OOS gateFailures: ${parsed.gateFailures.join(', ')}` };
        }
      }
    }

    const merge = runGit(mainRoot, ['merge', '--ff-only', branch]);
    if (merge.status !== 0) {
      return { ok: false, code: 'MERGE_FAILED', message: merge.stderr || merge.stdout };
    }

    if (!skipBuild) {
      const m1Gate = path.join(os.homedir(), '.local', 'bin', 'm1-gate');
      const useGate = fs.existsSync(m1Gate);
      const res = spawnSync(useGate ? m1Gate : 'pnpm', useGate ? ['pnpm', 'run', 'build:fast'] : ['run', 'build:fast'], {
        cwd: mainRoot,
        encoding: 'utf8',
        timeout: 180_000,
      });
      if (res.status !== 0) {
        return { ok: false, code: 'BUILD_FAILED', message: (res.stderr || res.stdout || '').slice(-400) };
      }
    }

    releaseSlotLease({ leaseRootDir, slot });
    const headSha = execFileSync('git', ['-C', mainRoot, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    return { ok: true, code: 'MERGED', headSha, rebased };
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
  const chainPath = getArg('--chain', process.env.QWEN_CODE_CHAIN_PATH || '');
  const out = runSafeMainMerge({ mainRoot, worktreePath, branch, slot, chainPath });
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 2);
}
