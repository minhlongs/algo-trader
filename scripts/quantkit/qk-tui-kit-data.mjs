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
  const blotterRaw = readJsonCached(path.join(polyStateDir, 'poly-blotter.json'));
  const epoch = readJsonCached(path.join(polyStateDir, 'quant-daemon-epoch.json'));
  const hudState = readJsonCached(path.join(polyStateDir, 'hud-state.json'));
  const paused = fs.existsSync(path.join(polyStateDir, 'quant-daemon.pause')) || Boolean(daemon?.paused);
  const nextInputHit = firstExistingJson([
    repoRoot ? path.join(repoRoot, 'data', 'poly-next-input.json') : null,
    path.join(nodeDir, 'poly-next-input.json'),
  ].filter(Boolean));
  const rawNextInput = nextInputHit.data;
  const age = formatSyncAge(daemon?.updatedAtMs ?? null, nowMs, lang);
  const numOrNull = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) ? Number(v) : null);
  let hudLegacyReplaced = false;
  try {
    const pausePolyPath = path.join(polyStateDir, 'pause-poly');
    if (fs.existsSync(pausePolyPath)) {
      hudLegacyReplaced = /replaced-by-poly-quant-daemon/i.test(fs.readFileSync(pausePolyPath, 'utf8').slice(0, 128));
    }
  } catch { /* ignore */ }
  const LEGACY_STALE_MS = 24 * 60 * 60 * 1000;
  const daemonVersion = typeof daemon?.runtimeVersion === 'string' && daemon.runtimeVersion.trim() ? daemon.runtimeVersion.trim() : null;
  const daemonUpdatedAtMs = numOrNull(daemon?.updatedAtMs);
  const daemonIsLive = Boolean(daemon?.pid && daemonUpdatedAtMs !== null && nowMs - daemonUpdatedAtMs < 15 * 60_000);
  const daemonIsMakerOnly = /maker-only/i.test(String(daemon?.mode || '')) || Boolean(daemonVersion);
  const nextInputUpdatedAtMs = numOrNull(rawNextInput?.updatedAtMs)
    ?? (typeof rawNextInput?.updatedAt === 'string' && Number.isFinite(Date.parse(rawNextInput.updatedAt)) ? Date.parse(rawNextInput.updatedAt) : null);
  const nextInputIsStale = nextInputUpdatedAtMs !== null && nowMs - nextInputUpdatedAtMs > LEGACY_STALE_MS;
  const ignoreLegacyNextInput = hudLegacyReplaced || nextInputIsStale || (daemonIsLive && daemonIsMakerOnly);
  const nextInput = ignoreLegacyNextInput ? null : rawNextInput;
  const filterStaleLinter = hudLegacyReplaced || (daemonIsLive && daemonIsMakerOnly);
  const rawLinter = readJsonlTailCached(path.join(polyStateDir, 'quant-linter.jsonl'), 24);
  const linterTail = rawLinter
    .filter((ev) => !(Array.isArray(ev?.findings) && ev.findings.length === 0))
    .filter((ev) => {
      if (!filterStaleLinter) return true;
      const evMs = numOrNull(ev?.tsMs)
        ?? (typeof (ev?.ts || ev?.timestamp) === 'string' && Number.isFinite(Date.parse(ev.ts || ev.timestamp))
          ? Date.parse(ev.ts || ev.timestamp)
          : null);
      return evMs === null || nowMs - evMs <= LEGACY_STALE_MS;
    })
    .map((ev) => {
      const f0 = Array.isArray(ev?.findings) && ev.findings[0] && typeof ev.findings[0] === 'object' ? ev.findings[0] : null;
      const tsFromMs = ev?.tsMs !== null && ev?.tsMs !== undefined && Number.isFinite(Number(ev.tsMs))
        ? (() => { const dt = new Date(Number(ev.tsMs)); return Number.isNaN(dt.getTime()) ? '' : dt.toISOString(); })()
        : '';
      return {
        ts: ev?.ts || ev?.timestamp || tsFromMs,
        severity: String(f0?.severity || ev?.severity || ev?.level || 'INFO').toUpperCase(),
        code: String(f0?.code || ev?.code || ev?.rule || ev?.event || 'lint'),
        message: String(f0?.note || f0?.message || ev?.message || ev?.detail || ev?.market || ''),
      };
    });
  const skipMap = nextInput?.skipMarkets && typeof nextInput.skipMarkets === 'object' ? nextInput.skipMarkets : {};
  const skipTotal = Object.keys(skipMap).length;
  const skipActive = Object.values(skipMap).filter((v) => Number(v?.expiresAt ?? v) > nowMs).length;
  const rawHudEq = hudState?.equity ?? hudState?.equityUsd;
  const legacyHudEquityUsd = rawHudEq !== null && rawHudEq !== undefined && rawHudEq !== '' && typeof rawHudEq !== 'boolean' && Number.isFinite(Number(rawHudEq)) ? Number(rawHudEq) : null;
  const bankrollUsd = numOrNull(daemon?.bankrollUsd);
  const daemonRealizedPnlUsd = numOrNull(daemon?.realizedPnlUsd);
  const blotterMtmUsd = numOrNull(blotterRaw?.openTotalMtmUsd) ?? numOrNull(daemon?.openMtmUsd) ?? 0;
  const daemonEquityUsd = numOrNull(daemon?.equityUsd)
    ?? (bankrollUsd !== null ? Number((bankrollUsd + (daemonRealizedPnlUsd ?? Number(baseState?.poly?.realizedPnlUsd ?? 0)) + blotterMtmUsd).toFixed(2)) : null);
  const hudEquityUsd = daemonEquityUsd ?? legacyHudEquityUsd;
  const equitySource = daemonEquityUsd !== null ? 'daemon' : (legacyHudEquityUsd !== null ? 'hud' : 'none');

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
    daemonUpdatedAtMs: daemon?.updatedAtMs ?? null,
    heartbeatAgeText: age.text,
    heartbeatLevel: age.level,
    sessionSeq: nextInput?.sessionSeq ?? null,
    lastMode: nextInput?.lastMode || null,
    recommendedNextMode: nextInput?.recommendedNextMode || null,
    tradesEnteredLastTurn: Number(nextInput?.tradesEnteredLastTurn ?? 0),
    lastSummary: nextInput?.lastSummary || null,
    consecutiveZeroTradeTurns: Number(nextInput?.consecutiveZeroTradeTurns ?? 0),
    watchPositions: Array.isArray(nextInput?.watchPositions) ? nextInput.watchPositions : [],
    blotter: {
      updatedAtMs: blotterRaw?.updatedAtMs ?? null,
      openCount: Number(blotterRaw?.openCount ?? daemon?.openTrades ?? 0),
      openTotalMtmUsd: blotterMtmUsd,
      openTrades: Array.isArray(blotterRaw?.openTrades) ? blotterRaw.openTrades : [],
      recentClosed: Array.isArray(blotterRaw?.recentClosed) ? blotterRaw.recentClosed : [],
    },
    skipActive,
    skipTotal,
    hudState,
    hudEquityUsd,
    equityUsd: hudEquityUsd,
    equitySource,
    bankrollUsd,
    daemonRealizedPnlUsd,
    openMtmUsd: blotterMtmUsd,
    activeOpenMtmUsd: numOrNull(daemon?.activeOpenMtmUsd),
    activeOpenTrades: numOrNull(daemon?.activeOpenTrades),
    shadowOpenTrades: numOrNull(daemon?.shadowOpenTrades),
    daemonResolvedN: numOrNull(daemon?.resolvedN),
    daemonVersion,
    hudUpdatedAtMs: hudState?.updatedAtMs ?? null,
    hudLegacyReplaced,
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
  const openPairSymbols = new Set();
  for (const [k, op] of Object.entries(openPairs)) {
    if (k) openPairSymbols.add(String(k));
    if (op && typeof op === 'object' && op.symbol) openPairSymbols.add(String(op.symbol));
  }
  const symbols = Array.from(new Set([...Object.keys(freshQuotes), ...Object.keys(maxEdge), ...Object.keys(lastVeto)])).sort();

  const coins = symbols.map((sym) => {
    const rawVeto = String(lastVeto[sym] || 'none');
    const netMatch = rawVeto.match(/\(([-+]?\d+(?:\.\d+)?)bps\)/i);
    const netEdgeBps = netMatch ? Number(netMatch[1]) : null;
    const upper = rawVeto.toUpperCase();
    const vetoShort = upper.includes('FUNDING_CARRY')
      ? 'CARRY_OK'
      : upper.includes('UNFILLABLE') || upper.includes('THIN_BOOK')
        ? 'UNFILLABLE'
        : upper.includes('STALE')
          ? 'STALE'
          : upper.includes('FEE')
            ? 'FEE'
            : upper.includes('SPREAD')
              ? 'SPREAD'
              : rawVeto === 'none'
                ? (openPairSymbols.has(sym) ? 'IN_POS' : 'PASS')
                : rawVeto.replace(/^[^:]+:/, '').slice(0, 12);
    const rawBn = freshQuotes[sym]?.binance;
    const binance = rawBn === undefined || rawBn === null || (sym === 'HYPE' && !rawBn) ? null : Boolean(rawBn);
    return {
      symbol: sym,
      binance,
      bybit: Boolean(freshQuotes[sym]?.bybit),
      hyperliquid: Boolean(freshQuotes[sym]?.hyperliquid),
      maxEdgeBps: Number(maxEdge[sym] ?? 0),
      netEdgeBps,
      vetoShort,
      lastVeto: rawVeto,
    };
  });

  const age = formatSyncAge(hf.heartbeat_ts_ms ?? null, nowMs, lang);
  const policyDisabled = isLaunchAgentDisabled('com.hyperforest.metal', env);
  const riskState = hf.risk_state && typeof hf.risk_state === 'object' ? hf.risk_state : null;
  const regimeHasDna = typeof hf.regime?.has_dna === 'boolean' ? hf.regime.has_dna : null;
  const reconciliation = hf.reconciliation && typeof hf.reconciliation === 'object' ? hf.reconciliation : null;
  return {
    cycles: Number(hf.cycles ?? 0),
    seq: Number(hf.seq ?? 0),
    equityUsd: Number(hf.equity_usd ?? 0),
    openPairs,
    openPairsCount: Object.keys(openPairs).length,
    killFlag,
    policyDisabled,
    heartbeatTsMs: hf.heartbeat_ts_ms ?? null,
    heartbeatAgeText: age.text,
    heartbeatLevel: age.level,
    coins,
    records: recSummary,
    riskState,
    regimeHasDna,
    reconciliation,
  };
}

