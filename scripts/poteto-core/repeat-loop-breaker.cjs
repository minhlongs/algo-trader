#!/usr/bin/env node
'use strict';
/**
 * repeat-loop-breaker.cjs — Fleet-safe PreToolUse guard for Claude Code, Orca & Antigravity.
 *   1. Sliding-window (8 calls / 10m) repeat breaker: >=3x for mutating/test cmds, >=5x for read-only diagnostics.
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
  const raw = `${path.resolve(cwd || process.cwd())}|${sessionId || process.env.ORCA_PANE_KEY || `pid-${process.ppid || 0}`}`;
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
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U']),
  env: new Set(['-u', '-C', '-S']),
  exec: new Set(['-a']),
  timeout: new Set(['-s', '-k']),
  command: new Set(),
  nohup: new Set(),
  time: new Set(),
};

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
      if (valFlags.has(f) && i < tokens.length) i += 1;
    }
    if (base === 'timeout' && i < tokens.length) i += 1; // duration arg
  }
  return tokens.slice(i);
}

function isForcePushCommand(cmd, depth = 0) {
  if (depth > 3) return true; // Fail-closed on excessive shell nesting
  for (const seg of splitShellSegments(String(cmd || ''))) {
    const tokens = unwrapLeadingTokens(tokenizeArgs(seg));
    if (tokens.length === 0) continue;
    const base0 = tokens[0].replace(/^.*[/\\]/, '').toLowerCase();
    if (/^(?:sh|bash|zsh|dash|ksh)(?:\.exe)?$/.test(base0)) {
      const cIdx = tokens.findIndex((t, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
      if (cIdx > 0) {
        let next = cIdx + 1;
        while (next < tokens.length && (tokens[next] === '--' || tokens[next].startsWith('-'))) next += 1;
        if (next < tokens.length && isForcePushCommand(tokens[next], depth + 1)) return true;
      }
    } else if (/^(?:pwsh|powershell|cmd)(?:\.exe)?$/.test(base0)) {
      const cIdx = tokens.findIndex((t, i) => i > 0 && /^(?:-c|-command|\/c)$/i.test(t));
      if (cIdx > 0 && tokens[cIdx + 1] && isForcePushCommand(tokens.slice(cIdx + 1).join(' '), depth + 1)) return true;
    }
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

  if (isForcePushCommand(cmd)) {
    return {
      blocked: true,
      code: 'POTETO_FORCE_PUSH_BLOCKED',
      reason: 'Destructive git force-push (`--force`, `-f`, or `+refspec`) is blocked by global Poteto Trust-Gate.',
    };
  }

  const norm = cmd.replace(/\s+/g, ' ');
  const stateDir = getStateDir();
  const file = path.join(stateDir, `loop-${stateKeyFor(cwd, sessionId)}.json`);
  const now = Number(opts.nowMs || Date.now());
  let history = [];
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.history)) {
        history = parsed.history.filter((e) => e && typeof e.cmd === 'string' && now - Number(e.ts || 0) < WINDOW_MS);
      }
    }
  } catch {
    history = [];
  }

  history.push({ cmd: norm, ts: now });
  if (history.length > 8) history = history.slice(-8);
  const repeatCount = history.filter((e) => e.cmd === norm).length;
  try {
    writeAtomicJson(file, { history, updatedAtMs: now });
    pruneOldStateFiles(stateDir, now);
  } catch {
    // Non-fatal state write
  }

  const limit = READ_ONLY_CMD_RE.test(norm) ? 5 : 3;
  if (repeatCount >= limit) {
    return {
      blocked: true,
      code: 'POTETO_REPEAT_TOOL_LOOP',
      reason: `Ran identical command "${norm.slice(0, 80)}" ${repeatCount} times in last ${history.length} calls (limit=${limit}). Stop looping — inspect root cause or finish turn.`,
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
