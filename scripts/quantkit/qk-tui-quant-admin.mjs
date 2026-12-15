/**
 * qk-tui-quant-admin.mjs — Institutional High-Quant Live Renderers for Admin Fleet & PolyKit.
 *
 * Read-only second projection of the same 1s live bundle, toggled via `[v]`.
 * Supports Fluid 2D macOS Viewport Fill (40..400 cols × dynamic `rows`).
 */

import { formatProgressBar, normalizeLang, t } from './qk-tui-glossary.mjs';
import { botRule, boxRow, C, clampCols, colorLevel, fitFrameToRows, midRule, renderSideBySide, renderTopTabBar, renderViewModeBadge, splitRule, topRule } from './qk-tui-primitives.mjs';
import { formatMoneyDelta, formatRateBadge, renderLiveTickerTape } from './qk-tui-live.mjs';

function fmtN(n, digits = 2) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(digits) : 'n/a';
}

function fmtCompact(n) {
  const num = Number(n) || 0;
  return num >= 1_000_000 ? `${(num / 1_000_000).toFixed(2)}M` : num >= 1_000 ? `${(num / 1_000).toFixed(1)}K` : String(num);
}

function fmtSignedUsd(n, digits = 2) {
  const v = Number(n) || 0;
  return `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(digits)}`;
}

