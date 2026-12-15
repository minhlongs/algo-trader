/**
 * qk-tui-kit-data.mjs — Read-Only JSON/JSONL Detail Loader for the 3 Sub-Kit Canvases.
 *
 * Strictly read-only: NEVER opens or locks live SQLite DBs and NEVER reads raw secrets.
 * Fixes live state precedence (CashClaw live state before fleet-sync copy), `avgEntry`
 * parsing, and `hf-shadow-records.jsonl` round-trip / execution tape loading.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultFleetLakeDir, NODE_ID_RE } from './fleet-sync.mjs';
import { formatSyncAge } from './qk-tui-glossary.mjs';
import { readJsonCached, readJsonlTailCached, summarizeHfRecordsCached } from './qk-tui-live.mjs';

function firstExistingJson(paths) {
  for (const p of paths) {
    const data = readJsonCached(p);
    if (data !== null) return { path: p, data };
  }
  return { path: null, data: null };
}

function firstExistingPath(paths) {
  for (const p of paths) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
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

export function loadPolyKitDetail(baseState, { repoRoot, env = process.env, nowMs = Date.now(), lang = 'bi' } = {}) {
  const home = env.HOME || os.homedir();
  const lakeDir = defaultFleetLakeDir(env);
  const nodeDir = resolvePrimaryNodeDir(lakeDir, baseState);
  const polyStateDir = env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state');

  const daemon = readJsonCached(path.join(polyStateDir, 'quant-daemon.json'));
  const epoch = readJsonCached(path.join(polyStateDir, 'quant-daemon-epoch.json'));
  const hudState = readJsonCached(path.join(polyStateDir, 'hud-state.json'));
  const paused = fs.existsSync(path.join(polyStateDir, 'quant-daemon.pause')) || Boolean(daemon?.paused);
  const nextInputHit = firstExistingJson([
    repoRoot ? path.join(repoRoot, 'data', 'poly-next-input.json') : null,
    path.join(nodeDir, 'poly-next-input.json'),
  ].filter(Boolean));
  const nextInput = nextInputHit.data;
  const age = formatSyncAge(daemon?.updatedAtMs ?? null, nowMs, lang);
  const linterTail = readJsonlTailCached(path.join(polyStateDir, 'quant-linter.jsonl'), 24);
  const skipMap = nextInput?.skipMarkets && typeof nextInput.skipMarkets === 'object' ? nextInput.skipMarkets : {};
  const skipTotal = Object.keys(skipMap).length;
  const skipActive = Object.values(skipMap).filter((v) => Number(v?.expiresAt ?? v) > nowMs).length;

  return {
    pid: daemon?.pid ?? null,
    mode: daemon?.mode || 'paper-daemon',
    epochLabel: epoch?.label || null,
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
    recommendedNextMode: nextInput?.recommendedNextMode || null,
    tradesEnteredLastTurn: Number(nextInput?.tradesEnteredLastTurn ?? 0),
    lastSummary: nextInput?.lastSummary || null,
    consecutiveZeroTradeTurns: Number(nextInput?.consecutiveZeroTradeTurns ?? 0),
    watchPositions: Array.isArray(nextInput?.watchPositions) ? nextInput.watchPositions : [],
    skipActive,
    skipTotal,
    hudState,
    linterTail,
  };
}

export function loadHyperForestDetail(baseState, { repoRoot, env = process.env, nowMs = Date.now(), lang = 'bi' } = {}) {
  const lakeDir = defaultFleetLakeDir(env);
  const nodeDir = resolvePrimaryNodeDir(lakeDir, baseState);
  const hfRepo = env.HYPERFOREST_REPO_ROOT || (repoRoot ? path.resolve(repoRoot, '..', 'hyperforest_ai_fund') : null);

  const stateHit = firstExistingJson([
    hfRepo ? path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_state.json') : null,
    path.join(nodeDir, 'hf-shadow-state.json'),
  ].filter(Boolean));
  const hf = stateHit.data || {};
  const killFlag = Boolean(hfRepo && fs.existsSync(path.join(hfRepo, 'data', 'kill_switch.flag')));

  const recPath = firstExistingPath([
    hfRepo ? path.join(hfRepo, 'data', 'cross_venue_shadow', 'hf-shadow-records.jsonl') : null,
    hfRepo ? path.join(hfRepo, 'data', 'cross_venue_shadow', 'shadow_records.jsonl') : null,
    path.join(nodeDir, 'hf-shadow-records.jsonl'),
    path.join(nodeDir, 'hf-shadow-trades.jsonl'),
  ].filter(Boolean));
  const recSummary = summarizeHfRecordsCached(recPath, 24);

  const freshQuotes = hf.fresh_quotes_by_venue_symbol || {};
  const lastVeto = hf.last_veto_reason_by_symbol || {};
  const maxEdge = hf.max_observed_edge_bps_by_symbol || {};
  const openPairs = hf.open_pairs && typeof hf.open_pairs === 'object' ? hf.open_pairs : {};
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
    openPairs,
    openPairsCount: Object.keys(openPairs).length,
    killFlag,
    heartbeatAgeText: age.text,
    heartbeatLevel: age.level,
    coins,
    records: recSummary,
  };
}

export function loadCashClawDetail(baseState, { repoRoot, env = process.env, nowMs = Date.now(), lang = 'bi' } = {}) {
  const home = env.HOME || os.homedir();
  const lakeDir = defaultFleetLakeDir(env);
  const nodeDir = resolvePrimaryNodeDir(lakeDir, baseState);
  const tbRepo = env.CASHCLAW_REPO_ROOT || (repoRoot ? path.resolve(repoRoot, '..', 'trade-bot') : null);
  const ccStateDir = env.CASHCLAW_STATE_DIR || path.join(home, '.local', 'share', 'cashclaw-metal', 'state');

  // Prefer live 1s local state before fleet-sync copy
  const telHit = firstExistingJson([
    path.join(ccStateDir, 'binh-phap-telemetry.json'),
    path.join(nodeDir, 'cc-binh-phap-telemetry.json'),
    tbRepo ? path.join(tbRepo, 'data', 'binh-phap-telemetry.json') : null,
  ].filter(Boolean));
  const posHit = firstExistingJson([
    path.join(ccStateDir, 'binh-phap-positions.json'),
    path.join(nodeDir, 'cc-binh-phap-positions.json'),
    tbRepo ? path.join(tbRepo, 'data', 'binh-phap-positions.json') : null,
  ].filter(Boolean));

  const regimeAdvisor = readJsonCached(path.join(ccStateDir, 'regime-advisor.json'));
  const tickerHeartbeat = readJsonCached(path.join(ccStateDir, 'ticker-heartbeat.json'));
  const tel = telHit.data || {};
  const posRoot = posHit.data || {};
  const rawPositions = posRoot.positions && typeof posRoot.positions === 'object' ? posRoot.positions : {};
  const positions = Object.entries(rawPositions).map(([key, p]) => ({
    id: key,
    symbol: p?.symbol || key,
    mode: String(p?.mode || 'perp'),
    side: String(p?.side || p?.direction || 'OPEN').toUpperCase(),
    qty: Number(p?.qty ?? p?.size ?? 0),
    entryPrice: Number(p?.avgEntry ?? p?.entryPrice ?? p?.entry ?? 0),
    stopPrice: Number(p?.stopPrice ?? p?.sl ?? 0),
    extremePrice: Number(p?.extremePrice ?? 0),
    entryFee: Number(p?.entryFee ?? 0),
    accruedFundingUsd: Number(p?.accruedFundingUsd ?? 0),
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
    peakEquityUsd: Number(posRoot.peakEquityUsd ?? tel.equityUsd ?? 0),
    equityAtUtcMidnight: Number(posRoot.equityAtUtcMidnight ?? 0),
    anBinhUntilMs: Number(posRoot.anBinhUntilMs ?? 0),
    openMtmUsd: Number(tel.openMtmUsd ?? 0),
    mtmDdPct: Number(tel.mtmDdPct ?? 0),
    updatedAgeText: age.text,
    updatedLevel: age.level,
    positions,
    bots,
    regimeAdvisor,
    tickerHeartbeat,
  };
}

export function loadKitCanvasDetail(kit, baseState, opts = {}) {
  if (kit === 'poly') return loadPolyKitDetail(baseState, opts);
  if (kit === 'hyperforest') return loadHyperForestDetail(baseState, opts);
  if (kit === 'cashclaw') return loadCashClawDetail(baseState, opts);
  return null;
}
