/**
 * fleet-sync.mjs — Hub-Pull Read-Only Multi-M1 Telemetry Synchronization (0% DB lock).
 *
 * Reads `~/.config/quantkit/fleet-nodes.json` (mode 0600), runs WAL-safe telemetry export
 * locally and on each remote SSH worker node, pulls snapshots via `rsync -az --delete` into
 * `~/.local/share/quantkit/fleet-telemetry/nodes/<nodeId>/`, and alerts via `qk-alert.mjs`
 * if any node fails to sync or exceeds the staleness threshold (60 minutes).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exportTelemetrySnapshot } from './qk-backup.mjs';
import { sendAlert } from './qk-alert.mjs';

export const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SSH_TARGET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/;
const SAFE_REMOTE_PATH_RE = /^[a-zA-Z0-9/_~][a-zA-Z0-9/_~.-]*$/;
const SAFE_LOCAL_KEY_RE = /^[^\s'"\\`]+$/;
const DEFAULT_STALE_MS = 60 * 60_000;

function isSafeRemotePath(p) {
  return typeof p === 'string' && SAFE_REMOTE_PATH_RE.test(p) && !p.startsWith('-') && !p.split('/').includes('..');
}

export function defaultFleetConfigPath(env = process.env) {
  const home = env.HOME || os.homedir();
  return env.QUANTKIT_FLEET_CONFIG || path.join(home, '.config', 'quantkit', 'fleet-nodes.json');
}

export function defaultFleetLakeDir(env = process.env) {
  const home = env.HOME || os.homedir();
  return env.QUANTKIT_FLEET_LAKE_DIR || path.join(home, '.local', 'share', 'quantkit', 'fleet-telemetry');
}

export function loadFleetConfig(configPath) {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, reason: 'missing', configPath: resolved, nodes: [] };
  }
  const stat = fs.statSync(resolved);
  const perm = stat.mode & 0o777;
  if ((perm & 0o077) !== 0) {
    return { ok: false, reason: 'insecure_permissions', configPath: resolved, nodes: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const rawNodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
    const nodes = rawNodes.filter((n) => n && typeof n.nodeId === 'string' && NODE_ID_RE.test(n.nodeId));
    return { ok: true, reason: 'ok', configPath: resolved, nodes };
  } catch {
    return { ok: false, reason: 'invalid_json', configPath: resolved, nodes: [] };
  }
}

export async function runFleetSync({
  repoRoot,
  configPath,
  lakeDir,
  staleThresholdMs = DEFAULT_STALE_MS,
  now = new Date(),
  env = process.env,
  execFileSyncImpl = execFileSync,
  sendAlertImpl = sendAlert,
} = {}) {
  const homeDir = env.HOME || os.homedir();
  const cfgPath = configPath || defaultFleetConfigPath(env);
  const targetLake = path.resolve(lakeDir || defaultFleetLakeDir(env));
  const nodesRoot = path.join(targetLake, 'nodes');
  fs.mkdirSync(nodesRoot, { recursive: true, mode: 0o700 });

  const loaded = loadFleetConfig(cfgPath);
  if (!loaded.ok && loaded.reason !== 'missing') {
    return {
      ok: false,
      reason: loaded.reason,
      configPath: loaded.configPath,
      syncedAt: now.toISOString(),
      lakeDir: targetLake,
      nodes: [],
      staleNodes: [],
    };
  }
  const nodes = loaded.ok && loaded.nodes.length > 0
    ? loaded.nodes
    : [{ nodeId: 'node1-local', transport: 'local', role: 'controller', repoRoot }];

  const sshKeyPath = path.join(homeDir, '.ssh', 'id_ed25519');
  const results = [];
  const staleNodes = [];

  for (const node of nodes) {
    const nodeDir = path.join(nodesRoot, node.nodeId);
    fs.mkdirSync(nodeDir, { recursive: true, mode: 0o700 });

    if (node.transport === 'local' || !node.sshTarget) {
      try {
        const exp = exportTelemetrySnapshot({
          repoRoot: node.repoRoot || repoRoot,
          homeDir,
          nodeId: node.nodeId,
          exportDir: nodeDir,
          now,
          env,
          execFileSyncImpl,
        });
        results.push({
          nodeId: node.nodeId,
          transport: 'local',
          ok: exp.ok,
          files: exp.manifest.files.length,
          gitHeadSha: exp.manifest.gitHeadSha,
          exportedAtMs: exp.manifest.exportedAtMs,
        });
      } catch (err) {
        results.push({
          nodeId: node.nodeId,
          transport: 'local',
          ok: false,
          reason: err instanceof Error ? err.message : 'local_export_failed',
        });
        staleNodes.push(node.nodeId);
      }
      continue;
    }

    if (!SSH_TARGET_RE.test(node.sshTarget)) {
      results.push({ nodeId: node.nodeId, transport: 'ssh', ok: false, reason: 'invalid_ssh_target' });
      staleNodes.push(node.nodeId);
      continue;
    }

    const remoteRepo = node.remoteRepoRoot || '~/projects/quantkit-algo-trader';
    const remoteNodeBin = node.remoteNodeBin || 'node';
    if (!isSafeRemotePath(remoteRepo) || !isSafeRemotePath(remoteNodeBin) || !SAFE_LOCAL_KEY_RE.test(sshKeyPath)) {
      results.push({ nodeId: node.nodeId, transport: 'ssh', ok: false, reason: 'invalid_remote_path' });
      staleNodes.push(node.nodeId);
      continue;
    }

    try {
      const remoteCmd = `${remoteNodeBin} --no-warnings ${remoteRepo}/scripts/quantkit/qk.mjs backup --export-telemetry --node-id ${node.nodeId} --json`;
      execFileSyncImpl(
        'ssh',
        ['-o', 'IdentitiesOnly=yes', '-i', sshKeyPath, '-o', 'BatchMode=yes', '--', node.sshTarget, remoteCmd],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
      );

      const rsh = `ssh -o IdentitiesOnly=yes -i ${sshKeyPath} -o BatchMode=yes`;
      execFileSyncImpl(
        'rsync',
        ['-az', '--delete', '-e', rsh, '--', `${node.sshTarget}:~/.local/share/quantkit/telemetry-export/latest/`, `${nodeDir}/`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
      );

      const manifestPath = path.join(nodeDir, 'manifest.json');
      const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
      const ageMs = manifest?.exportedAtMs ? Math.max(0, now.getTime() - Number(manifest.exportedAtMs)) : Number.POSITIVE_INFINITY;
      const fresh = ageMs <= staleThresholdMs;
      if (!fresh) staleNodes.push(node.nodeId);

      results.push({
        nodeId: node.nodeId,
        transport: 'ssh',
        ok: Boolean(manifest) && fresh,
        files: Array.isArray(manifest?.files) ? manifest.files.length : 0,
        gitHeadSha: manifest?.gitHeadSha || 'unknown',
        exportedAtMs: manifest?.exportedAtMs || null,
        ageMs: Number.isFinite(ageMs) ? ageMs : null,
      });
    } catch (err) {
      results.push({
        nodeId: node.nodeId,
        transport: 'ssh',
        ok: false,
        reason: err instanceof Error ? err.message : 'ssh_sync_failed',
      });
      staleNodes.push(node.nodeId);
    }
  }

  if (staleNodes.length > 0) {
    try {
      await sendAlertImpl({
        event: 'DAEMON_CRASH',
        message: `Fleet telemetry sync failed/stale for nodes: ${staleNodes.join(', ')}`,
        env,
        nowMs: now.getTime(),
      });
    } catch {
      // Best-effort alert dispatch
    }
  }

  return {
    ok: results.length > 0 && results.every((r) => r.ok),
    syncedAt: now.toISOString(),
    lakeDir: targetLake,
    nodes: results,
    staleNodes,
  };
}
