/**
 * qk-triage-dispatch.mjs — Closed-Loop Error-to-Agent Triage Dispatcher (<= 200 LOC).
 *
 * Routes verified P0 bugs (`agent:debugger`) and persistent stale M1 nodes (`agent:trading-sre`)
 * to `qk-alert.mjs` (6h dedup cooldown) and deduplicated GitHub Issues (<= 2/24h circuit breaker).
 * Blast-radius lock: NEVER removes KILL_ALL.flag, restarts daemons, or touches live flags.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sendAlert } from './qk-alert.mjs';

export const DEFAULT_TRIAGE_REPO = 'minhlongs/algo-trader';

// launchd plists do not inherit the login shell PATH (/opt/homebrew/bin is absent);
// resolve the gh binary by absolute path so `gh issue list` does not fail with ENOENT.
let cachedGhBin = null;
function resolveGhBin() {
  if (cachedGhBin) return cachedGhBin;
  const candidates = [
    process.env.GH_BIN,
    '/opt/homebrew/bin/gh',
    '/usr/local/bin/gh',
    'gh',
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      if (path.isAbsolute(bin)) {
        fs.accessSync(bin, fs.constants.X_OK);
      }
      execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 3000 });
      cachedGhBin = bin;
      return bin;
    } catch { /* try next */ }
  }
  return 'gh';
}

const DAY_MS = 24 * 3600 * 1000;
const COOLDOWN_6H_SEC = 6 * 3600;
const STALE_THRESHOLD_MS = 60 * 60 * 1000;

function defaultStateDir(env = process.env) {
  return env.QUANTKIT_STATE_DIR || path.join(env.HOME || os.homedir(), '.local', 'share', 'quantkit');
}

function readState(stateFile) {
  if (!fs.existsSync(stateFile)) return { dispatchedKeys: {}, issueTimestampsMs: [], staleStreaks: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return {
      dispatchedKeys: raw?.dispatchedKeys && typeof raw.dispatchedKeys === 'object' ? raw.dispatchedKeys : {},
      issueTimestampsMs: Array.isArray(raw?.issueTimestampsMs) ? raw.issueTimestampsMs.filter((t) => Number.isFinite(Number(t))) : [],
      staleStreaks: raw?.staleStreaks && typeof raw.staleStreaks === 'object' ? raw.staleStreaks : {},
    };
  } catch {
    return { dispatchedKeys: {}, issueTimestampsMs: [], staleStreaks: {} };
  }
}

function writeState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, stateFile);
}