function isLaunchAgentDisabled(label, env = process.env) {
  const home = env.HOME || os.homedir();
  const agentsDir = env.QUANTKIT_LAUNCH_AGENTS_DIR || path.join(home, 'Library', 'LaunchAgents');
  const activePlist = path.join(agentsDir, `${label}.plist`);
  const disabledPlist = path.join(agentsDir, `${label}.plist.DISABLED`);
  return !fs.existsSync(activePlist) && fs.existsSync(disabledPlist);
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
    openedAtMs: Number(p?.openedAtMs ?? p?.createdAtMs ?? p?.openedAt ?? 0) || null,
  }));
  const recentClosed = Array.isArray(tel.recentClosed) ? tel.recentClosed : [];
  const bots = Array.isArray(tel.bots) ? tel.bots : [];
  const pauseFlag =
    fs.existsSync(path.join(ccStateDir, 'pause.flag')) ||
    Boolean(tbRepo && fs.existsSync(path.join(tbRepo, 'data', 'state', 'pause.flag')));
  const age = formatSyncAge(tel.updatedAtMs ?? null, nowMs, lang);
  const policyDisabled = isLaunchAgentDisabled('com.cashclaw.metal', env);
  const runEventsPath = firstExistingPath([
    path.join(ccStateDir, 'nautilus-run-events.jsonl'),
    path.join(nodeDir, 'cc-nautilus-run-events.jsonl'),
    path.join(nodeDir, 'nautilus-run-events.jsonl'),
    tbRepo ? path.join(tbRepo, 'data', 'nautilus-run-events.jsonl') : null,
  ].filter(Boolean));
  const runEventRows = runEventsPath ? readJsonlTailCached(runEventsPath, 100) : [];
  const lastRunEv = runEventRows.length > 0 ? runEventRows[runEventRows.length - 1] : null;
  const runEvents = {
    count: runEventRows.length,
    latestType: lastRunEv ? String(lastRunEv.event || lastRunEv.type || lastRunEv.eventType || 'UNKNOWN') : null,
    latestTs: lastRunEv
      ? (lastRunEv.ts || lastRunEv.timestamp || (Number.isFinite(Number(lastRunEv.tsMs)) ? new Date(Number(lastRunEv.tsMs)).toISOString() : null))
      : null,
  };

  return {
    posture: String(tel.posture || 'PAPER_LAB'),
    killSwitchTriggered: Boolean(tel.killSwitchTriggered),
    pauseFlag,
    policyDisabled,
    equityUsd: Number(tel.equityUsd ?? 0),
    peakEquityUsd: Number(posRoot.peakEquityUsd ?? tel.equityUsd ?? 0),
    equityAtUtcMidnight: Number(posRoot.equityAtUtcMidnight ?? 0),
    anBinhUntilMs: Number(posRoot.anBinhUntilMs ?? 0),
    openMtmUsd: Number(tel.openMtmUsd ?? 0),
    mtmDdPct: Number(tel.mtmDdPct ?? 0),
    updatedAtMs: tel.updatedAtMs ?? null,
    updatedAgeText: age.text,
    updatedLevel: age.level,
    positions,
    recentClosed,
    bots,
    regimeAdvisor,
    tickerHeartbeat,
    runEvents,
  };
}

export function loadKitCanvasDetail(kit, baseState, opts = {}) {
  if (kit === 'poly') return loadPolyKitDetail(baseState, opts);
  if (kit === 'hyperforest') return loadHyperForestDetail(baseState, opts);
  if (kit === 'cashclaw') return loadCashClawDetail(baseState, opts);
  return null;
}
