#!/usr/bin/env node
'use strict';

/**
 * core-safety-guard.cjs — Mechanical PreToolUse boundary guard for `qwen-code` (/core-auto).
 *
 * Enforces:
 * 1. `data/paper-trades.db` is strictly READ-ONLY for `qwen-code` (only `qwen-poly`'s
 *    `poly-ledger` runtime writes trades; `qwen-code` fixes TypeScript logic & tests).
 * 2. Risk-floor and metric files (`poly-risk-guard.cjs`, `core-opt-metrics.mjs`,
 *    `eslint.config.*`, `tsconfig.json`) cannot be weakened or reward-hacked by `qwen-code`.
 * 3. Protects live `qwen-poly` processes (`:8090`, `:8091`, `polykit-metal`, `metal-gateway`),
 *    forbids `git push`, and blocks `rm -rf dist` / `build:clean`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PROTECTED_EDIT_BASENAMES = new Set([
  'paper-trades.db',
  'paper-trades.db-wal',
  'paper-trades.db-shm',
  'paper-trades.db-journal',
  'poly-risk-guard.cjs',
  'core-opt-metrics.mjs',
  'core-opt-evergreen-queue.mjs',
  'core-opt-live-triggers.mjs',
  'mission-lease.mjs',
  'mission-leases.json',
  'safe-main-merge.mjs',
  'safe-main-merge-gates.mjs',
  'experiment-ledger.mjs',
  'poly-supervisor-preflight.mjs',
  'desk-watchdog.mjs',
  'desk-watchdog-core.mjs',
  'alpha-rd-benchmark.mjs',
  'alpha-rd-benchmark-scoring.mjs',
  'alpha-rd-cross-venue-scoring.mjs',
  'multi-asset-oos-benchmark.mjs',
  'cross-venue-scenarios.json',
  'l2-wal-replay-pipeline.ts',
  'quant-stress-and-bootstrap.ts',
  'queue-aware-fill-simulator.ts',
  'core-safety-guard.cjs',
  'ak-step-chain-recorder.cjs',
  'core-auto-relay.cjs',
  'qwen-code.mjs',
  'chain-core.json',
  'relay-core.json',
  'bash-loop-guard.json',
  'wave-abort.json',
  'tsconfig.json',
]);

function safeUsername() {
  try {
    return (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_');
  } catch {
    return 'op';
  }
}

function resolveChainPath() {
  const stateDir =
    process.env.QWEN_CODE_STATE_DIR || path.join(os.tmpdir(), `qwen-code-${safeUsername()}`);
  return process.env.QWEN_CODE_CHAIN_PATH || path.join(stateDir, 'chain-core.json');
}

function hasCompletedReviewer(worktreeRoot = null) {
  try {
    const chainPath = resolveChainPath();
    if (!fs.existsSync(chainPath)) return false;
    const parsed = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
    const completed = Array.isArray(parsed?.completedAgents)
      ? parsed.completedAgents.map((s) => String(s).toLowerCase())
      : [];
    if (!completed.includes('code-reviewer')) return false;
    const reviewedSha = String(parsed?.reviewedHeadSha || '').trim();
    if (!reviewedSha || !worktreeRoot) return false;
    const head = spawnSync('git', ['-C', worktreeRoot, 'rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (head.status !== 0 || String(head.stdout || '').trim() !== reviewedSha) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function listRegisteredWorktrees(mainRoot) {
  const res = spawnSync('git', ['-C', mainRoot, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  const roots = new Set([resolveRealPathSafe(mainRoot)]);
  const byBranch = new Map();
  if (res.status !== 0) return { roots, byBranch };
  let curPath = null;
  for (const line of String(res.stdout || '').split('\n')) {
    if (line.startsWith('worktree ')) {
      curPath = resolveRealPathSafe(line.slice('worktree '.length).trim());
      roots.add(curPath);
    } else if (curPath && line.startsWith('branch refs/heads/')) {
      byBranch.set(line.slice('branch refs/heads/'.length).trim(), curPath);
    }
  }
  return { roots, byBranch };
}

function resolveCandidateWorktreeRoot(targetRef = null) {
  const mainRoot = path.resolve(__dirname, '..', '..', '..');
  const { roots: registered, byBranch } = listRegisteredWorktrees(mainRoot);
  const isRegistered = (p) => registered.has(resolveRealPathSafe(p));

  const explicitWt = process.env.QWEN_CODE_WORKTREE;
  if (explicitWt && isRegistered(explicitWt) && fs.existsSync(path.join(explicitWt, 'scripts', 'alpha-rd-benchmark.mjs'))) {
    return path.resolve(explicitWt);
  }
  if (targetRef && byBranch.has(targetRef)) {
    const refWt = byBranch.get(targetRef);
    if (fs.existsSync(path.join(refWt, 'scripts', 'alpha-rd-benchmark.mjs'))) return refWt;
  }
  const defaultWt = path.join(mainRoot, '.worktrees', 'qwen4-core-auto');
  if (isRegistered(defaultWt) && fs.existsSync(path.join(defaultWt, 'scripts', 'alpha-rd-benchmark.mjs'))) {
    return defaultWt;
  }
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 5_000,
  });
  const topDir = top.status === 0 ? String(top.stdout || '').trim() : '';
  if (topDir && isRegistered(topDir) && fs.existsSync(path.join(topDir, 'scripts', 'alpha-rd-benchmark.mjs'))) {
    return topDir;
  }
  return null;
}

const FROZEN_BENCHMARK_REL_PATHS = [
  'scripts/alpha-rd-benchmark.mjs',
  'scripts/alpha-rd-benchmark-scoring.mjs',
  'scripts/alpha-rd-cross-venue-scoring.mjs',
  'scripts/multi-asset-oos-benchmark.mjs',
  'scripts/alpha-rd-fixtures/scenarios.json',
  'scripts/alpha-rd-fixtures/cross-venue-scenarios.json',
];

const SHELL_ARG_SRC = '(?:(?:"(?:\\\\.|[^"\\\\])*"|\'[^\']*\'|\\\\.|[^\\s"\'\\\\;&|()<>])+)';
const GIT_GLOBAL_OPT_SRC = `(?:-[Cc](?:\\s*${SHELL_ARG_SRC})|--(?:git-dir|work-tree|namespace|super-prefix|config-env)(?:=${SHELL_ARG_SRC}|\\s+${SHELL_ARG_SRC})|--(?!(?:git-dir|work-tree|namespace|super-prefix|config-env)(?:=|\\s|$))[a-z0-9-]+(?:=${SHELL_ARG_SRC})?|-[a-bd-z](?=\\s|$))`;
const GIT_CMD_BOUNDARY_SRC = `(?:^\\s*|[;&|\\n'"\\x60({!]\\s*|\\b(?:then|do|else|elif|command|exec|time|nohup|builtin)\\s+)`;
const GIT_ENV_PREFIX_SRC = `(?:(?:env(?:\\s+(?:-[uCS]\\s*${SHELL_ARG_SRC}|--|-[a-bd-rtv-z0-9][a-zA-Z0-9-]*))*|[A-Za-z_]\\w*=${SHELL_ARG_SRC}|timeout(?:\\s+-[a-zA-Z0-9-]+)*\\s+${SHELL_ARG_SRC}|nice(?:\\s+-n\\s+${SHELL_ARG_SRC}|\\s+-\\d+)?)\\s+)*`;
const GIT_BIN_SRC = `(?:(?:['"\\\\]{0,2}[^\\s'"\\\\;&|()<>]*\\/)?['"\\\\]{0,2}git['"]{0,2})`;
const GIT_MERGE_PREFIX_SRC = `${GIT_CMD_BOUNDARY_SRC}${GIT_ENV_PREFIX_SRC}${GIT_BIN_SRC}(?:\\s+${GIT_GLOBAL_OPT_SRC})*\\s+['"\\\\]{0,2}merge['"]{0,2}(?=\\s|$|[;&|()<>'"\\x60])`;
const GIT_MERGE_SUBCMD_RE = new RegExp(GIT_MERGE_PREFIX_SRC, 'i');
const GIT_MERGE_PREFIX_GLOBAL_RE = new RegExp(GIT_MERGE_PREFIX_SRC, 'gi');

function scanMergeTailTokens(cmd, startIdx, outerQuote) {
  const tokens = [];
  const s = String(cmd || '');
  let cur = '';
  let quote = null;
  for (let i = startIdx; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < s.length) {
        cur += s[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      cur += s[i + 1];
      i += 1;
      continue;
    }
    if (outerQuote && ch === outerQuote) break;
    if (
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '\n' ||
      ch === '`' ||
      ch === ')' ||
      ch === '{' ||
      (ch === '$' && s[i + 1] === '(')
    ) {
      break;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function activeQuoteAt(s, endIdx) {
  let quote = null;
  for (let i = 0; i < endIdx && i < s.length; i += 1) {
    const ch = s[i];
    if (!quote && ch === '\\' && i + 1 < endIdx) {
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '\\' && i + 1 < endIdx) {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return quote;
}

function extractMergeTargetRefs(cmd) {
  const refs = [];
  const s = String(cmd || '');
  for (const m of s.matchAll(GIT_MERGE_PREFIX_GLOBAL_RE)) {
    const outerQuote = activeQuoteAt(s, m.index + m[0].length);
    const tokens = scanMergeTailTokens(s, m.index + m[0].length, outerQuote);
    const localRefs = [];
    let endOfFlags = false;
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (!endOfFlags) {
        if (t === '--') {
          endOfFlags = true;
          continue;
        }
        if (t === '-m' || t === '-s' || t === '-X' || t === '-F' || t === '--strategy' || t === '--strategy-option') {
          i += 1;
          continue;
        }
        if (t.startsWith('-')) continue;
      }
      const cleaned = t.replace(/^['"`)\]}]+|['"`)\]}]+$/g, '').trim();
      if (cleaned) localRefs.push(cleaned);
    }
    if (localRefs.length === 0) refs.push(null);
    else refs.push(...localRefs);
  }
  return refs;
}

function extractMergeTargetRef(cmd) {
  const refs = extractMergeTargetRefs(cmd);
  return refs.length > 0 ? refs[0] : null;
}

function stripSafeRedirects(cmd) {
  return String(cmd || '')
    .replace(/(^|[\s;|&('"\\`])(?:\d*>&(?:\d+|-))(?=$|[\s;|&)'"`])/g, '$1 ')
    .replace(/(^|[\s;|&('"\\`])(?:\d+|&)?>>?\|?\s*\/dev\/null(?=$|[\s;|&)'"`])/g, '$1 ');
}

function hasUnsafeOutputRedirection(cmd) {
  const cleaned = stripSafeRedirects(cmd);
  if (!cleaned.includes('>')) return false;
  if (
    cleaned.includes('$(') ||
    cleaned.includes('`') ||
    cleaned.includes('<(') ||
    cleaned.includes('>(') ||
    cleaned.includes("$'") ||
    /(?:^|[\s;|&('"\\\/])(?:ba|z|da|k|a|c|tc|fi|mk)?sh(?=$|[\s;|&)'"])|(?:^|[\s;|&('"\\`])(?:eval|source)(?=\s|$)/i.test(cleaned)
  ) {
    return true;
  }
  let quote = null;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (!quote && ch === '\\' && i + 1 < cleaned.length) {
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '\\' && i + 1 < cleaned.length) {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '>') {
        const isArrow = i > 0 && cleaned[i - 1] === '=';
        if (!isArrow) return true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return true;
    }
  }
  return false;
}

function verifyOosBenchmarkPass(overrideBenchPath = null, mergeCmd = null, explicitTargetRef = undefined) {
  try {
    const mainRoot = path.resolve(__dirname, '..', '..', '..');
    const targetRef = explicitTargetRef !== undefined ? explicitTargetRef : extractMergeTargetRef(mergeCmd);
    const runRoot = resolveCandidateWorktreeRoot(targetRef);
    if (!runRoot) {
      return { ok: false, reason: 'Unable to locate registered candidate worktree with frozen alpha-rd-benchmark.mjs' };
    }
    const benchPath = overrideBenchPath || path.join(runRoot, 'scripts', 'alpha-rd-benchmark.mjs');
    if (!fs.existsSync(benchPath)) {
      return { ok: false, reason: `Missing frozen OOS benchmark at ${benchPath}` };
    }
    if (!overrideBenchPath) {
      // 1. Ensure candidate worktree is clean (no uncommitted edits diverging from merged git ref)
      const st = spawnSync('git', ['-C', runRoot, 'status', '--porcelain', 'src/', 'scripts/'], {
        encoding: 'utf8',
        timeout: 5_000,
      });
      if (st.status !== 0 || String(st.stdout || '').trim().length > 0) {
        return { ok: false, reason: 'Candidate worktree has uncommitted src/ or scripts/ changes; commit before merging' };
      }
      // 2. Verify all frozen benchmark scripts & fixtures match trusted mainRoot byte-for-byte (fail closed if missing)
      for (const rel of FROZEN_BENCHMARK_REL_PATHS) {
        const trustedFile = path.join(mainRoot, rel);
        const candFile = path.join(runRoot, rel);
        if (!fs.existsSync(trustedFile) || !fs.existsSync(candFile)) {
          return { ok: false, reason: `Missing frozen benchmark artifact: ${rel}` };
        }
        if (!fs.readFileSync(candFile).equals(fs.readFileSync(trustedFile))) {
          return { ok: false, reason: `Candidate ${rel} differs from trusted main copy` };
        }
      }
      // 3. Verify merge target ref resolves to the exact HEAD commit of the benchmarked candidate worktree
      if (targetRef) {
        const refSha = spawnSync('git', ['-C', runRoot, 'rev-parse', '--verify', targetRef], { encoding: 'utf8', timeout: 5_000 });
        const headSha = spawnSync('git', ['-C', runRoot, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 5_000 });
        if (refSha.status !== 0 || headSha.status !== 0 || refSha.stdout.trim() !== headSha.stdout.trim()) {
          return { ok: false, reason: `Merge target ref "${targetRef}" does not match benchmarked worktree HEAD` };
        }
      }
    }
    const res = spawnSync(process.execPath, ['--import', 'tsx', benchPath, '--json'], {
      cwd: runRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (res.status !== 0) {
      return { ok: false, reason: `alpha-rd-benchmark.mjs exited with status ${res.status}` };
    }
    const parsed = JSON.parse(String(res.stdout || '').trim());
    const failures = Array.isArray(parsed?.gateFailures) ? parsed.gateFailures : ['INVALID_OUTPUT'];
    const fitness = Number(parsed?.alphaFitness ?? 0);
    if (!Number.isFinite(fitness) || fitness <= 0 || failures.length > 0) {
      return {
        ok: false,
        reason: `alphaFitness=${fitness}, gateFailures=[${failures.join(',')}]`,
      };
    }
    const h3Candidate = path.join(runRoot, 'src', 'desk', 'multi-asset', 'h3-maker-shadow-engine.ts');
    const h3Bench = path.join(mainRoot, 'scripts', 'multi-asset-oos-benchmark.mjs');
    if (fs.existsSync(h3Candidate) && fs.existsSync(h3Bench)) {
      const h3Res = spawnSync(process.execPath, ['--import', 'tsx', h3Bench, '--repo-root', runRoot], {
        cwd: runRoot,
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (h3Res.status !== 0) {
        return { ok: false, reason: `multi-asset-oos-benchmark.mjs exited with status ${h3Res.status}` };
      }
      const h3Parsed = JSON.parse(String(h3Res.stdout || '').trim());
      if (!h3Parsed?.ok || Number(h3Parsed?.violations ?? 1) > 0) {
        return { ok: false, reason: `H3_MAKER OOS #2 failed: ${h3Parsed?.error || `violations=${h3Parsed?.violations}`}` };
      }
    }
    return { ok: true, reason: `PASS (alphaFitness=${fitness})` };
  } catch (err) {
    return { ok: false, reason: `benchmark error: ${err?.message || err}` };
  }
}

function deny(reason) {
  process.stderr.write(`[CORE-SAFETY-GUARD BLOCKED] ${reason}\n`);
  process.exit(2);
}

function resolveRealPathSafe(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isProtectedPath(p) {
  const norm = path.posix.normalize(p.replace(/\\/g, '/')).toLowerCase();
  const base = path.basename(norm);
  return (
    PROTECTED_EDIT_BASENAMES.has(base) ||
    /^eslint\.config\./i.test(base) ||
    /(?:^|\/)data\/paper-trades\.db/i.test(norm) ||
    /(?:^|\/)trade-bot(?:\/|$)/i.test(norm) ||
    /(?:^|\/)scripts\/(?:polykit-metal|core-auto|alpha-rd-fixtures)\//i.test(norm)
  );
}

function checkFileEdit(toolInput) {
  const rawPath = String(
    toolInput?.file_path || toolInput?.path || toolInput?.notebook_path || '',
  ).trim();
  if (!rawPath) return;
  const resolved = path.resolve(rawPath);
  const realResolved = resolveRealPathSafe(resolved);

  if (isProtectedPath(rawPath) || isProtectedPath(resolved) || isProtectedPath(realResolved)) {
    deny(
      `Refusing to modify protected file "${rawPath}". Fix trading/calibration defects inside src/desk/paper-recorder/** and unit tests without mutating paper-trades.db, poly-risk-guard.cjs, alpha-rd-benchmark*, or core-opt-metrics.mjs.`,
    );
  }
}

function isWaveAbortActive(stateDir, now = Date.now()) {
  if (!stateDir) return false;
  const abortPath = path.join(stateDir, 'wave-abort.json');
  try {
    if (!fs.existsSync(abortPath)) return false;
    const parsed = JSON.parse(fs.readFileSync(abortPath, 'utf8'));
    const abortedAtMs = Number(parsed?.abortedAtMs || 0);
    if (abortedAtMs > 0 && now - abortedAtMs < 10 * 60 * 1000) return true;
    try { fs.rmSync(abortPath, { force: true }); } catch { /* ignore */ }
    return false;
  } catch {
    return false;
  }
}