function sanitize(text, maxLen = 200) {
  return String(text ?? '')
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]')
    .replace(/[`\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeKey(raw) {
  return sanitize(raw, 120).replace(/[^A-Za-z0-9:._/-]/g, '_') || 'unknown';
}

function isPositiveFiniteMs(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return false;
  const n = Number(v);
  return Number.isFinite(n) && n > 0;
}

function defaultCreateIssue({ title, body, labels, dedupKey, repo, execFileSyncImpl = execFileSync }) {
  const safeKey = sanitizeKey(dedupKey);
  const ghBin = resolveGhBin();
  const repoArgs = repo ? ['--repo', repo] : [];
  try {
    const existingRaw = execFileSyncImpl(
      ghBin,
      ['issue', 'list', ...repoArgs, '--state', 'open', '--search', `"${safeKey}" in:body`, '--json', 'number,url', '--limit', '1'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 },
    );
    const existing = JSON.parse(existingRaw || '[]');
    if (Array.isArray(existing) && existing.length > 0) {
      return { ok: true, created: false, reason: 'already_open', number: existing[0].number, url: existing[0].url || null };
    }
  } catch {
    return { ok: false, created: false, reason: 'gh_list_failed' };
  }
  try {
    const args = ['issue', 'create', ...repoArgs, '--title', title, '--body', body];
    for (const label of labels) args.push('--label', label);
    const out = execFileSyncImpl(ghBin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
    return { ok: true, created: true, url: String(out || '').trim() || null };
  } catch {
    return { ok: false, created: false, reason: 'gh_create_failed' };
  }
}

export async function dispatchFleetTriage({
  dossier,
  syncNodes = [],
  stateDir,
  nowMs = Date.now(),
  maxIssuesPer24h = 2,
  cooldownSec = COOLDOWN_6H_SEC,
  staleTicksRequired = 2,
  env = process.env,
  repo = env.QUANTKIT_TRIAGE_REPO || DEFAULT_TRIAGE_REPO,
  sendAlertImpl = sendAlert,
  createIssueImpl = null,
  execFileSyncImpl = execFileSync,
} = {}) {
  const dir = stateDir || defaultStateDir(env);
  const stateFile = path.join(dir, 'triage-dispatch-state.json');
  const state = readState(stateFile);
  state.issueTimestampsMs = state.issueTimestampsMs.filter((t) => nowMs - Number(t) < DAY_MS);
  for (const [k, ts] of Object.entries(state.dispatchedKeys)) {
    if (!Number.isFinite(Number(ts)) || nowMs - Number(ts) >= cooldownSec * 1000) delete state.dispatchedKeys[k];
  }

  const candidates = [];
  for (const b of Array.isArray(dossier?.fastTrackBugsP0) ? dossier.fastTrackBugsP0 : []) {
    if (!b || typeof b !== 'object') continue;
    const kit = sanitize(b.kit || 'unknown', 40);
    const node = sanitize(b.nodeId || 'unknown', 40);
    const ev = sanitize(b.eventType || 'BUG_P0', 60);
    const cause = sanitize(b.rootCauseTag || 'EXECUTION_BUG', 60);
    const inst = sanitize(b.instrument || 'unknown', 60);
    const dedupKey = sanitizeKey(b.dedupKey || `${kit}:${ev}:${inst}`);
    candidates.push({
      kind: 'BUG_P0',
      dedupKey,
      agent: 'debugger',
      labels: ['p0', 'auto-triage', 'agent:debugger'],
      title: sanitize(`[P0][debugger] ${kit}/${node}: ${ev} (${inst})`, 140),
      message: sanitize(`${kit}/${node} ${ev} (${cause}) dedup=${dedupKey}`, 300),
      body: `## Auto-Triage Incident (\`debugger\`)\n- **DedupKey:** \`${dedupKey}\`\n- **Kit/Node:** \`${kit}\` / \`${node}\`\n- **Event/Cause:** \`${ev}\` / \`${cause}\`\n- **Instrument:** \`${inst}\`\n- **Guardrail:** Fix in isolated branch + regression test only; NEVER remove \`KILL_ALL.flag\`.`,
    });
  }

  for (const n of Array.isArray(syncNodes) ? syncNodes : []) {
    if (!n || typeof n !== 'object' || !n.nodeId) continue;
    const node = sanitize(n.nodeId, 40);
    const isStale = !n.ok || (isPositiveFiniteMs(n.exportedAtMs) && nowMs - Number(n.exportedAtMs) >= STALE_THRESHOLD_MS);
    if (!isStale) { state.staleStreaks[node] = 0; continue; }
    const streak = Number(state.staleStreaks[node] || 0) + 1;
    state.staleStreaks[node] = streak;
    if (streak >= staleTicksRequired) {
      const dedupKey = sanitizeKey(`sre:stale-node:${node}`);
      const reason = sanitize(n.reason || 'stale', 80);
      candidates.push({
        kind: 'STALE_NODE',
        dedupKey,
        agent: 'trading-sre',
        labels: ['p0', 'auto-triage', 'agent:trading-sre'],
        title: sanitize(`[SRE][trading-sre] Stale M1 node ${node} (${streak} consecutive syncs)`, 140),
        message: sanitize(`Stale M1 node ${node} failed/stale for ${streak} consecutive syncs (reason=${reason})`, 300),
        body: `## Auto-Triage Incident (\`trading-sre\`)\n- **DedupKey:** \`${dedupKey}\`\n- **Node:** \`${node}\` (streak=${streak}, reason=\`${reason}\`)\n- **Guardrail:** Read-only diagnostics + log collection only; NEVER remove \`KILL_ALL.flag\` or restart live trading.`,
      });
    }
  }

  const ghEnabled = env.QK_TRIAGE_GH_ISSUES !== '0';
  const issueRunner = createIssueImpl || ((p) => defaultCreateIssue({ ...p, repo, execFileSyncImpl }));
  const alertsSent = [];
  const issuesCreated = [];
  const issuesFailed = [];
  let suppressedByCooldown = 0;
  let suppressedByCap = 0;
  let stormAlerted = false;

  for (const c of candidates) {
    const lastMs = Number(state.dispatchedKeys[c.dedupKey] || 0);
    if (lastMs > 0 && nowMs - lastMs < cooldownSec * 1000) { suppressedByCooldown += 1; continue; }
    const alertRes = await sendAlertImpl({
      event: c.kind === 'BUG_P0' ? 'BUG_P0' : 'DAEMON_CRASH',
      dedupKey: c.dedupKey,
      message: c.message,
      cooldownSec,
      stateDir: dir,
      env,
      nowMs,
    });
    if (alertRes?.ok && !alertRes.deduplicated) alertsSent.push({ dedupKey: c.dedupKey, agent: c.agent });

    let transientGhFailure = false;
    if (ghEnabled) {
      if (state.issueTimestampsMs.length >= maxIssuesPer24h) {
        suppressedByCap += 1;
        if (!stormAlerted) {
          stormAlerted = true;
          await sendAlertImpl({ event: 'BUG_P0', dedupKey: 'triage-storm-cap', message: `Auto-triage circuit breaker active (${state.issueTimestampsMs.length}/${maxIssuesPer24h} issues/24h). Human review required.`, cooldownSec, stateDir: dir, env, nowMs });
        }
      } else {
        const res = await issueRunner({ title: c.title, body: c.body, labels: c.labels, dedupKey: c.dedupKey });
        if (res?.created) {
          state.issueTimestampsMs.push(nowMs);
          issuesCreated.push({ dedupKey: c.dedupKey, agent: c.agent, url: res.url || null });
        } else if (res && res.ok === false) {
          transientGhFailure = true;
          issuesFailed.push({ dedupKey: c.dedupKey, agent: c.agent, reason: res.reason || 'gh_failed' });
        }
      }
    }
    if (!transientGhFailure) state.dispatchedKeys[c.dedupKey] = nowMs;
  }

  writeState(stateFile, state);
  return { ok: true, candidates: candidates.length, alertsSent, issuesCreated, issuesFailed, suppressedByCooldown, suppressedByCap, issuesLast24h: state.issueTimestampsMs.length, maxIssuesPer24h };
}
