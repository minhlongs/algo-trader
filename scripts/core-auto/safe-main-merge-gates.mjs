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
  'scripts/multi-asset-oos-benchmark.mjs',
];
const DEFAULT_ALLOW_PREFIXES = ['src/desk/paper-recorder/', 'src/desk/multi-asset/', 'tests/', 'docs/'];
const TEST_FILE_RE = /^(?:tests\/|.*\/__tests__\/).*\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function parseBoundedInt(raw, fallback, minVal) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(minVal, Math.floor(n)) : fallback;
}

function runGit(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 });
}

export function checkBlastRadiusGate(worktreePath, opts = {}) {
  const maxFiles = parseBoundedInt(opts.maxFiles ?? process.env.QWEN_CODE_MAX_DIFF_FILES, 12, 1);
  const maxLines = parseBoundedInt(opts.maxLines ?? process.env.QWEN_CODE_MAX_DIFF_LINES, 600, 10);
  const maxTestLines = parseBoundedInt(opts.maxTestLines ?? process.env.QWEN_CODE_MAX_TEST_DIFF_LINES, 1500, 10);
  const allowPrefixes = Array.isArray(opts.allowPrefixes) ? opts.allowPrefixes : DEFAULT_ALLOW_PREFIXES;
  const enforceAllowlist = opts.enforceAllowlist ?? fs.existsSync(path.join(worktreePath, 'src', 'desk', 'paper-recorder'));
  const baseRef = typeof opts.baseRef === 'string' && /^[A-Za-z0-9._/~^-]+$/.test(opts.baseRef.trim())
    ? opts.baseRef.trim()
    : 'main';
  const diff = runGit(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--numstat', '--no-renames', `${baseRef}..HEAD`]);
  if (diff.status !== 0) return { ok: false, code: 'BLAST_RADIUS_DIFF_FAILED', message: diff.stderr || 'git diff --numstat failed' };

  let prodLines = 0;
  let testLines = 0;
  const changedFiles = [];
  const disallowed = [];
  const binaryFiles = [];
  for (const rawLine of String(diff.stdout || '').split('\n')) {
    const row = rawLine.replace(/\r$/, '');
    if (!row) continue;
    const tab1 = row.indexOf('\t');
    const tab2 = tab1 >= 0 ? row.indexOf('\t', tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) continue;
    const addedRaw = row.slice(0, tab1);
    const deletedRaw = row.slice(tab1 + 1, tab2);
    const filePath = row.slice(tab2 + 1);
    if (!filePath) continue;
    changedFiles.push(filePath);
    if (addedRaw === '-' || deletedRaw === '-') {
      binaryFiles.push(filePath);
    } else {
      const delta =
        (Number.isFinite(Number(addedRaw)) ? Number(addedRaw) : 0) +
        (Number.isFinite(Number(deletedRaw)) ? Number(deletedRaw) : 0);
      if (TEST_FILE_RE.test(filePath)) testLines += delta;
      else prodLines += delta;
    }
    if (enforceAllowlist && !allowPrefixes.some((p) => filePath.startsWith(p))) disallowed.push(filePath);
  }
  const totalLines = prodLines + testLines;
  if (binaryFiles.length > 0) {
    return {
      ok: false, code: 'BLAST_RADIUS_BINARY_DENIED',
      message: `Autonomous wave modified binary files (${binaryFiles.slice(0, 5).join(', ')}).`,
      filesChanged: changedFiles.length, linesChanged: totalLines, prodLinesChanged: prodLines, testLinesChanged: testLines,
    };
  }
  if (disallowed.length > 0) {
    return {
      ok: false, code: 'BLAST_RADIUS_PATH_DENIED',
      message: `Autonomous wave modified files outside allowlist [${allowPrefixes.join(', ')}]: ${disallowed.slice(0, 5).join(', ')}`,
      filesChanged: changedFiles.length, linesChanged: totalLines, prodLinesChanged: prodLines, testLinesChanged: testLines,
    };
  }
  if (changedFiles.length > maxFiles) {
    return {
      ok: false, code: 'BLAST_RADIUS_TOO_MANY_FILES',
      message: `Diff touches ${changedFiles.length} files > cap ${maxFiles}.`,
      filesChanged: changedFiles.length, linesChanged: totalLines, prodLinesChanged: prodLines, testLinesChanged: testLines,
    };
  }
  if (prodLines > maxLines) {
    return {
      ok: false, code: 'BLAST_RADIUS_TOO_MANY_LINES',
      message: `Production diff modifies ${prodLines} lines > cap ${maxLines}.`,
      filesChanged: changedFiles.length, linesChanged: totalLines, prodLinesChanged: prodLines, testLinesChanged: testLines,
    };
  }
  if (testLines > maxTestLines) {
    return {
      ok: false, code: 'BLAST_RADIUS_TOO_MANY_LINES',
      message: `Test diff modifies ${testLines} lines > cap ${maxTestLines}.`,
      filesChanged: changedFiles.length, linesChanged: totalLines, prodLinesChanged: prodLines, testLinesChanged: testLines,
    };
  }
  return { ok: true, filesChanged: changedFiles.length, linesChanged: totalLines, prodLinesChanged: prodLines, testLinesChanged: testLines, changedFiles };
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
  const h3Candidate = path.join(worktreePath, 'src', 'desk', 'multi-asset', 'h3-maker-shadow-engine.ts');
  const h3Bench = path.join(mainRoot, 'scripts', 'multi-asset-oos-benchmark.mjs');
  if (fs.existsSync(h3Candidate) && fs.existsSync(h3Bench)) {
    const h3 = spawnSync(process.execPath, ['--import', 'tsx', h3Bench, '--repo-root', worktreePath], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (h3.status !== 0) {
      return { ok: false, code: 'OOS_MULTI_ASSET_FAILED', message: `H3_MAKER OOS #2 failed: ${h3.stderr || h3.stdout}` };
    }
    try {
      const parsed = JSON.parse(String(h3.stdout || '').trim());
      if (!parsed?.ok || Number(parsed?.violations ?? 1) > 0) {
        return {
          ok: false,
          code: 'OOS_MULTI_ASSET_FAILED',
          message: `H3_MAKER OOS #2 rejected candidate: ${parsed?.error || `violations=${parsed?.violations}`}`,
        };
      }
    } catch {
      return { ok: false, code: 'OOS_MULTI_ASSET_PARSE_FAILED', message: 'H3_MAKER OOS #2 emitted non-JSON output.' };
    }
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
