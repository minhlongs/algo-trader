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
import { defaultLicensePath, readAndVerifyLocalLicense } from './ed25519-license-runtime.mjs';
import { formatSyncAge } from './qk-tui-glossary.mjs';
import { readJsonCached, summarizeHfRecordsCached } from './qk-tui-live.mjs';

const KIT_ID_MAP = {
  polykit: 'poly',
  hyperforestkit: 'hyperforest',
  cashclawkit: 'cashclaw',
};

let cachedLicenseMeta = { path: null, mtimeMs: -1, size: -1, kits: ['poly', 'hyperforest', 'cashclaw'] };

function resolveEntitledKits(env) {
  try {
    const licPath = defaultLicensePath(env);
    let stat;
    try {
      stat = fs.statSync(licPath);
    } catch {
      return ['poly', 'hyperforest', 'cashclaw'];
    }
    if (cachedLicenseMeta.path === licPath && cachedLicenseMeta.mtimeMs === stat.mtimeMs && cachedLicenseMeta.size === stat.size) {
      return cachedLicenseMeta.kits;
    }
    const lic = readAndVerifyLocalLicense({ licensePath: licPath });
    const rawKits = Array.isArray(lic?.claims?.kits) ? lic.claims.kits : [];
    const mapped = rawKits.map((k) => KIT_ID_MAP[String(k).toLowerCase()]).filter(Boolean);
    const kits = mapped.length > 0 ? Array.from(new Set(mapped)) : ['poly', 'hyperforest', 'cashclaw'];
    cachedLicenseMeta = { path: licPath, mtimeMs: stat.mtimeMs, size: stat.size, kits };
    return kits;
  } catch {
    return ['poly', 'hyperforest', 'cashclaw'];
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
  const killPayload = killAllActive ? readJsonCached(killFlagPath) : null;

  const isLive =
    String(env.POLYKIT_EXECUTION_MODE || 'paper').trim().toLowerCase() === 'live' &&
    env.LIVE_TRADING_ENABLED === 'true';

  const dossierPath = path.join(lakeDir, 'dossiers', 'latest-research-dossier.json');
  const dossier = readJsonCached(dossierPath);
  const entitledKits = resolveEntitledKits(env);

  const fleetCfg = loadFleetConfig(defaultFleetConfigPath(env));
  const remoteTargets = fleetCfg.ok
    ? fleetCfg.nodes.filter((n) => n.transport === 'ssh' && n.sshTarget).map((n) => ({ nodeId: n.nodeId, sshTarget: n.sshTarget }))
    : [];

  const nodeSummaries = Array.isArray(dossier?.nodeSummaries) ? dossier.nodeSummaries : [];
  const p0Bugs = Array.isArray(dossier?.fastTrackBugsP0) ? dossier.fastTrackBugsP0 : [];

  const remoteCache = readJsonCached(path.join(lakeDir, 'remote-nodes-cache.json'));
  const remoteNodesRaw = Array.isArray(remoteCache?.nodes) ? remoteCache.nodes : [];

  const nodes = nodeSummaries.map((n) => {
    const age = formatSyncAge(n.exportedAtMs, nowMs, lang);
    const nodeBugs = p0Bugs.filter((b) => b.nodeId === n.nodeId).length;
    const safeNodeId = NODE_ID_RE.test(String(n.nodeId || '')) ? String(n.nodeId) : null;
    const nodeDir = safeNodeId ? path.join(lakeDir, 'nodes', safeNodeId) : null;
    const hfState = nodeDir ? readJsonCached(path.join(nodeDir, 'hf-shadow-state.json')) : null;
    const hfRecPath = nodeDir
      ? (fs.existsSync(path.join(nodeDir, 'hf-shadow-records.jsonl'))
          ? path.join(nodeDir, 'hf-shadow-records.jsonl')
          : path.join(nodeDir, 'hf-shadow-trades.jsonl'))
      : null;
    const hfRecSummary = hfRecPath ? summarizeHfRecordsCached(hfRecPath, 4) : { totalRecords: 0, closedRoundTrips: 0, emergencyUnwinds: 0 };
    const hfRoundTrips = hfRecSummary.closedRoundTrips;
    const ccTel = nodeDir ? readJsonCached(path.join(nodeDir, 'cc-binh-phap-telemetry.json')) : null;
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
      hfUnwindCount: hfRecSummary.emergencyUnwinds,
      hfRecordCount: hfRecSummary.totalRecords,
      hfOpenPairs: hfState?.open_pairs ? Object.keys(hfState.open_pairs).length : 0,
      ccDdPct: Number(ccTel?.mtmDdPct ?? 0),
    };
  });

  // Merge cloud-reported nodes from remote-nodes-cache.json (zero network calls in 1Hz loop)
  const knownIds = new Set(nodes.map((n) => n.nodeId));
  for (const rn of remoteNodesRaw) {
    if (!rn || typeof rn !== 'object' || !NODE_ID_RE.test(String(rn.nodeId || ''))) continue;
    if (knownIds.has(rn.nodeId)) continue;
    knownIds.add(rn.nodeId);
    const age = formatSyncAge(rn.reportedAtMs ?? rn.daemonUpdatedAtMs ?? null, nowMs, lang);
    nodes.push({
      nodeId: rn.nodeId,
      role: 'Cloud',
      gitHeadSha: String(rn.version || 'unknown').replace(/[^\x20-\x7e]/g, '').slice(0, 32) || 'unknown',
      exportedAtMs: rn.reportedAtMs ?? rn.daemonUpdatedAtMs ?? null,
      ageText: age.text,
      ageLevel: age.level,
      poly: { resolvedN: Number(rn.resolvedN ?? 0), wins: 0, realizedPnlUsd: Number(rn.realizedPnlUsd ?? 0), brier: rn.brier ?? null, avgClvBps: rn.avgClvBps ?? null },
      p0Count: Number(rn.p0Count ?? 0),
      hfCycles: 0,
      hfRoundTrips: 0,
      hfUnwindCount: 0,
      hfRecordCount: 0,
      hfOpenPairs: 0,
      ccDdPct: 0,
    });
  }

  const rawTotalPolyResolvedN = nodes.reduce((acc, n) => acc + (Number(n.poly?.resolvedN) || 0), 0);
  const rawTotalPolyPnlUsd = Number(nodes.reduce((acc, n) => acc + (Number(n.poly?.realizedPnlUsd) || 0), 0).toFixed(2));
  const rawWeightedBrier = weightedAverage(nodes, (n) => n.poly?.brier);
  const rawWeightedClvBps = weightedAverage(nodes, (n) => n.poly?.avgClvBps);
  const fleetPoly = dossier?.fleetPolySummary && typeof dossier.fleetPolySummary === 'object' ? dossier.fleetPolySummary : null;
  const totalPolyResolvedN = fleetPoly && Number.isFinite(Number(fleetPoly.uniqueResolvedN))
    ? Number(fleetPoly.uniqueResolvedN)
    : rawTotalPolyResolvedN;
  const totalPolyRawResolvedN = fleetPoly && Number.isFinite(Number(fleetPoly.rawResolvedN))
    ? Number(fleetPoly.rawResolvedN)
    : rawTotalPolyResolvedN;
  const totalPolyPnlUsd = fleetPoly && Number.isFinite(Number(fleetPoly.realizedPnlUsd))
    ? Number(fleetPoly.realizedPnlUsd)
    : rawTotalPolyPnlUsd;
  const weightedBrier = fleetPoly && fleetPoly.brier !== undefined ? fleetPoly.brier : rawWeightedBrier;
  const polyBrierN = fleetPoly && Number.isFinite(Number(fleetPoly.brierN)) ? Number(fleetPoly.brierN) : null;
  const weightedClvBps = fleetPoly && fleetPoly.avgClvBps !== undefined ? fleetPoly.avgClvBps : rawWeightedClvBps;
  const maxCcDdPct = nodes.reduce((mx, n) => Math.max(mx, n.ccDdPct || 0), 0);
  const totalHfOpen = nodes.reduce((acc, n) => acc + (n.hfOpenPairs || 0), 0);
  const totalHfRoundTrips = nodes.reduce((acc, n) => acc + (n.hfRoundTrips || 0), 0);
  const totalHfUnwinds = nodes.reduce((acc, n) => acc + (n.hfUnwindCount || 0), 0);
  const totalHfRecords = nodes.reduce((acc, n) => acc + (n.hfRecordCount || 0), 0);
  const hfUnwindPct = totalHfRecords > 0 ? Number(((totalHfUnwinds / totalHfRecords) * 100).toFixed(2)) : 0;
  const nearMisses = Array.isArray(dossier?.nearMissClusters) ? dossier.nearMissClusters : [];
  const maxNearMissEdge = nearMisses.reduce((mx, m) => Math.max(mx, Number(m.maxObservedEdgeBps) || 0), 0);

  const backup = findLatestBackupSummary(homeDir, env);
  const sopAuditPath = defaultSopAuditPath(env);
  const recentSopAudits = readRecentSopAudits(sopAuditPath, 10);

  const triageRaw = readJsonCached(path.join(qkStateDir, 'triage-dispatch-state.json')) || {};
  const dayMs = 24 * 3600 * 1000;
  const issueTs = Array.isArray(triageRaw.issueTimestampsMs)
    ? triageRaw.issueTimestampsMs.filter((t) => Number.isFinite(Number(t)) && nowMs - Number(t) < dayMs)
    : [];
  const triage = {
    activeDispatches: triageRaw.dispatchedKeys && typeof triageRaw.dispatchedKeys === 'object'
      ? Object.keys(triageRaw.dispatchedKeys).filter((k) => nowMs - Number(triageRaw.dispatchedKeys[k] || 0) < 6 * 3600 * 1000)
      : [],
    issues24h: issueTs.length,
    staleStreaks: triageRaw.staleStreaks && typeof triageRaw.staleStreaks === 'object' ? triageRaw.staleStreaks : {},
  };

  const kitsDir = env.QUANTKIT_KITS_DIR || (repoRoot ? path.join(repoRoot, 'scripts', 'quantkit', 'kits') : null);
  const kitManifests = [];
  if (kitsDir && fs.existsSync(kitsDir)) {
    try {
      for (const f of fs.readdirSync(kitsDir).filter((n) => n.endsWith('.kit.json')).sort()) {
        const m = readJsonCached(path.join(kitsDir, f));
        if (m && typeof m === 'object' && m.id) kitManifests.push(m);
      }
      kitManifests.sort((a, b) => String(a.localPlane?.priorityLane || 'z').localeCompare(String(b.localPlane?.priorityLane || 'z')) || String(a.id).localeCompare(String(b.id)));
    } catch { /* ignore */ }
  }

  return {
    nowMs,
    repoRoot,
    isLive,
    entitledKits,
    kitManifests,
    triage,
    killAllActive,
    killReason: killPayload?.reason || null,
    dossier,
    dossierPath,
    nodes,
    remoteTargets,
    poly: {
      resolvedN: totalPolyResolvedN,
      rawResolvedN: totalPolyRawResolvedN,
      realizedPnlUsd: totalPolyPnlUsd,
      brier: weightedBrier,
      brierN: polyBrierN,
      avgClvBps: weightedClvBps,
      p0Count: p0Bugs.filter((b) => b.kit === 'polykit').length,
    },
    hyperforest: {
      openPairs: totalHfOpen,
      roundTrips: totalHfRoundTrips,
      unwindCount: totalHfUnwinds,
      recordCount: totalHfRecords,
      unwindPct: hfUnwindPct,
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
