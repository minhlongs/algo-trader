/**
 * qk-tui-kit-data.mjs — Read-Only JSON/JSONL Detail Loader for the 3 Sub-Kit Canvases.
 *
 * Strictly read-only: NEVER opens or locks live SQLite DBs and NEVER reads raw secrets.
 * Falls back cleanly to defaults when local files or telemetry snapshots are absent.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultFleetLakeDir, NODE_ID_RE } from './fleet-sync.mjs';
import { formatSyncAge } from './qk-tui-glossary.mjs';

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function firstExistingJson(paths) {
  for (const p of paths) {
    const data = readJsonSafe(p);
    if (data !== null) return { path: p, data };
  }
  return { path: null, data: null };
}

function resolvePrimaryNodeDir(lakeDir, baseState) {
  const firstId = baseState?.nodes?.[0]?.nodeId;
  const candidate = firstId && NODE_ID_RE.test(firstId) ? firstId : 'node1-local';
  const dir = path.join(lakeDir, 'nodes', candidate);
  if (fs.existsSync(dir)) return dir;
  const nodesRoot = path.join(lakeDir, 'nodes');
  try {
    if (fs.existsSync(nodesRoot)) {
      const entries = fs
        .readdirSync(nodesRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && NODE_ID_RE.test(e.name))
        .map((e) => e.name)
        .sort();
      if (entries.length > 0) return path.join(nodesRoot, entries[0]);
    }
  } catch {
    // ignore unreadable directory
  }
  return dir;
}

export function loadPolyKitDetail(baseState, { repoRoot, env = process.env, nowMs = Date.now(), lang = 'vi' } = {}) {
  const home = env.HOME || os.homedir();
  const lakeDir = defaultFleetLakeDir(env);
  const nodeDir = resolvePrimaryNodeDir(lakeDir, baseState);
  const polyStateDir = env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state');

  const daemon = readJsonSafe(path.join(polyStateDir, 'quant-daemon.json'));
  const paused = fs.existsSync(path.join(polyStateDir, 'quant-daemon.pause')) || Boolean(daemon?.paused);
  const nextInputHit = firstExistingJson([
    repoRoot ? path.join(repoRoot, 'data', 'poly-next-input.json') : null,
    path.join(nodeDir, 'poly-next-input.json'),
  ].filter(Boolean));
  const nextInput = nextInputHit.data;
  const age = formatSyncAge(daemon?.updatedAtMs ?? null, nowMs, lang);

  return {
    pid: daemon?.pid ?? null,
    mode: daemon?.mode || 'paper-daemon',
    paused,
    disableMtmStopLoss: Boolean(daemon?.disableMtmStopLoss),
    llmModel: daemon?.llmModel || 'Qwen4-35B-A3B',
    llmUrl: daemon?.llmUrl || 'http://127.0.0.1:8091',
    trackedMarkets: Number(daemon?.trackedMarkets ?? 0),
    openTrades: Number(daemon?.openTrades ?? 0),
    wsMessages: Number(daemon?.wsMessages ?? 0),
    binanceTicks: Number(daemon?.binanceTicks ?? 0),
    qwenCalibrations: Number(daemon?.qwenCalibrations ?? 0),
    sniperEntries: Number(daemon?.sniperEntries ?? 0),
    heartbeatAgeText: age.text,
    heartbeatLevel: age.level,
    sessionSeq: nextInput?.sessionSeq ?? null,
    lastMode: nextInput?.lastMode || null,
    lastSummary: nextInput?.lastSummary || null,
    consecutiveZeroTradeTurns: Number(nextInput?.consecutiveZeroTradeTurns ?? 0),
  };
}

export function loadHyperForestDetail(baseState, { repoRoot, env = process.env, nowMs = Date.now(), lang = 'vi' } = {}) {
  const lakeDir = defaultFleetLakeDir(env);
  const nodeDir = resolvePrimaryNodeDir(lakeDir, baseState);
  const hfRepo = env.HYPERFOREST_REPO_ROOT || (repoRoot ? path.resolve(repoRoot, '..', 'hyperforest_ai_fund') : null);

  const stateHit = firstExistingJson([
    hfRepo ? path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_state.json') : null,
    path.join(nodeDir, 'hf-shadow-state.json'),
  ].filter(Boolean));
  const hf = stateHit.data || {};
  const killFlag = Boolean(hfRepo && fs.existsSync(path.join(hfRepo, 'data', 'kill_switch.flag')));

  const freshQuotes = hf.fresh_quotes_by_venue_symbol || {};
  const lastVeto = hf.last_veto_reason_by_symbol || {};
  const maxEdge = hf.max_observed_edge_bps_by_symbol || {};
  const openPairsObj = hf.open_pairs || {};
  const symbols = Array.from(new Set([...Object.keys(freshQuotes), ...Object.keys(maxEdge), ...Object.keys(lastVeto)])).sort();

  const coins = symbols.map((sym) => ({
    symbol: sym,
    binance: Boolean(freshQuotes[sym]?.binance),
    bybit: Boolean(freshQuotes[sym]?.bybit),
    hyperliquid: Boolean(freshQuotes[sym]?.hyperliquid),
    maxEdgeBps: Number(maxEdge[sym] ?? 0),
    lastVeto: String(lastVeto[sym] || 'none'),
  }));

  const age = formatSyncAge(hf.heartbeat_ts_ms ?? null, nowMs, lang);
  return {
    cycles: Number(hf.cycles ?? 0),
    seq: Number(hf.seq ?? 0),
    equityUsd: Number(hf.equity_usd ?? 0),
    openPairsCount: Object.keys(openPairsObj).length,
    killFlag,
    heartbeatAgeText: age.text,
    heartbeatLevel: age.level,
    coins,
  };
}

export function loadCashClawDetail(baseState, { repoRoot, env = process.env, nowMs = Date.now(), lang = 'vi' } = {}) {
  const home = env.HOME || os.homedir();
  const lakeDir = defaultFleetLakeDir(env);
  const nodeDir = resolvePrimaryNodeDir(lakeDir, baseState);
  const tbRepo = env.CASHCLAW_REPO_ROOT || (repoRoot ? path.resolve(repoRoot, '..', 'trade-bot') : null);
  const ccStateDir = env.CASHCLAW_STATE_DIR || path.join(home, '.local', 'share', 'cashclaw-metal', 'state');

  const telHit = firstExistingJson([
    path.join(nodeDir, 'cc-binh-phap-telemetry.json'),
    tbRepo ? path.join(tbRepo, 'data', 'binh-phap-telemetry.json') : null,
  ].filter(Boolean));
  const posHit = firstExistingJson([
    path.join(nodeDir, 'cc-binh-phap-positions.json'),
    tbRepo ? path.join(tbRepo, 'data', 'binh-phap-positions.json') : null,
  ].filter(Boolean));

  const tel = telHit.data || {};
  const posRoot = posHit.data || {};
  const rawPositions = posRoot.positions && typeof posRoot.positions === 'object' ? posRoot.positions : {};
  const positions = Object.entries(rawPositions).map(([key, p]) => ({
    id: key,
    symbol: p?.symbol || key,
    side: String(p?.side || p?.direction || 'OPEN').toUpperCase(),
    entryPrice: Number(p?.entryPrice ?? p?.entry ?? 0),
    stopPrice: Number(p?.stopPrice ?? p?.sl ?? 0),
  }));
  const bots = Array.isArray(tel.bots) ? tel.bots : [];
  const pauseFlag =
    fs.existsSync(path.join(ccStateDir, 'pause.flag')) ||
    Boolean(tbRepo && fs.existsSync(path.join(tbRepo, 'data', 'state', 'pause.flag')));
  const age = formatSyncAge(tel.updatedAtMs ?? null, nowMs, lang);

  return {
    posture: String(tel.posture || 'PAPER_LAB'),
    killSwitchTriggered: Boolean(tel.killSwitchTriggered),
    pauseFlag,
    equityUsd: Number(tel.equityUsd ?? 0),
    openMtmUsd: Number(tel.openMtmUsd ?? 0),
    mtmDdPct: Number(tel.mtmDdPct ?? 0),
    updatedAgeText: age.text,
    updatedLevel: age.level,
    positions,
    bots,
  };
}

export function loadKitCanvasDetail(kit, baseState, opts = {}) {
  if (kit === 'poly') return loadPolyKitDetail(baseState, opts);
  if (kit === 'hyperforest') return loadHyperForestDetail(baseState, opts);
  if (kit === 'cashclaw') return loadCashClawDetail(baseState, opts);
  return null;
}