export function renderAdminHighQuantCanvas(state, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const modeBadge = state.isLive ? `${C.bgRed}${C.bold}${C.white}[LIVE]${C.reset}` : `${C.cyan}${C.bold}[PAPER $0]${C.reset}`;
  const viewBadge = renderViewModeBadge('quant');
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const d = state.dossier || {};
  const polyD = liveCtx.polyDetail || {};
  const hfD = liveCtx.hfDetail || {};
  const ccD = liveCtx.ccDetail || {};
  const hfRec = hfD.records || {};

  const lines = [
    topRule(width),
    renderTopTabBar('admin', `${modeBadge} ${viewBadge} ${pulse}`, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(`UTC/LOCAL: ${timeStr} │ BREAKER: ${state.killAllActive ? colorLevel('CRITICAL', 'TRIPPED') : colorLevel('SAFE', 'OPEN')} │ NODES: ${(state.nodes || []).length} │ P0: ${(d.fastTrackBugsP0 || []).length} │ DRIFT: ${(d.statDriftClusters || []).length} │ [v]→SUMMARY │ [l]:${norm.toUpperCase()}${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`, width),
    midRule(width),
    boxRow(`${C.bold}${C.cyan}1. FLEET TELEMETRY MATRIX (NODE │ ROLE │ SHA │ AGE │ POLY_N │ BRIER │ CLV │ HF_CYC │ HF_RT │ UNWIND │ CC_DD │ P0)${C.reset}`, width),
  ];

  const nodes = Array.isArray(state.nodes) ? state.nodes : [];
  if (nodes.length === 0) {
    lines.push(boxRow('   (no synced nodes — press [s] to run qk fleet sync)', width));
  } else {
    for (const n of nodes) {
      const dot = n.ageLevel === 'CRITICAL' ? `${C.red}○${C.reset}` : `${C.green}●${C.reset}`;
      const brierStr = n.poly?.brier !== null && n.poly?.brier !== undefined ? fmtN(n.poly.brier, 3) : 'n/a';
      const clvStr = n.poly?.avgClvBps !== null && n.poly?.avgClvBps !== undefined ? `${fmtN(n.poly.avgClvBps, 1)}bp` : 'n/a';
      const uwPct = n.hfRecordCount > 0 ? `${((n.hfUnwindCount / n.hfRecordCount) * 100).toFixed(1)}%` : '0.0%';
      lines.push(boxRow(` ${dot} ${String(n.nodeId).slice(0, 12).padEnd(12)} │ ${String(n.role).slice(0, 4).padEnd(4)} │ ${String(n.gitHeadSha).slice(0, 7)} │ ${String(n.ageText).slice(0, 10).padEnd(10)} │ N=${String(n.poly?.resolvedN ?? 0).padStart(3)} │ B=${brierStr.padStart(5)} │ CLV=${clvStr.padStart(6)} │ CYC=${String(n.hfCycles).padStart(5)} │ RT=${String(n.hfRoundTrips).padStart(3)} │ UW=${uwPct.padStart(5)} │ DD=${fmtN(n.ccDdPct, 2)}% │ P0=${n.p0Count}`, width));
    }
  }

  const left = [
    `${C.bold}2. POLY & HF MICROSTRUCTURE LIVE${C.reset}`,
    `   POLY WS=${fmtCompact(polyD.wsMessages)} ${formatRateBadge(live.ws)} │ BN=${fmtCompact(polyD.binanceTicks)} ${formatRateBadge(live.bn)}`,
    `   POLY Mkts=${polyD.trackedMarkets ?? 0} │ Open=${polyD.openTrades ?? 0} │ Watch=${(polyD.watchPositions || []).length} │ Skip=${polyD.skipActive ?? 0}/${polyD.skipTotal ?? 0}`,
    `   HF   Cyc=${hfD.cycles ?? 0} ${formatRateBadge(live.hfCyc)} │ Open=${hfD.openPairsCount ?? 0} │ RT=${hfRec.closedRoundTrips ?? state.hyperforest?.roundTrips ?? 0}/50`,
    `   HF   Recs=${hfRec.totalRecords ?? 0} │ Unwind=${hfRec.emergencyUnwinds ?? 0} │ CumPnL=$${fmtN(hfRec.cumNetPnlUsd ?? 0, 4)} │ Resid=${fmtN(hfRec.maxResidual ?? 0, 6)}`,
  ];
  const right = [
    `${C.bold}3. CASHCLAW & R&D ANTI-OVERFIT GATES${C.reset}`,
    `   CC   Posture=${ccD.posture || 'PAPER_LAB'} │ Eq=$${fmtN(ccD.equityUsd ?? 0)} │ Peak=$${fmtN(ccD.peakEquityUsd ?? 0)}`,
    `   CC   MTM=${(ccD.openMtmUsd ?? 0) >= 0 ? C.green : C.red}${fmtSignedUsd(ccD.openMtmUsd)}${C.reset} ${formatMoneyDelta(live.mtmDelta)} │ DD=${fmtN(ccD.mtmDdPct ?? 0)}% │ Pos=${(ccD.positions || []).length}`,
    `   R&D  P0=${(d.fastTrackBugsP0 || []).length} │ Drift=${(d.statDriftClusters || []).length} │ NearMiss=${(d.nearMissClusters || []).length} │ SupVar=${d.suppressedCounts?.varianceInsufficientN ?? 0}`,
    `   GATE Poly ${formatProgressBar(state.poly?.resolvedN ?? 0, 30, 8)} ${state.poly?.resolvedN ?? 0}/30 │ HF ${formatProgressBar(state.hyperforest?.roundTrips ?? 0, 50, 8)} ${state.hyperforest?.roundTrips ?? 0}/50`,
  ];

  if (useCompact) {
    lines.push(midRule(width));
    left.forEach((l) => lines.push(boxRow(l, width)));
    lines.push(midRule(width));
    right.forEach((r) => lines.push(boxRow(r, width)));
    lines.push(midRule(width));
  } else {
    lines.push(splitRule(width, '╠', '╦', '╣'));
    lines.push(...renderSideBySide(left, right, width));
    lines.push(splitRule(width, '╠', '╩', '╣'));
  }

  const bugs = Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : [];
  const nearMiss = Array.isArray(d.nearMissClusters) ? d.nearMissClusters : [];
  const logBudget = Number.isFinite(Number(rows)) ? Math.max(2, Number(rows) - lines.length - 5) : 5;
  lines.push(boxRow(`${C.bold}${C.cyan}4. LIVE EXCEPTION / NEAR-MISS / EXPERIMENT TAPE (rows=${logBudget})${C.reset}`, width));
  const tape = [
    ...bugs.map((b) => `${C.red}[P0]${C.reset} ${b.kit}/${b.nodeId} ${b.eventType} (${b.instrument}) ▸ ${b.rootCauseTag}`),
    ...nearMiss.map((m) => `${C.yellow}[NEAR-MISS]${C.reset} ${m.symbol || m.instrument || 'pair'} maxEdge=+${fmtN(m.maxObservedEdgeBps, 2)}bps count=${m.count ?? 1}`),
  ];
  if (tape.length === 0) {
    lines.push(boxRow(`   ${C.green}● Zero P0 faults and zero unaddressed drift clusters.${C.reset}`, width));
  } else {
    for (const row of tape.slice(0, logBudget)) lines.push(boxRow(`   ${row}`, width));
  }

  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}${t(norm, 'sopBar')}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}

