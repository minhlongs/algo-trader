#!/usr/bin/env node
'use strict';

/**
 * ak-step-chain-recorder.cjs — Portable AgentKit step-chain receipt recorder for `qwen-code`.
 *
 * Records `Skill(...)`, `Agent(...)`, `SubagentStart`, `SubagentStop`, and `TodoWrite`/`TaskCreate`
 * receipts in `$QWEN_CODE_STATE_DIR/chain-core.json` so `core-auto-relay.cjs` can mechanically
 * verify genuine AgentKit (`ak-*`) skill usage and isolated `code-reviewer` completion.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function resolveCurrentHeadSha() {
  const cwd = process.env.QWEN_CODE_WORKTREE || process.cwd();
  try {
    const res = spawnSync('git', ['-C', cwd, 'rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    if (res.status === 0) return String(res.stdout || '').trim();
  } catch {
    // Ignore non-git contexts
  }
  return '';
}

function safeUsername() {
  try {
    return (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_');
  } catch {
    return 'op';
  }
}

function assertNotSymlink(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Symlink blocked: ${filePath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function defaultChainPath() {
  const stateDir =
    process.env.QWEN_CODE_STATE_DIR || path.join(os.tmpdir(), `qwen-code-${safeUsername()}`);
  return process.env.QWEN_CODE_CHAIN_PATH || path.join(stateDir, 'chain-core.json');
}

function emptyChain(sessionId) {
  const now = Date.now();
  return {
    sessionId: sessionId || 'unknown',
    startedAtMs: now,
    updatedAtMs: now,
    todoCalls: 0,
    skillsCalled: [],
    agentsSpawned: [],
    completedAgents: [],
    reviewedHeadSha: '',
    subagentsCompleted: 0,
  };
}

function readChainSafe(chainPath, sessionId) {
  try {
    if (!fs.existsSync(chainPath)) return emptyChain(sessionId);
    const parsed = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyChain(sessionId);
    if (sessionId && parsed.sessionId && parsed.sessionId !== sessionId) {
      return emptyChain(sessionId);
    }
    return {
      sessionId: sessionId || parsed.sessionId || 'unknown',
      startedAtMs: Number(parsed.startedAtMs) || Number(parsed.updatedAtMs) || Date.now(),
      updatedAtMs: Number(parsed.updatedAtMs) || Date.now(),
      todoCalls: Number(parsed.todoCalls) || 0,
      skillsCalled: Array.isArray(parsed.skillsCalled) ? parsed.skillsCalled.map(String) : [],
      agentsSpawned: Array.isArray(parsed.agentsSpawned)
        ? [...new Set(parsed.agentsSpawned.map((s) => String(s).trim().toLowerCase()).filter(Boolean))]
        : [],
      completedAgents: Array.isArray(parsed.completedAgents)
        ? [...new Set(parsed.completedAgents.map((s) => String(s).trim().toLowerCase()).filter(Boolean))]
        : [],
      reviewedHeadSha: String(parsed.reviewedHeadSha || '').trim(),
      subagentsCompleted: Number(parsed.subagentsCompleted) || 0,
    };
  } catch {
    return emptyChain(sessionId);
  }
}

function pushUnique(arr, val, normalizeLower = false) {
  let clean = String(val || '').trim();
  if (normalizeLower) clean = clean.toLowerCase();
  if (clean && !arr.includes(clean)) arr.push(clean);
}

function recordChainEvent(payload, opts = {}) {
  const chainPath = opts.chainPath || defaultChainPath();
  const event = String(payload?.hook_event_name || '');
  const sessionId = String(payload?.session_id || 'unknown');
  const chain = readChainSafe(chainPath, sessionId);
  const input = payload?.tool_input || payload?.toolInput || {};
  const tool = String(payload?.tool_name || payload?.toolName || '');

  if (event === 'SessionStart') {
    if (!fs.existsSync(chainPath) || chain.sessionId !== sessionId) {
      chain.startedAtMs = Date.now();
    }
  } else if (event === 'PostToolUse') {
    if (tool === 'TodoWrite' || tool === 'TaskCreate' || tool === 'TaskUpdate') {
      chain.todoCalls += 1;
    } else if (tool === 'Skill') {
      pushUnique(chain.skillsCalled, input.skill || input.name || 'unknown', true);
    } else if (tool === 'Agent' || tool === 'Task') {
      pushUnique(chain.agentsSpawned, input.subagent_type || input.subagentType || 'unknown', true);
    } else if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
      // Invalidate prior code-reviewer sign-off if files are edited again later in the same wave
      chain.completedAgents = chain.completedAgents.filter((a) => a !== 'code-reviewer');
      chain.reviewedHeadSha = '';
    } else if (tool === 'Bash' || tool === 'PowerShell') {
      const cmd = String(input.command || input.cmd || '');
      if (/\bgit\b[\s\S]*\b(?:commit|amend|cherry-pick|reset|rebase)\b/i.test(cmd)) {
        chain.completedAgents = chain.completedAgents.filter((a) => a !== 'code-reviewer');
        chain.reviewedHeadSha = '';
      }
    }
  } else if (event === 'SubagentStart') {
    if (payload?.agent_type) {
      pushUnique(chain.agentsSpawned, payload.agent_type, true);
    }
  } else if (event === 'SubagentStop') {
    chain.subagentsCompleted += 1;
    const stopType =
      payload?.agent_type || (chain.agentsSpawned.length > 0 ? chain.agentsSpawned[chain.agentsSpawned.length - 1] : '');
    if (stopType) {
      pushUnique(chain.agentsSpawned, stopType, true);
      pushUnique(chain.completedAgents, stopType, true);
      if (String(stopType).trim().toLowerCase() === 'code-reviewer') {
        chain.reviewedHeadSha = opts.headSha || resolveCurrentHeadSha();
      }
    }
  } else {
    return chain;
  }

  chain.updatedAtMs = Date.now();
  assertNotSymlink(path.dirname(chainPath));
  fs.mkdirSync(path.dirname(chainPath), { recursive: true, mode: 0o700 });
  assertNotSymlink(chainPath);
  const tmpPath = `${chainPath}.${process.pid}.tmp`;
  assertNotSymlink(tmpPath);
  fs.writeFileSync(tmpPath, `${JSON.stringify(chain, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, chainPath);
  return chain;
}

if (require.main === module) {
  let eventName = '';
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    eventName = String(payload?.hook_event_name || '');
    recordChainEvent(payload);
  } catch {
    // Non-blocking
  }
  if (eventName === 'PostToolUse') {
    process.stdout.write('{"continue":true}\n');
  }
  process.exit(0);
} else {
  module.exports = { recordChainEvent, readChainSafe, emptyChain };
}
