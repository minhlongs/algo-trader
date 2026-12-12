#!/usr/bin/env node
/**
 * safe-main-merge-gates.mjs — Pre-Merge Gates (Blast-Radius, tsc+vitest, OOS Non-Regression, Audit JSONL).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FROZEN_BENCHMARK_FILES = [
  'scripts/alpha-rd-benchmark.mjs',
  'scripts/alpha-rd-benchmark-scoring.mjs',
  'scripts/alpha-rd-cross-venue-scoring.mjs',
  'scripts/alpha-rd-fixtures/scenarios.json',
  'scripts/alpha-rd-fixtures/cross-venue-scenarios.json',
];
const DEFAULT_ALLOW_PREFIXES = ['src/desk/paper-recorder/', 'tests/', 'docs/'];

function runGit(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 });
}

export function checkBlastRadiusGate(worktreePath, opts = {}) {
  const maxFiles = Math.max(1, Number(opts.maxFiles ?? process.env.QWEN_CODE_MAX_DIFF_FILES ?? 12));
  const maxLines = Math.max(10, Number(opts.maxLines ?? process.env.QWEN_CODE_MAX_DIFF_LINES ?? 600));
  const allowPrefixes = Array.isArray(opts.allowPrefixes) ? opts.allowPrefixes : DEFAULT_ALLOW_PREFIXES;
  const enforceAllowlist = opts.enforceAllowlist ?? fs.existsSync(path.join(worktreePath, 'src', 'desk', 'paper-recorder'));
  const diff = runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--numstat', '--no-renames', 'main..HEAD']);
  if (diff.status !== 0) return { ok: false, code: 'BLAST_RADIUS_DIFF_FAILED', message: diff.stderr || 'git diff --numstat failed' };

  let totalLines = 0;
  const changedFiles = [];
  const disallowed = [];
  for (const row of String(diff.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [addedRaw, deletedRaw, ...fileParts] = row.split(/\t+/);
    const filePath = fileParts.join('\t').trim();
    if (!filePath) continue;
    changedFiles.push(filePath);
    if (Number.isFinite(Number(addedRaw))) totalLines += Number(addedRaw);
    if (Number.isFinite(Number(deletedRaw))) totalLines += Number(deletedRaw);
    if (enforceAllowlist && !allowPrefixes.some((p) => filePath.startsWith(p))) disallowed.push(filePath);
  }
  if (disallowed.length > 0) {
    return {
      ok: false, code: 'BLAST_RADIUS_PATH_DENIED',
      message: `Autonomous wave modified files outside allowlist [${allowPrefixes.join(', ')}]: ${disallowed.slice(0, 5).join(', ')}`,
      filesChanged: changedFiles.length, linesChanged: totalLines,
    };
  }
  if (changedFiles.length > maxFiles) {
    return { ok: false, code: 'BLAST_RADIUS_TOO_MANY_FILES', message: `Diff touches ${changedFiles.length} files > cap ${maxFiles}.`, filesChanged: changedFiles.length, linesChanged: totalLines };
  }
  if (totalLines > maxLines) {
    return { ok: false, code: 'BLAST_RADIUS_TOO_MANY_LINES', message: `Diff modifies ${totalLines} lines > cap ${maxLines}.`, filesChanged: changedFiles.length, linesChanged: totalLines };
  }
  return { ok: true, filesChanged: changedFiles.length, linesChanged: totalLines, changedFiles };
}

export function runPreMergeTypeAndTestGate(worktreePath, changedFiles = []) {
  const hasTsConfig = fs.existsSync(path.join(worktreePath, 'tsconfig.json'));
  if (!hasTsConfig) {
    return { ok: true, tscOk: null, vitestOk: null, testedFiles: [] };
  }
  if (!fs.existsSync(path.join(worktreePath, 'node_modules'))) {
    return {
      ok: false,
      code: 'PRE_MERGE_MISSING_DEPS',
      message: `Worktree ${worktreePath} has tsconfig.json but is missing node_modules; refusing to skip tsc/vitest fail-open.`,
      tscOk: false,
      vitestOk: false,
    };
  }

  const tsc = spawnSync('pnpm', ['exec', 'tsc', '--noEmit'], {
    cwd: worktreePath,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (tsc.status !== 0) {
    return {
      ok: false,
      code: 'PRE_MERGE_TSC_FAILED',
      message: `tsc --noEmit failed before merge:\n${(tsc.stderr || tsc.stdout || '').slice(-500)}`,
      tscOk: false,
      vitestOk: null,
    };
  }

  const testTargets = new Set();
  for (const rel of changedFiles) {
    if (/\.test\.ts$/.test(rel) && fs.existsSync(path.join(worktreePath, rel))) {
      testTargets.add(rel);
    } else if (/^src\/.+\.ts$/.test(rel)) {
      const dir = path.dirname(rel);
      const stem = path.basename(rel, '.ts');
      const siblingTest = path.join(dir, '__tests__', `${stem}.test.ts`);
      if (fs.existsSync(path.join(worktreePath, siblingTest))) {
        testTargets.add(siblingTest);
      }
    }
  }
  const testedFiles = [...testTargets];
  if (testedFiles.length === 0) {
    return { ok: true, tscOk: true, vitestOk: null, testedFiles };
  }

  const vitest = spawnSync('pnpm', ['exec', 'vitest', 'run', ...testedFiles], {
    cwd: worktreePath,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (vitest.status !== 0) {
    return {
      ok: false,
      code: 'PRE_MERGE_VITEST_FAILED',
      message: `Affected vitest failed before merge:\n${(vitest.stderr || vitest.stdout || '').slice(-500)}`,
      tscOk: true,
      vitestOk: false,
      testedFiles,
    };
  }
  return { ok: true, tscOk: true, vitestOk: true, testedFiles };
}

function runFrozenOosOnce(repoDir) {
  const benchPath = path.join(repoDir, 'scripts', 'alpha-rd-benchmark.mjs');
  if (!fs.existsSync(benchPath)) {
    return { ok: false, code: 'OOS_BENCHMARK_MISSING', message: `Missing frozen OOS benchmark at ${benchPath}` };
  }
  const oos = spawnSync(process.execPath, ['--import', 'tsx', benchPath, '--json'], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 90_000,
  });
  if (oos.status !== 0) {
    return { ok: false, code: 'OOS_BENCHMARK_FAILED', message: `OOS benchmark failed: ${oos.stderr || oos.stdout}` };
  }
  try {
    const parsed = JSON.parse(String(oos.stdout || '').trim());
    const hasValidGates = Array.isArray(parsed?.gateFailures) && parsed.gateFailures.length === 0;
    const fitness = Number(parsed?.alphaFitness);
    if (!hasValidGates || !Number.isFinite(fitness) || fitness <= 0) {
      return {
        ok: false,
        code: 'OOS_GATE_FAILED',
        message: `OOS gate failed (alphaFitness=${parsed?.alphaFitness}, gateFailures=${JSON.stringify(parsed?.gateFailures)})`,
      };
    }
    return { ok: true, alphaFitness: fitness };
  } catch {
    return { ok: false, code: 'OOS_PARSE_FAILED', message: 'OOS benchmark emitted non-JSON output.' };
  }
}

export function verifyOosNonRegression(mainRoot, worktreePath) {
  for (const rel of FROZEN_BENCHMARK_FILES) {
    const mainFile = path.join(mainRoot, rel);
    const wtFile = path.join(worktreePath, rel);
    if (!fs.existsSync(mainFile)) continue;
    if (!fs.existsSync(wtFile) || !fs.readFileSync(mainFile).equals(fs.readFileSync(wtFile))) {
      return { ok: false, code: 'OOS_BENCHMARK_TAMPERED', message: `Frozen benchmark file differs from main: ${rel}` };
    }
  }
  const candidate = runFrozenOosOnce(worktreePath);
  if (!candidate.ok) return candidate;
  const baseline = runFrozenOosOnce(mainRoot);
  const baselineFitness = baseline.ok ? baseline.alphaFitness : null;
  if (baselineFitness !== null && candidate.alphaFitness < baselineFitness - 1e-6) {
    return {
      ok: false,
      code: 'OOS_FITNESS_REGRESSION',
      message: `Candidate alphaFitness ${candidate.alphaFitness} regressed below main baseline ${baselineFitness}.`,
      alphaFitnessBefore: baselineFitness,
      alphaFitnessAfter: candidate.alphaFitness,
    };
  }
  return { ok: true, alphaFitnessBefore: baselineFitness, alphaFitnessAfter: candidate.alphaFitness };
}

const MAX_AUDIT_BYTES = 10 * 1024 * 1024;

export function appendOvernightAudit(mainRoot, entry) {
  try {
    const auditDir = path.join(mainRoot, 'data');
    fs.mkdirSync(auditDir, { recursive: true });
    const auditPath = path.join(auditDir, 'overnight-merge-audit.jsonl');
    try {
      if (fs.existsSync(auditPath) && fs.statSync(auditPath).size >= MAX_AUDIT_BYTES) {
        fs.renameSync(auditPath, `${auditPath}.1`);
      }
    } catch {
      // Non-fatal rotation error
    }
    const record = { ts: new Date().toISOString(), ...entry };
    fs.appendFileSync(auditPath, `${JSON.stringify(record)}\n`, 'utf8');
    return auditPath;
  } catch {
    return null;
  }
}
