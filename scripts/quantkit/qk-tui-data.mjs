/**
 * qk-tui-data.mjs — Read-Only, Non-Locking Telemetry Loader for `qk canvas`.
 *
 * Reads only snapshots from `~/.local/share/quantkit/fleet-telemetry/`, local flags
 * (`KILL_ALL.flag`, `pause.flag`), `fleet-nodes.json`, and `sop-audit.jsonl`.
 * NEVER locks live SQLite DBs and NEVER reads or exposes raw secrets/tokens/keys.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultFleetConfigPath, defaultFleetLakeDir, loadFleetConfig, NODE_ID_RE } from './fleet-sync.mjs';
import { formatSyncAge } from './qk-tui-glossary.mjs';

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function defaultSopAuditPath(env = process.env) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  return path.join(stateDir, 'sop-audit.jsonl');
}

export function readRecentSopAudits(auditPath, limit = 10) {
  if (!auditPath || !fs.existsSync(auditPath)) return [];
  try {
    const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function findLatestBackupSummary(homeDir, env = process.env) {
  const backupRoot = env.QUANTKIT_BACKUP_DIR || path.join(homeDir, '.local', 'share', 'quantkit', 'backups');
  if (!fs.existsSync(backupRoot)) return { latestDir: null, count: 0 };
  try {
    const dirs = fs
      .readdirSync(backupRoot)
      .filter((d) => /^\d{8}-\d{6}$/.test(d))
      .sort();
    return { latestDir: dirs.length > 0 ? dirs[dirs.length - 1] : null, count: dirs.length };
  } catch {
    return { latestDir: null, count: 0 };
  }
}

function countJsonlClosedRoundTrips(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    let count = 0;
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        const ev = String(row.event || row.event_type || row.status || '').toUpperCase();
        const rawPnl = row.net_pnl_usd ?? row.pnl_usd;
        const hasFinitePnl =
          rawPnl !== null &&
          rawPnl !== undefined &&
          rawPnl !== '' &&
          typeof rawPnl !== 'boolean' &&
          Number.isFinite(Number(rawPnl));
        if (ev.includes('CLOSE') || ev.includes('EXIT') || hasFinitePnl) {
          count += 1;
        }
      } catch {
        // skip malformed line
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function weightedAverage(nodes, getVal) {
  let num = 0;
  let den = 0;
  for (const n of nodes) {
    const w = Number(n.poly?.resolvedN) || 0;
    const raw = getVal(n);
    if (w > 0 && raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) {
      num += Number(raw) * w;
      den += w;
    }
  }
  return den > 0 ? Number((num / den).toFixed(4)) : null;
}

export function loadCanvasState({
  repoRoot,
  env = process.env,
  nowMs = Date.now(),
  lang = 'vi',
  cachedDoctor = null,
  cachedSecrets = null,
} = {}) {
  const homeDir = env.HOME || os.homedir();
  const qkStateDir = env.QUANTKIT_STATE_DIR || path.join(homeDir, '.local', 'share', 'quantkit');
  const lakeDir = defaultFleetLakeDir(env);
  const killFlagPath = env.QUANTKIT_KILL_ALL_FLAG || path.join(qkStateDir, 'KILL_ALL.flag');
  const killAllActive = fs.existsSync(killFlagPath);
  const killPayload = killAllActive ? readJsonSafe(killFlagPath) : null;

  const isLive =
    String(env.POLYKIT_EXECUTION_MODE || 'paper').trim().toLowerCase() === 'live' &&
    env.LIVE_TRADING_ENABLED === 'true';

  const dossierPath = path.join(lakeDir, 'dossiers', 'latest-research-dossier.json');
  const dossier = readJsonSafe(dossierPath);

  const fleetCfg = loadFleetConfig(defaultFleetConfigPath(env));
  const remoteTargets = fleetCfg.ok
    ? fleetCfg.nodes.filter((n) => n.transport === 'ssh' && n.sshTarget).map((n) => ({ nodeId: n.nodeId, sshTarget: n.sshTarget }))
    : [];

  const nodeSummaries = Array.isArray(dossier?.nodeSummaries) ? dossier.nodeSummaries : [];
  const p0Bugs = Array.isArray(dossier?.fastTrackBugsP0) ? dossier.fastTrackBugsP0 : [];

  const nodes = nodeSummaries.map((n) => {
    const age = formatSyncAge(n.exportedAtMs, nowMs, lang);
    const nodeBugs = p0Bugs.filter((b) => b.nodeId === n.nodeId).length;
    const safeNodeId = NODE_ID_RE.test(String(n.nodeId || '')) ? String(n.nodeId) : null;
    const nodeDir = safeNodeId ? path.join(lakeDir, 'nodes', safeNodeId) : null;
    const hfState = nodeDir ? readJsonSafe(path.join(nodeDir, 'hf-shadow-state.json')) : null;
    const hfRoundTrips = nodeDir ? countJsonlClosedRoundTrips(path.join(nodeDir, 'hf-shadow-trades.jsonl')) : 0;
    const ccTel = nodeDir ? readJsonSafe(path.join(nodeDir, 'cc-binh-phap-telemetry.json')) : null;
    return {
      nodeId: safeNodeId || 'invalid-node',
      role: safeNodeId === 'node1-local' ? 'Controller' : 'Worker',
      gitHeadSha: n.gitHeadSha || 'unknown',
      exportedAtMs: n.exportedAtMs || null,
      ageText: age.text,
      ageLevel: age.level,
      poly: n.poly || { resolvedN: 0, wins: 0, realizedPnlUsd: 0, brier: null, avgClvBps: null },
      p0Count: nodeBugs,
      hfCycles: hfState?.cycles ?? 0,
      hfRoundTrips,
      hfOpenPairs: hfState?.open_pairs ? Object.keys(hfState.open_pairs).length : 0,
      ccDdPct: Number(ccTel?.mtmDdPct ?? 0),
    };
  });

  const totalPolyResolvedN = nodes.reduce((acc, n) => acc + (Number(n.poly?.resolvedN) || 0), 0);
  const totalPolyPnlUsd = Number(nodes.reduce((acc, n) => acc + (Number(n.poly?.realizedPnlUsd) || 0), 0).toFixed(2));
  const weightedBrier = weightedAverage(nodes, (n) => n.poly?.brier);
  const weightedClvBps = weightedAverage(nodes, (n) => n.poly?.avgClvBps);
  const maxCcDdPct = nodes.reduce((mx, n) => Math.max(mx, n.ccDdPct || 0), 0);
  const totalHfOpen = nodes.reduce((acc, n) => acc + (n.hfOpenPairs || 0), 0);
  const totalHfRoundTrips = nodes.reduce((acc, n) => acc + (n.hfRoundTrips || 0), 0);
  const nearMisses = Array.isArray(dossier?.nearMissClusters) ? dossier.nearMissClusters : [];
  const maxNearMissEdge = nearMisses.reduce((mx, m) => Math.max(mx, Number(m.maxObservedEdgeBps) || 0), 0);

  const backup = findLatestBackupSummary(homeDir, env);
  const sopAuditPath = defaultSopAuditPath(env);
  const recentSopAudits = readRecentSopAudits(sopAuditPath, 10);

  return {
    nowMs,
    repoRoot,
    isLive,
    killAllActive,
    killReason: killPayload?.reason || null,
    dossier,
    dossierPath,
    nodes,
    remoteTargets,
    poly: {
      resolvedN: totalPolyResolvedN,
      realizedPnlUsd: totalPolyPnlUsd,
      brier: weightedBrier,
      avgClvBps: weightedClvBps,
      p0Count: p0Bugs.filter((b) => b.kit === 'polykit').length,
    },
    hyperforest: {
      openPairs: totalHfOpen,
      roundTrips: totalHfRoundTrips,
      nearMissCount: nearMisses.length,
      maxNearMissEdgeBps: Number(maxNearMissEdge.toFixed(2)),
      p0Count: p0Bugs.filter((b) => b.kit === 'hyperforestkit').length,
    },
    cashclaw: {
      frozenPaperLab: true,
      maxDdPct: Number(maxCcDdPct.toFixed(2)),
    },
    doctor: cachedDoctor,
    secrets: cachedSecrets,
    backup,
    sopAuditPath,
    recentSopAudits,
  };
}
