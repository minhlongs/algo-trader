#!/usr/bin/env node
/**
 * Mechanical Core Optimization Metrics for PolyKit / algo-trader.
 *
 * Outputs objective ESLint error/warning counts, top offending core files,
 * structural debt flags (wiring excluded from tsc, duplicate src/raas shim,
 * Math.random() settlement fallback), and appends Keep/Revert rows to
 * data/core-opt-loop.tsv (Karpathy autoresearch ratchet).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { ESLint } = require('eslint');

const CORE_TARGET_DIRS = ['src/desk', 'src/engine.ts', 'src/engine', 'src/risk'];
function resolveMainRepoRoot() {
  try {
    const commonGit = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
    return path.dirname(path.resolve(commonGit));
  } catch {
    return process.cwd();
  }
}
const MAIN_REPO_ROOT = resolveMainRepoRoot();
const DEFAULT_TSV_PATH = path.join(MAIN_REPO_ROOT, 'data', 'core-opt-loop.tsv');
const DEFAULT_HANDOFF_PATH = path.join(MAIN_REPO_ROOT, 'data', 'core-next-input.json');

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq > 2) {
      args.set(tok.slice(2, eq), tok.slice(eq + 1));
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.set(tok.slice(2), next);
        i++;
      } else {
        args.set(tok.slice(2), 'true');
      }
    }
  }
  return args;
}

function appendLoopLog(args) {
  const tsvPath = path.resolve(args.get('tsv') || DEFAULT_TSV_PATH);
  fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
  if (!fs.existsSync(tsvPath)) {
    fs.writeFileSync(
      tsvPath,
      'timestamp\twave\tbefore_score\tafter_score\twarnings\terrors\tkept\tcommit\tdescription\n',
      'utf8',
    );
  }
  const clean = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const row = [
    new Date().toISOString(),
    clean(args.get('wave') || 'unknown'),
    clean(args.get('before') || '0'),
    clean(args.get('after') || '0'),
    clean(args.get('warnings') || '0'),
    clean(args.get('errors') || '0'),
    clean(args.get('kept') || 'no'),
    clean(args.get('commit') || 'none'),
    clean(args.get('desc') || '-'),
  ].join('\t');
  fs.appendFileSync(tsvPath, `${row}\n`, 'utf8');
  return tsvPath;
}

async function readCoreHandoff(args, getReport) {
  const handoffPath = path.resolve(args.get('handoff-file') || DEFAULT_HANDOFF_PATH);
  if (fs.existsSync(handoffPath)) {
    try {
      return JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
    } catch {
      // fall through to synthesized fallback from TSV + live topFiles
    }
  }
  const report = typeof getReport === 'function' ? await getReport() : getReport;
  const tsvPath = path.resolve(args.get('tsv') || DEFAULT_TSV_PATH);
  let lastRow = null;
  if (fs.existsSync(tsvPath)) {
    const lines = fs.readFileSync(tsvPath, 'utf8').trim().split('\n');
    if (lines.length > 1) {
      const cols = lines[lines.length - 1].split('\t');
      lastRow = {
        updatedAt: cols[0] || new Date().toISOString(),
        fromWave: cols[1] || 'unknown',
        beforeScore: Number(cols[2] || report.debtScore),
        afterScore: Number(cols[3] || report.debtScore),
        kept: cols[6] === 'yes',
        lastCommit: cols[7] || 'none',
        completedSummary: cols[8] || '',
      };
    }
  }
  const nextFiles = (report.topFiles || []).slice(0, 2).map((f) => f.file);
  const topRules = Object.keys(report.byRule || {});
  return {
    updatedAt: lastRow?.updatedAt || report.measuredAt,
    updatedAtMs: Date.now(),
    fromWave: lastRow?.fromWave || 'baseline',
    lastCommit: lastRow?.lastCommit || 'HEAD',
    beforeScore: lastRow?.beforeScore ?? report.debtScore,
    afterScore: report.debtScore,
    delta: lastRow ? lastRow.afterScore - lastRow.beforeScore : 0,
    kept: lastRow?.kept ?? true,
    completedSummary: lastRow?.completedSummary || 'Synthesized from current core-opt-metrics scan',
    nextTier:
      report.debtScore === 0
        ? 'Tier 4 (edge-case hardening + unit tests)'
        : topRules[0]
          ? `${topRules[0]} (${report.byRule[topRules[0]]} warnings)`
          : 'Tier 3 (@typescript-eslint/no-explicit-any)',
    nextTargetFiles: nextFiles,
    avoidPatterns: [],
    firstSafeStep: nextFiles[0]
      ? `Inspect ${nextFiles[0]} and execute one atomic wave cleanly`
      : 'Pick 1 high-leverage execution/risk module for edge-case hardening',
  };
}

function writeCoreHandoff(args) {
  const handoffPath = path.resolve(args.get('handoff-file') || DEFAULT_HANDOFF_PATH);
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  const beforeScore = Number(args.get('before') || '0');
  const afterScore = Number(args.get('after') || '0');
  const rawFiles = String(args.get('next-files') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawAvoid = String(args.get('avoid') || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const nowMs = Date.now();
  const payload = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    fromWave: String(args.get('wave') || 'unknown').trim(),
    lastCommit: String(args.get('commit') || 'none').trim(),
    beforeScore,
    afterScore,
    delta: afterScore - beforeScore,
    kept: String(args.get('kept') || 'yes').toLowerCase() === 'yes',
    completedSummary: String(args.get('summary') || '').trim(),
    nextTier: String(args.get('next-tier') || '').trim(),
    nextTargetFiles: rawFiles,
    avoidPatterns: rawAvoid,
    firstSafeStep: String(args.get('first-step') || '').trim(),
  };
  fs.writeFileSync(handoffPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { handoffPath, payload };
}

async function measureCore(cwd, opts = {}) {
  const includeMessages = Boolean(opts.includeMessages);
  const targets = CORE_TARGET_DIRS
    .map((rel) => path.join(cwd, rel))
    .filter((abs) => fs.existsSync(abs));

  const eslint = new ESLint({ cwd });
  const results = await eslint.lintFiles(targets);

  let eslintErrors = 0;
  let eslintWarnings = 0;
  const byRule = {};
  const fileEntries = [];
  const messagesByFile = new Map();

  for (const r of results) {
    eslintErrors += r.errorCount;
    eslintWarnings += r.warningCount;
    if (r.errorCount === 0 && r.warningCount === 0) continue;

    const rel = path.relative(cwd, r.filePath);
    const fileRules = {};
    const msgList = [];
    for (const msg of r.messages) {
      const ruleId = msg.ruleId || 'syntax';
      byRule[ruleId] = (byRule[ruleId] || 0) + 1;
      fileRules[ruleId] = (fileRules[ruleId] || 0) + 1;
      if (includeMessages) {
        msgList.push({
          line: msg.line || 0,
          column: msg.column || 0,
          severity: msg.severity === 2 ? 'error' : 'warn',
          ruleId,
          message: msg.message,
        });
      }
    }
    if (includeMessages) messagesByFile.set(rel, msgList);
    fileEntries.push({
      file: rel,
      errors: r.errorCount,
      warnings: r.warningCount,
      rules: fileRules,
    });
  }

  fileEntries.sort((a, b) => b.errors - a.errors || b.warnings - a.warnings || a.file.localeCompare(b.file));

  let wiringExcluded = false;
  const tsconfigPath = path.join(cwd, 'tsconfig.json');
  if (fs.existsSync(tsconfigPath)) {
    const rawTs = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'));
    const excl = Array.isArray(rawTs.exclude) ? rawTs.exclude : [];
    wiringExcluded = excl.some((p) => p.includes('src/desk/wiring') || p.includes('src/wiring'));
  }

  const raasShimPresent = fs.existsSync(path.join(cwd, 'src', 'raas'));

  let randomSettlementPresent = false;
  const persistPath = path.join(cwd, 'src', 'desk', 'wiring', 'paper-trading-persistence.ts');
  if (fs.existsSync(persistPath)) {
    randomSettlementPresent = fs.readFileSync(persistPath, 'utf8').includes('Math.random(');
  }

  const debtScore =
    eslintErrors * 1000 +
    eslintWarnings +
    (wiringExcluded ? 25 : 0) +
    (raasShimPresent ? 25 : 0) +
    (randomSettlementPresent ? 25 : 0);

  return {
    cwd,
    measuredAt: new Date().toISOString(),
    filesScanned: results.length,
    debtScore,
    eslintErrors,
    eslintWarnings,
    wiringExcluded,
    raasShimPresent,
    randomSettlementPresent,
    byRule: Object.fromEntries(Object.entries(byRule).sort((a, b) => b[1] - a[1])),
    topFiles: fileEntries.slice(0, 15),
    ...(includeMessages ? { _messagesByFile: Object.fromEntries(messagesByFile) } : {}),
  };
}

function walkTsFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function collectWaveTargetContext(cwd, relFile, messages, tsFiles) {
  const abs = path.join(cwd, relFile);
  const srcLines = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').split('\n') : [];
  const baseName = path.basename(relFile, path.extname(relFile));
  const moduleDir = path.dirname(relFile);

  const diagnostics = (messages || []).slice(0, 12).map((m) => {
    const start = Math.max(1, (m.line || 1) - 1);
    const end = Math.min(srcLines.length, (m.line || 1) + 1);
    const snippet = [];
    for (let ln = start; ln <= end; ln++) {
      snippet.push(`      ${ln}: ${srcLines[ln - 1] ?? ''}`);
    }
    return { ...m, snippet: snippet.join('\n') };
  });

  const callers = [];
  const nearestTests = [];
  const testDirTests = [];
  for (const f of tsFiles) {
    const rel = path.relative(cwd, f);
    if (rel === relFile) continue;
    const isTest = /\.(test|spec)\.(ts|tsx|mts|cts)$/.test(rel);
    if (isTest && (rel.startsWith(`${moduleDir}/`) || rel.includes(`/${path.basename(moduleDir)}/`))) {
      testDirTests.push(rel);
    }
    let content = '';
    try {
      content = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    if (content.includes(baseName)) {
      if (isTest) {
        if (!nearestTests.includes(rel)) nearestTests.push(rel);
      } else if (callers.length < 12) {
        callers.push(rel);
      }
    }
  }

  for (const t of testDirTests) {
    if (!nearestTests.includes(t)) nearestTests.push(t);
  }

  return {
    file: relFile,
    diagnostics,
    callers: callers.slice(0, 12),
    nearestTests: nearestTests.slice(0, 8),
  };
}

async function buildWavePacket(cwd, args) {
  const report = await measureCore(cwd, { includeMessages: true });
  const handoff = await readCoreHandoff(args, () => Promise.resolve(report));
  const messagesMap = report._messagesByFile || {};
  const publicReport = { ...report };
  delete publicReport._messagesByFile;

  const handoffTargets = Array.isArray(handoff.nextTargetFiles)
    ? handoff.nextTargetFiles.filter((f) => Array.isArray(messagesMap[f]) && messagesMap[f].length > 0)
    : [];

  let chosen = handoffTargets.slice(0, 2);
  if (chosen.length === 0 && publicReport.topFiles.length > 0) {
    const first = publicReport.topFiles[0].file;
    const second = publicReport.topFiles.find(
      (f) => f.file !== first && path.dirname(f.file) === path.dirname(first),
    );
    chosen = second ? [first, second.file] : [first];
  }

  const tsFiles = [
    ...walkTsFiles(path.join(cwd, 'src')),
    ...walkTsFiles(path.join(cwd, 'tests')),
  ];
  const targets = chosen.map((f) => collectWaveTargetContext(cwd, f, messagesMap[f], tsFiles));

  const tsvPath = path.resolve(args.get('tsv') || DEFAULT_TSV_PATH);
  const recentLoop = fs.existsSync(tsvPath)
    ? fs.readFileSync(tsvPath, 'utf8').trim().split('\n').slice(-5)
    : [];

  return {
    handoff,
    metrics: {
      debtScore: publicReport.debtScore,
      eslintErrors: publicReport.eslintErrors,
      eslintWarnings: publicReport.eslintWarnings,
      filesScanned: publicReport.filesScanned,
      topRules: Object.entries(publicReport.byRule).slice(0, 6),
      topFiles: publicReport.topFiles.slice(0, 6),
    },
    targets,
    recentLoop,
  };
}

const args = parseArgs(process.argv.slice(2));
if (args.has('log')) {
  const tsvPath = appendLoopLog(args);
  process.stdout.write(`Logged core optimization iteration -> ${tsvPath}\n`);
  process.exit(0);
}
if (args.has('handoff-write')) {
  const { handoffPath, payload } = writeCoreHandoff(args);
  if (args.has('json')) {
    process.stdout.write(`${JSON.stringify({ path: handoffPath, handoff: payload }, null, 2)}\n`);
  } else {
    process.stdout.write(`Wrote core-auto next input -> ${handoffPath} (wave=${payload.fromWave}, after=${payload.afterScore}, next=${payload.nextTargetFiles.join(',') || 'auto'})\n`);
  }
  process.exit(0);
}

const cwd = path.resolve(args.get('cwd') || process.cwd());

if (args.has('wave-packet')) {
  const pkt = await buildWavePacket(cwd, args);
  if (args.has('json')) {
    process.stdout.write(`${JSON.stringify(pkt, null, 2)}\n`);
  } else {
    const h = pkt.handoff;
    const m = pkt.metrics;
    const lines = [
      '=== CORE-AUTO WAVE PACKET ===',
      `PrevWave  : ${h.fromWave} (commit=${h.lastCommit}, score=${h.beforeScore}->${h.afterScore}, kept=${h.kept})`,
      `Summary   : ${h.completedSummary}`,
      `Baseline  : debtScore=${m.debtScore} | errors=${m.eslintErrors} | warnings=${m.eslintWarnings} | scanned=${m.filesScanned}`,
      `TopRules  : ${m.topRules.map(([r, c]) => `${r}:${c}`).join(', ') || 'none'}`,
      `TopFiles  : ${m.topFiles.map((f) => `${f.file}(${f.errors}E/${f.warnings}W)`).join(', ') || 'none'}`,
      `FirstStep : ${h.firstSafeStep}`,
    ];
    if (h.avoidPatterns && h.avoidPatterns.length > 0) {
      lines.push(`Avoid     : ${h.avoidPatterns.join(' | ')}`);
    }
    for (const t of pkt.targets) {
      lines.push('', `--- TARGET: ${t.file} ---`);
      for (const d of t.diagnostics) {
        lines.push(`  L${d.line}:${d.column} [${d.ruleId}] ${d.message}`, d.snippet);
      }
      lines.push(`  Callers (${t.callers.length}): ${t.callers.join(', ') || 'none'}`);
      lines.push(`  NearestTests (${t.nearestTests.length}): ${t.nearestTests.join(', ') || 'none'}`);
    }
    if (pkt.recentLoop.length > 0) {
      lines.push('', '--- RECENT LOOP (tail) ---', ...pkt.recentLoop);
    }
    process.stdout.write(`${lines.join('\n').slice(0, 5500)}\n`);
  }
  process.exit(0);
}

if (args.has('handoff-read')) {
  const h = await readCoreHandoff(args, () => measureCore(cwd));
  if (args.has('json')) {
    process.stdout.write(`${JSON.stringify(h, null, 2)}\n`);
  } else {
    const out = [
      '=== CORE-AUTO NEXT WAVE INPUT ===',
      `PrevWave  : ${h.fromWave} (commit=${h.lastCommit}, score=${h.beforeScore}->${h.afterScore}, kept=${h.kept})`,
      `Summary   : ${h.completedSummary}`,
      `NextTier  : ${h.nextTier}`,
      `Targets   : ${(h.nextTargetFiles || []).join(', ') || '(inspect topFiles)'}`,
      `FirstStep : ${h.firstSafeStep}`,
    ];
    if (h.avoidPatterns && h.avoidPatterns.length > 0) {
      out.push(`Avoid     : ${h.avoidPatterns.join(' | ')}`);
    }
    process.stdout.write(`${out.join('\n')}\n`);
  }
  process.exit(0);
}

const report = await measureCore(cwd);

if (args.has('score')) {
  process.stdout.write(`${report.debtScore}\n`);
} else {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
