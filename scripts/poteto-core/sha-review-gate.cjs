#!/usr/bin/env node
'use strict';
/**
 * sha-review-gate.cjs — Global SHA-bound code-reviewer receipt recorder & fail-closed verifier.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function getStateDir() {
  return process.env.POTETO_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'poteto-core', 'state');
}

function resolveGitRoot(cwd) {
  const res = spawnSync('git', ['-C', cwd || process.cwd(), 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    timeout: 3000,
  });
  return res.status === 0 ? String(res.stdout || '').trim() : '';
}

function resolveHeadSha(repoRoot) {
  if (!repoRoot) return '';
  const res = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
    timeout: 3000,
  });
  return res.status === 0 ? String(res.stdout || '').trim() : '';
}

function reviewFileFor(repoRoot) {
  const real = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const hash = crypto.createHash('sha1').update(real).digest('hex').slice(0, 12);
  return path.join(getStateDir(), `review-${hash}.json`);
}

function writeReviewReceipt(repoRoot, reviewedHeadSha, agentType = 'code-reviewer') {
  if (!repoRoot) return null;
  const file = reviewFileFor(repoRoot);
  fs.mkdirSync(getStateDir(), { recursive: true, mode: 0o700 });
  const record = {
    repoRoot,
    reviewedHeadSha: String(reviewedHeadSha || '').trim(),
    agentType: String(agentType || '').toLowerCase(),
    updatedAtMs: Date.now(),
  };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return record;
}

function invalidateReviewReceipt(repoRoot) {
  if (!repoRoot) return;
  try {
    fs.rmSync(reviewFileFor(repoRoot), { force: true });
  } catch {
    // Ignore
  }
}

function verifyReviewedHead(repoRoot) {
  const root = resolveGitRoot(repoRoot) || repoRoot;
  if (!root) return { ok: false, code: 'NO_GIT_REPO', reason: 'Not inside a git repository.' };
  const headSha = resolveHeadSha(root);
  if (!headSha) return { ok: false, code: 'NO_HEAD_SHA', reason: 'Unable to resolve HEAD commit.' };
  const file = reviewFileFor(root);
  if (!fs.existsSync(file)) {
    return { ok: false, code: 'MISSING_REVIEWER', reason: `No code-reviewer receipt for ${root}.` };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const reviewed = String(parsed?.reviewedHeadSha || '').trim();
    if (!reviewed || reviewed !== headSha) {
      return {
        ok: false,
        code: 'REVIEW_SHA_MISMATCH',
        reason: `Reviewed SHA "${reviewed.slice(0, 8) || 'missing'}" !== HEAD "${headSha.slice(0, 8)}".`,
      };
    }
    return { ok: true, reviewedHeadSha: reviewed, headSha };
  } catch {
    return { ok: false, code: 'REVIEW_RECEIPT_CORRUPT', reason: 'Corrupt review receipt.' };
  }
}

function handleHookEvent(payload, opts = {}) {
  const event = String(payload?.hook_event_name || opts.event || '');
  const tool = String(payload?.tool_name || payload?.toolName || '');
  const input = payload?.tool_input || payload?.toolInput || payload?.args || {};
  const cwd = String(payload?.cwd || opts.cwd || process.cwd());
  const repoRoot = opts.repoRoot || resolveGitRoot(cwd);
  if (!repoRoot) return { action: 'noop' };

  if (event === 'SubagentStop') {
    const agentType = String(payload?.agent_type || payload?.subagent_type || '').trim().toLowerCase();
    if (agentType.includes('code-reviewer') || agentType === 'reviewer') {
      const sha = opts.headSha || resolveHeadSha(repoRoot);
      if (sha) return { action: 'recorded', receipt: writeReviewReceipt(repoRoot, sha, agentType) };
    }
    return { action: 'noop' };
  }

  if (/^(Edit|Write|MultiEdit|NotebookEdit|replace_file_content|write_to_file)$/i.test(tool)) {
    invalidateReviewReceipt(repoRoot);
    return { action: 'invalidated' };
  }
  if (/^(Bash|PowerShell|run_command|shell)$/i.test(tool)) {
    const cmd = String(input?.command || input?.cmd || input?.CommandLine || '');
    if (/\bgit\b[\s\S]*\b(?:commit|amend|cherry-pick|reset|rebase)\b/i.test(cmd)) {
      invalidateReviewReceipt(repoRoot);
      return { action: 'invalidated' };
    }
  }
  return { action: 'noop' };
}

if (require.main === module) {
  let eventName = '';
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (raw) {
      const payload = JSON.parse(raw);
      eventName = String(payload?.hook_event_name || '');
      handleHookEvent(payload);
    }
  } catch {
    // Non-blocking recorder; merge gate enforces fail-closed verification
  }
  if (eventName === 'PostToolUse') process.stdout.write('{"continue":true}\n');
  process.exit(0);
} else {
  module.exports = { handleHookEvent, verifyReviewedHead, writeReviewReceipt, invalidateReviewReceipt, reviewFileFor };
}
