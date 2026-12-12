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

function isForcePushCommand(cmd) {
  if (!/\bgit\b[\s\S]*\bpush\b/i.test(cmd)) return false;
  if (/(?:--force\b(?!-with-lease)|(?:\s|^)-[a-zA-Z]*f[a-zA-Z]*\b)/i.test(cmd)) return true;
  // Detect `git push <remote> +<refspec>` (including quoted `+refspec`)
  const afterPush = cmd.split(/\bpush\b/i).slice(1).join(' ');
  return /(?:^|\s)['"]?\+[A-Za-z0-9_./:-]+/.test(afterPush);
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