export function renderPolyHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const poly = state.poly || {};
  const d = detail || {};
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const viewBadge = renderViewModeBadge('quant');
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const hud = d.hudState || {};

  const lines = [
    topRule(width),
    renderTopTabBar('poly', `${C.cyan}${C.bold}[PAPER $0]${C.reset} ${viewBadge} ${pulse}`, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `TIME: ${timeStr} │ PID: ${d.pid ?? 'off'} │ EPOCH: ${d.epochLabel || 'default'} │ MODE: ${d.mode} │ PAUSE: ${d.paused ? colorLevel('WARN', 'YES') : colorLevel('SAFE', 'NO')} │ [v]→SUMMARY${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
  ];

  const left = [
    `${C.bold}1. STREAM & CALIBRATION ENGINE${C.reset}`,
    `   WS_MSG=${fmtCompact(d.wsMessages)} ${formatRateBadge(live.ws)} │ BN_TICK=${fmtCompact(d.binanceTicks)} ${formatRateBadge(live.bn)}`,
    `   QWEN4=${d.qwenCalibrations ?? 0} ${formatRateBadge(live.qwen)} │ SNIPER=${d.sniperEntries ?? 0} │ MTM_SL=${d.disableMtmStopLoss ? 'OFF' : 'ON'}`,
    `   MKTS=${d.trackedMarkets ?? 0} │ OPEN=${d.openTrades ?? 0} │ SKIP=${d.skipActive ?? 0}/${d.skipTotal ?? 0} │ HB=${colorLevel(d.heartbeatLevel, d.heartbeatAgeText)}`,
    `   LLM=${d.llmModel} @ ${d.llmUrl}`,
  ];
  const right = [
    `${C.bold}2. EDGE, BRIER & HANDOFF METRICS${C.reset}`,
    `   REALIZED_PNL=$${fmtN(poly.realizedPnlUsd ?? 0)} │ RESOLVED_N=${poly.resolvedN ?? 0}/30 │ P0=${poly.p0Count ?? 0}`,
    `   BRIER=${poly.brier !== null && poly.brier !== undefined ? fmtN(poly.brier, 4) : 'n/a'} (<0.20) │ CLV=${poly.avgClvBps !== null && poly.avgClvBps !== undefined ? `${fmtN(poly.avgClvBps, 1)}bps` : 'n/a'} (>+20bp)`,
    `   HANDOFF seq=#${d.sessionSeq ?? 'n/a'} │ ${d.lastMode || 'idle'} → ${d.recommendedNextMode || 'hold'} │ zeroStreak=${d.consecutiveZeroTradeTurns ?? 0}`,
    `   HUD_EQUITY=${hud.equityUsd !== undefined ? `$${fmtN(hud.equityUsd)}` : 'n/a'} │ GATE=${formatProgressBar(poly.resolvedN ?? 0, 30, 8)} ${poly.resolvedN ?? 0}/30`,
  ];

  if (useCompact) {
    lines.push(midRule(width));
    left.forEach((l) => lines.push(boxRow(l, width)));
    lines.push(midRule(width));
    right.forEach((r) => lines.push(boxRow(r, width)));
    lines.push(midRule(width));
  } else {
    lines.push(splitRule(width, '╠', '╦', '╣'));
    lines.push(...renderSideBySide(left, right, width));
    lines.push(splitRule(width, '╠', '╩', '╣'));
  }

  const watch = Array.isArray(d.watchPositions) ? d.watchPositions.filter((w) => typeof w === 'string' || (w && typeof w === 'object')) : [];
  const linter = Array.isArray(d.linterTail) ? d.linterTail.filter((ev) => ev && typeof ev === 'object') : [];
  const remain = Number.isFinite(Number(rows)) ? Math.max(4, Number(rows) - lines.length - 6) : 8;
  const watchBudget = Math.max(1, Math.floor(remain / 2));
  const linterBudget = Math.max(1, remain - watchBudget);

  lines.push(boxRow(`${C.bold}${C.cyan}3. WATCH POSITIONS BLOTTER (${watch.length})${C.reset}`, width));
  if (watch.length === 0) {
    lines.push(boxRow('   (0 watchPositions in poly-next-input.json)', width));
  } else {
    for (const w of watch.slice(0, watchBudget)) {
      const label = typeof w === 'string' ? w : `${w.marketId || w.slug || w.question || 'mkt'} │ side=${w.side || 'n/a'} │ px=${fmtN(w.price ?? w.entryPrice, 3)} │ edge=${fmtN(w.edgeBps ?? w.evBps, 1)}bp`;
      lines.push(boxRow(`   • ${label}`, width));
    }
  }

  lines.push(boxRow(`${C.bold}${C.cyan}4. QUANT-LINTER EVENT TAIL (quant-linter.jsonl, last ${linter.length})${C.reset}`, width));
  if (linter.length === 0) {
    lines.push(boxRow('   (no quant-linter.jsonl events found)', width));
  } else {
    for (const ev of linter.slice(-linterBudget)) {
      const ts = String(ev.ts || ev.timestamp || '').slice(11, 19) || 'n/a';
      const sev = String(ev.severity || ev.level || 'INFO').toUpperCase();
      const code = ev.code || ev.rule || ev.event || 'lint';
      const msg = ev.message || ev.detail || ev.market || '';
      lines.push(boxRow(`   • [${ts}] ${sev.padEnd(5)} │ ${code} │ ${msg}`, width));
    }
  }

  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}POLY SOPs: [1] Health  [2] Stop/Kill (2-step)  [3] Live Gate  [4] R&D Dossier  [5] Backup DB${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}