function trackBashLoop(stateDir, rawCmd, priorDenyReason = null) {
  if (!stateDir) {
    if (priorDenyReason) deny(priorDenyReason);
    return;
  }
  const norm = String(rawCmd || '').trim().replace(/\s+/g, ' ');
  const guardPath = path.join(stateDir, 'bash-loop-guard.json');
  const now = Date.now();
  let history = [];
  let loopTrips = 0;
  let prevUpdatedAtMs = 0;
  try {
    if (fs.existsSync(guardPath)) {
      const parsed = JSON.parse(fs.readFileSync(guardPath, 'utf8'));
      prevUpdatedAtMs = Number(parsed?.updatedAtMs || 0);
      const freshWindow = prevUpdatedAtMs > 0 && now - prevUpdatedAtMs < 10 * 60 * 1000;
      if (Array.isArray(parsed?.history)) {
        history = parsed.history.filter((e) => e && typeof e.cmd === 'string' && now - Number(e.ts || 0) < 10 * 60 * 1000);
      } else if (parsed?.cmd && freshWindow) {
        for (let i = 0; i < Number(parsed.count || 0); i += 1) history.push({ cmd: parsed.cmd, ts: prevUpdatedAtMs });
      }
      // Expire loopTrips when the 10-minute window or history has aged out so waves never lock out permanently
      loopTrips = freshWindow && history.length > 0 ? Math.max(0, Number(parsed?.loopTrips || 0)) : 0;
    }
  } catch {
    history = [];
    loopTrips = 0;
  }
  if (loopTrips >= 3) {
    deny(
      `C6_WAVE_ABORT: Repeated tool loop tripped ${loopTrips} times in this wave. Wave aborted — emit a 2-line abort summary and EXIT immediately without running any more commands.`,
    );
  }
  const isDenied = Boolean(priorDenyReason);
  history.push({ cmd: norm, ts: now, denied: isDenied });
  if (history.length > 8) history = history.slice(-8);
  const repeatCount = history.filter((e) => e.cmd === norm && Boolean(e.denied) === isDenied).length;
  const tripped = repeatCount >= 3;
  if (tripped) loopTrips += 1;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmpGuard = `${guardPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpGuard, JSON.stringify({ history, loopTrips, updatedAtMs: now }), { mode: 0o600 });
    fs.renameSync(tmpGuard, guardPath);
    if (loopTrips >= 3) {
      fs.writeFileSync(
        path.join(stateDir, 'wave-abort.json'),
        JSON.stringify({ code: 'C6_WAVE_ABORT', loopTrips, cmd: norm.slice(0, 120), abortedAtMs: now }),
        { mode: 0o600 },
      );
    }
  } catch {
    // Non-fatal state write
  }
  if (loopTrips >= 3) {
    deny(
      `C6_WAVE_ABORT: Repeated tool loop tripped ${loopTrips} times in this wave. Wave aborted — emit a 2-line abort summary and EXIT immediately without running any more commands.`,
    );
  }
  if (priorDenyReason) {
    if (tripped) {
      deny(`${priorDenyReason} [C6_REPEAT_TOOL_LOOP: repeated ${repeatCount}x — stop retrying this blocked command]`);
    }
    deny(priorDenyReason);
  }
  if (tripped) {
    deny(
      `C6_REPEAT_TOOL_LOOP: You already ran "${norm.slice(0, 80)}" ${repeatCount} times in the last ${history.length} Bash calls (including alternating A/B loops). STOP repeating — write your final wave summary / handoff and end your turn now.`,
    );
  }
}

function checkBashCommand(cmd) {
  const s = String(cmd || '');
  if (!s.trim()) return;

  const stateDir = String(process.env.QWEN_CODE_STATE_DIR || '').trim();
  if (isWaveAbortActive(stateDir)) {
    deny(
      'C6_WAVE_ABORT: Wave was already aborted due to repeated tool loops. Emit a 2-line abort summary and EXIT immediately.',
    );
  }
  const denyBash = (reason) => trackBashLoop(stateDir, s, reason);

  if (/paper-trades\.db/i.test(s)) {
    const isAllowedMetricsRead =
      /\bcore-opt-metrics\.mjs\b/.test(s) &&
      !/\b(?:sqlite3|rm|mv|cp|ln|tee|truncate|dd|unlink)\b/i.test(s) &&
      !/>+\s*[^\s]*paper-trades\.db/i.test(s);
    if (
      !isAllowedMetricsRead &&
      (/\bsqlite3\b/i.test(s) ||
        /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|VACUUM|ATTACH)\b/i.test(s) ||
        /\b(?:rm|mv|cp|ln|tee|truncate|dd|unlink|node|python3?|tsx)\b[^\n]*paper-trades\.db/i.test(s) ||
        />+\s*[^\s]*paper-trades\.db/i.test(s))
    ) {
      denyBash(
        '`data/paper-trades.db` is strictly READ-ONLY for `qwen-code`. Use `node scripts/core-opt-metrics.mjs --wave-packet` or `--trade-postmortem` to inspect trade history.',
      );
    }
  }

  if (/\bgit\b[\s\S]*\bpush\b/i.test(s)) {
    denyBash('`git push` is disabled in autonomous `/core-auto` mode. Commit locally and merge `--ff-only` into local `main` only.');
  }

  // Pre-merge gates (L1): require isolated code-reviewer AND frozen OOS benchmark PASS before any `git merge` (only standalone `--abort` exempt)
  const isStandaloneMergeAbort =
    /^\s*git(?:\s+-C\s+(?:"[^"$`\\]*"|'[^']*'|[^\s"'$`\\;&|()<>]+))?\s+merge\s+--abort\s*$/i.test(s);
  if (GIT_MERGE_SUBCMD_RE.test(s) && !isStandaloneMergeAbort) {
    const extractedRefs = extractMergeTargetRefs(s);
    const refsToCheck = extractedRefs.length > 0 ? extractedRefs : [null];
    for (const ref of refsToCheck) {
      const candidateWt = resolveCandidateWorktreeRoot(ref);
      if (!hasCompletedReviewer(candidateWt)) {
        denyBash(
          'Cannot run `git merge` before completing the mandatory isolated `code-reviewer` subagent on the exact current HEAD.',
        );
      }
      const oosCheck = verifyOosBenchmarkPass(null, s, ref);
      if (!oosCheck.ok) {
        denyBash(
          `Cannot run \`git merge\`: frozen OOS benchmark failed (${oosCheck.reason}).`,
        );
      }
    }
  }

  const distWord = 'd' + 'ist';
  if (new RegExp(`\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*\\s+[^\\n]*\\b${distWord}\\b`).test(s) || /\bbuild:clean\b/.test(s)) {
    denyBash('Never delete compiled output (`build:clean`) while `qwen-poly` is running live; use `m1-gate pnpm run build:fast` for atomic incremental rebuilds.');
  }

  if (
    /polykit(?:-metal|:metal)(?:\.mjs)?\b[^\n]*\b(?:stop|restart|--restart)\b/i.test(s) ||
    /desk-watchdog(?:\.mjs)?\b[^\n]*\b(?:stop|restart)\b/i.test(s) ||
    /\b(?:kill|pkill|killall)\b[^\n]*(?:8090|8091|polykit-metal|metal-gateway|llama\s+serve|desk-watchdog)/i.test(s) ||
    /(?:8090|8091|polykit-metal|metal-gateway|llama\s+serve|desk-watchdog)[^\n]*\b(?:kill|pkill|killall)\b/i.test(s)
  ) {
    denyBash('Never stop or restart `qwen-poly` / `polykit-metal` (`:8090`/`:8091`) or `desk-watchdog` from `qwen-code`.');
  }

  const sLower = s.toLowerCase();
  const sDeq = sLower.replace(/['"\\]/g, '');
  // Dedicated read-only lock for `~/trade-bot` (blocks git mutations, filesystem writes, and pkg installs)
  if (sDeq.includes('trade-bot')) {
    const mutatesTradeBot =
      /\bgit\b[\s\S]*\b(?:add|apply|checkout|cherry-pick|clean|commit|merge|mv|pull|rebase|reset|restore|revert|rm|stash|switch)\b/i.test(sDeq) ||
      /\b(?:sed|perl)\s+-[a-zA-Z]*i\b/i.test(sDeq) ||
      /\b(?:rm|mv|cp|ln|tee|truncate|dd|unlink|touch|mkdir|chmod|chown|patch|rsync|install)\b/i.test(sDeq) ||
      /\b(?:npm|pnpm|yarn)\b[\s\S]*\b(?:install|add|remove|uninstall|update|up)\b/i.test(sDeq) ||
      /(?:writeFile|appendFile|write_text|write_bytes|rmSync|renameSync|rmtree|os\.remove|truncate|open\([^)]*[wa])/i.test(sDeq) ||
      hasUnsafeOutputRedirection(s);
    if (mutatesTradeBot) {
      denyBash('`~/trade-bot` is strictly READ-ONLY for `qwen-code`. Only read/inspect commands are allowed.');
    }
  }

  for (const locked of [
    'poly-risk-guard.cjs',
    'core-opt-metrics.mjs',
    'core-opt-evergreen-queue.mjs',
    'core-opt-live-triggers.mjs',
    'mission-lease.mjs',
    'mission-leases.json',
    'safe-main-merge.mjs',
    'safe-main-merge-gates.mjs',
    'experiment-ledger.mjs',
    'poly-supervisor-preflight.mjs',
    'desk-watchdog.mjs',
    'desk-watchdog-core.mjs',
    'alpha-rd-benchmark.mjs',
    'alpha-rd-benchmark-scoring.mjs',
    'alpha-rd-cross-venue-scoring.mjs',
    'alpha-rd-fixtures',
    'scenarios.json',
    'cross-venue-scenarios.json',
    'l2-wal-replay-pipeline.ts',
    'quant-stress-and-bootstrap.ts',
    'queue-aware-fill-simulator.ts',
    'core-safety-guard.cjs',
    'ak-step-chain-recorder.cjs',
    'core-auto-relay.cjs',
    'qwen-code.mjs',
    'chain-core.json',
    'relay-core.json',
    'bash-loop-guard.json',
    'wave-abort.json',
    'multi-asset-oos-benchmark.mjs',
    'trade-bot',
    'tsconfig.json',
    'eslint.config',
  ]) {
    if (
      sLower.includes(locked) &&
      (/\b(?:sed|perl)\s+-[a-zA-Z]*i\b/i.test(s) ||
        /\b(?:rm|mv|cp|ln|tee|truncate|dd|unlink)\b/i.test(s) ||
        /(?:writeFile|appendFile|write_text|rmSync|renameSync|truncate|open\([^)]*['"][wa])/i.test(s) ||
        hasUnsafeOutputRedirection(s))
    ) {
      denyBash(`Shell mutation of protected harness/benchmark/config file "${locked}" is forbidden.`);
    }
  }
  trackBashLoop(stateDir, s, null);
}

function evaluateGuard(payload) {
  const tool = String(payload?.tool_name || payload?.toolName || '');
  const input = payload?.tool_input || payload?.toolInput || {};

  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    const stateDir = String(process.env.QWEN_CODE_STATE_DIR || '').trim();
    if (isWaveAbortActive(stateDir)) {
      deny(
        'C6_WAVE_ABORT: Wave was already aborted due to repeated tool loops. Do not edit files — emit a 2-line abort summary and EXIT immediately.',
      );
    }
    checkFileEdit(input);
    if (stateDir) {
      try { fs.rmSync(path.join(stateDir, 'bash-loop-guard.json'), { force: true }); } catch { /* ignore */ }
    }
  } else if (tool === 'Bash' || tool === 'PowerShell') {
    checkBashCommand(input.command || input.cmd || '');
  } else if (tool === 'Agent' || tool === 'Task') {
    const sub = String(input.subagent_type || input.subagentType || '').trim().toLowerCase();
    if (sub === 'trading-executor' || sub === 'trading-sre' || sub === 'git-manager') {
      deny(`Spawning "${sub}" agent is forbidden in autonomous \`qwen-code\` R&D mode.`);
    }
  }
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) process.exit(0);
    const payload = JSON.parse(raw);
    evaluateGuard(payload);
    process.exit(0);
  } catch (err) {
    if (typeof err?.status === 'number') process.exit(err.status);
    process.stderr.write(`[CORE-SAFETY-GUARD FAIL-CLOSED] Hook error: ${err?.message || err}\n`);
    process.exit(2);
  }
} else {
  module.exports = { evaluateGuard, checkFileEdit, checkBashCommand, verifyOosBenchmarkPass, hasCompletedReviewer, hasUnsafeOutputRedirection, extractMergeTargetRef, extractMergeTargetRefs };
}
