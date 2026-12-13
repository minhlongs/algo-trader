#!/usr/bin/env node
'use strict';
/**
 * repeat-loop-breaker.cjs — Fleet-safe PreToolUse guard for Claude Code, Orca & Antigravity.
 *   1. Sliding-window (17 calls / 10m) repeat breaker: >=3x for mutating/test cmds, >=5x for read-only diagnostics.
 *   2. Blocks destructive force-push (`git -C ... push --force`, `-f`, or `+refspec`).
 *   3. Atomic state writes (tmp + rename), opportunistic 24h GC, fail-closed (exit 2) on malformed JSON.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WINDOW_MS = 10 * 60 * 1000;
const GC_AGE_MS = 24 * 60 * 60 * 1000;
const READ_ONLY_CMD_RE = /^(?:git(?:\s+-\S+(?:\s+\S+)?)*\s+(?:status|diff|log|show|branch|rev-parse)\b|ls\b|pwd\b|cat\b|head\b|tail\b|wc\b)/i;

function getStateDir() {
  return process.env.POTETO_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'poteto-core', 'state');
}

function stateKeyFor(cwd, sessionId) {
  const sid = String(sessionId || '').trim();
  const raw = sid ? `sid:${sid}` : `${path.resolve(cwd || process.cwd())}|${process.env.ORCA_PANE_KEY || `pid-${process.ppid || 0}`}`;
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

function writeAtomicJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function pruneOldStateFiles(stateDir, now) {
  try {
    const entries = fs.readdirSync(stateDir);
    if (entries.length < 32) return;
    for (const name of entries) {
      if (!name.startsWith('loop-') || !name.endsWith('.json')) continue;
      const full = path.join(stateDir, name);
      try {
        if (now - fs.statSync(full).mtimeMs > GC_AGE_MS) fs.rmSync(full, { force: true });
      } catch {
        // Ignore race
      }
    }
  } catch {
    // Non-fatal GC
  }
}

function splitShellSegments(cmd) {
  const segs = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === '\\' && quote !== '\'' && cmd[i + 1] === '\n') { i += 1; continue; }
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
      if (ch === quote) quote = '';
      cur += ch;
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[++i];
    } else if (/[;|&()\n`]/.test(ch)) {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

function tokenizeArgs(cmd) {
  const tokens = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === '\\' && quote !== '\'' && cmd[i + 1] === '\n') { i += 1; continue; }
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length && /["\\$`]/.test(cmd[i + 1])) { cur += cmd[++i]; continue; }
      if (ch === quote) { quote = ''; continue; }
      cur += ch;
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '\\' && i + 1 < cmd.length) {
      // Preserve literal backslash only inside Windows drive paths (e.g. C:\Program Files\...)
      if (/^[A-Za-z]:/.test(cur)) cur += ch;
      else cur += cmd[++i];
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const WRAPPER_VALUE_FLAGS = {
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '--user', '--group', '--chdir']),
  env: new Set(['-u', '-C', '--unset', '--chdir']),
  exec: new Set(['-a']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  command: new Set(),
  nohup: new Set(),
  time: new Set(),
};

function consumesNextToken(flag, valFlags) {
  if (flag.includes('=')) return false;
  if (valFlags.has(flag)) return true;
  if (!/^-[a-zA-Z]{2,}$/.test(flag)) return false;
  for (let k = 1; k < flag.length; k += 1) {
    if (valFlags.has(`-${flag[k]}`)) return k === flag.length - 1;
  }
  return false;
}

function unwrapLeadingTokens(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i += 1; continue; }
    const base = t.replace(/^.*[/\\]/, '').toLowerCase();
    const valFlags = WRAPPER_VALUE_FLAGS[base];
    if (!valFlags) break;
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const f = tokens[i];
      i += 1;
      if (f === '--') break;
      if (consumesNextToken(f, valFlags) && i < tokens.length) i += 1;
    }
    if (base === 'timeout' && i < tokens.length) i += 1;
  }
  return tokens.slice(i);
}

function isForcePushCommand(cmd, depth = 0) {
  if (depth > 3) return true; // Fail-closed on excessive shell nesting
  for (const seg of splitShellSegments(String(cmd || ''))) {
    const rawTokens = tokenizeArgs(seg);
    if (rawTokens.length === 0) continue;

    // Recursively inspect `env -S/-iS/--split-string` and any nested shell `-c` anywhere in segment
    for (let idx = 0; idx < rawTokens.length; idx += 1) {
      const tok = rawTokens[idx];
      const base = tok.replace(/^.*[/\\]/, '').toLowerCase();
      if (base === 'env') {
        for (let j = idx + 1; j < rawTokens.length; j += 1) {
          const f = rawTokens[j];
          if (f === '--') break;
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(f)) continue;
          if (!f.startsWith('-')) break;
          if (consumesNextToken(f, WRAPPER_VALUE_FLAGS.env)) {
            j += 1;
            continue;
          }
          if (f === '--split-string') {
            if (rawTokens[j + 1] && isForcePushCommand(rawTokens[j + 1], depth + 1)) return true;
            j += 1;
          } else if (f.startsWith('--split-string=')) {
            if (isForcePushCommand(f.slice('--split-string='.length), depth + 1)) return true;
          } else {
            const m = f.match(/^-[a-zA-Z]*S(.*)$/);
            if (m) {
              const payload = m[1] || rawTokens[j + 1] || '';
              if (payload && isForcePushCommand(payload, depth + 1)) return true;
              if (!m[1]) j += 1;
            }
          }
        }
      } else if (/^(?:sh|bash|zsh|dash|ksh)(?:\.exe)?$/.test(base)) {
        const cIdx = rawTokens.findIndex((t, k) => k > idx && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
        if (cIdx > idx) {
          let next = cIdx + 1;
          while (next < rawTokens.length && (rawTokens[next] === '--' || rawTokens[next].startsWith('-'))) next += 1;
          if (next < rawTokens.length && isForcePushCommand(rawTokens[next], depth + 1)) return true;
        }
      } else if (/^(?:pwsh|powershell|cmd)(?:\.exe)?$/.test(base)) {
        const cIdx = rawTokens.findIndex((t, k) => k > idx && /^(?:-c|-command|\/c)$/i.test(t));
        if (cIdx > idx && rawTokens[cIdx + 1] && isForcePushCommand(rawTokens.slice(cIdx + 1).join(' '), depth + 1)) return true;
      }
    }

    const tokens = unwrapLeadingTokens(rawTokens);
    const gitIdx = tokens.findIndex((t) => {
      const b = t.replace(/^.*[/\\]/, '').toLowerCase();
      return b === 'git' || b === 'git.exe';
    });
    if (gitIdx < 0) continue;
    const pushIdx = tokens.findIndex((t, i) => i > gitIdx && t.toLowerCase() === 'push');
    if (pushIdx < 0) continue;
    for (let i = pushIdx + 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === '--force' || t === '--force-if-includes') return true;
      if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(t)) return true;
      if (t.startsWith('+') && t.length > 1) return true;
    }
  }
  return false;
}

function resetLoopState(cwd, sessionId) {
  try {
    fs.rmSync(path.join(getStateDir(), `loop-${stateKeyFor(cwd, sessionId)}.json`), { force: true });
  } catch {
    // Ignore
  }
}

function evaluatePreTool(payload, opts = {}) {
  const tool = String(payload?.tool_name || payload?.toolName || '').trim();
  const input = payload?.tool_input || payload?.toolInput || payload?.args || {};
  const cwd = String(payload?.cwd || opts.cwd || process.cwd());
  const sessionId = String(payload?.session_id || payload?.sessionId || opts.sessionId || '');

  if (/^(Edit|Write|MultiEdit|NotebookEdit|replace_file_content|write_to_file)$/i.test(tool)) {
    resetLoopState(cwd, sessionId);
    return { blocked: false };
  }
  if (!/^(Bash|PowerShell|run_command|shell)$/i.test(tool)) return { blocked: false };

  const cmd = String(input?.command || input?.cmd || input?.CommandLine || '').trim();
  if (!cmd) return { blocked: false };

  const norm = cmd.replace(/\s+/g, ' ');
  const stateDir = getStateDir();
  const file = path.join(stateDir, `loop-${stateKeyFor(cwd, sessionId)}.json`);
  const now = Number(opts.nowMs || Date.now());
  const HARD_STOP_CONSECUTIVE = Math.max(3, Number(process.env.POTETO_HARD_STOP_BLOCKS || 5) || 5);
  const HARD_STOP_TOTAL = Math.max(HARD_STOP_CONSECUTIVE + 3, Number(process.env.POTETO_HARD_STOP_TOTAL_BLOCKS || 8) || 8);
  let history = [];
  let consecutiveBlocked = 0;
  let totalBlocked = 0;
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.history)) {
        history = parsed.history.filter((e) => e && typeof e.cmd === 'string' && now - Number(e.ts || 0) < WINDOW_MS);
      }
      if (now - Number(parsed?.updatedAtMs || 0) < WINDOW_MS) {
        if (Number.isFinite(Number(parsed?.consecutiveBlocked))) {
          consecutiveBlocked = Math.max(0, Math.floor(Number(parsed.consecutiveBlocked)));
        }
        if (Number.isFinite(Number(parsed?.totalBlocked))) {
          totalBlocked = Math.max(0, Math.floor(Number(parsed.totalBlocked)));
        }
      }
    }
  } catch {
    history = [];
    consecutiveBlocked = 0;
    totalBlocked = 0;
  }

  if (isForcePushCommand(cmd)) {
    const nextConsecutive = consecutiveBlocked + 1;
    const nextTotal = totalBlocked + 1;
    const hardStop = nextConsecutive >= HARD_STOP_CONSECUTIVE || nextTotal >= HARD_STOP_TOTAL;
    try {
      writeAtomicJson(file, {
        history: hardStop ? [] : history,
        consecutiveBlocked: hardStop ? 0 : nextConsecutive,
        totalBlocked: hardStop ? 0 : nextTotal,
        updatedAtMs: now,
      });
    } catch {
      // Non-fatal state write
    }
    return {
      blocked: true,
      hardStop,
      consecutiveBlocked: nextConsecutive,
      code: 'POTETO_FORCE_PUSH_BLOCKED',
      reason: 'Destructive git force-push (`--force`, `-f`, or `+refspec`) is blocked by global Poteto Trust-Gate.',
    };
  }

  history.push({ cmd: norm, ts: now });
  // 17-call window catches both 3-command and 4-command cyclic loops (including read-only limit=5)
  if (history.length > 17) history = history.slice(-17);
  const repeatCount = history.filter((e) => e.cmd === norm).length;
  const limit = READ_ONLY_CMD_RE.test(norm) ? 5 : 3;
  const isRepeatBlocked = repeatCount >= limit;
  // Gentle decay (-1 instead of instant 0) prevents 1 benign `pwd`/`ls` from resetting a wedged loop
  const nextConsecutive = isRepeatBlocked ? consecutiveBlocked + 1 : Math.max(0, consecutiveBlocked - 1);
  const nextTotal = isRepeatBlocked ? totalBlocked + 1 : totalBlocked;
  const hardStop = isRepeatBlocked && (nextConsecutive >= HARD_STOP_CONSECUTIVE || nextTotal >= HARD_STOP_TOTAL);

  try {
    // Reset counters once hard-stop fires so a future resumed turn starts fresh
    writeAtomicJson(file, {
      history: hardStop ? [] : history,
      consecutiveBlocked: hardStop ? 0 : nextConsecutive,
      totalBlocked: hardStop ? 0 : nextTotal,
      updatedAtMs: now,
    });
    pruneOldStateFiles(stateDir, now);
  } catch {
    // Non-fatal state write
  }

  if (isRepeatBlocked) {
    return {
      blocked: true,
      hardStop,
      consecutiveBlocked: nextConsecutive,
      totalBlocked: nextTotal,
      code: 'POTETO_REPEAT_TOOL_LOOP',
      reason: hardStop
        ? `Hard-stopping wedged command loop "${norm.slice(0, 80)}" after ${nextConsecutive} consecutive / ${nextTotal} total blocked attempts to protect GPU.`
        : `Ran identical command "${norm.slice(0, 80)}" ${repeatCount} times in last ${history.length} calls (limit=${limit}, blocked=${nextConsecutive}/${HARD_STOP_CONSECUTIVE}, total=${nextTotal}/${HARD_STOP_TOTAL}). Stop looping — switch command or finish turn.`,
    };
  }
  return { blocked: false };
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) process.exit(0);
    const payload = JSON.parse(raw);
    const res = evaluatePreTool(payload);
    if (res.blocked) {
      if (res.hardStop) {
        const msg = `[POTETO-GUARD ${res.code}_HARD_STOP] ${res.reason}`;
        process.stdout.write(JSON.stringify({
          continue: false,
          stopReason: msg,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: msg,
          },
        }) + '\n');
        process.exit(0);
      }
      process.stderr.write(`[POTETO-GUARD ${res.code}] ${res.reason}\n`);
      process.exit(2);
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(`[POTETO-GUARD FAIL-CLOSED] ${err?.message || err}\n`);
    process.exit(2);
  }
} else {
  module.exports = { evaluatePreTool, resetLoopState, stateKeyFor, isForcePushCommand };
}
