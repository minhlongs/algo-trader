/**
 * qk-tui-quant-kits.mjs — Institutional High-Quant Live Renderers for HyperForestKit & CashClawKit,
 * plus unified `renderHighQuantCanvas` dispatcher (<= 200 LOC).
 */

import { formatProgressBar, normalizeLang, t } from './qk-tui-glossary.mjs';
import {
  botRule,
  boxRow,
  C,
  clampCols,
  colorLevel,
  fitFrameToRows,
  midRule,
  renderSideBySide,
  renderTopTabBar,
  renderViewModeBadge,
  splitRule,
  topRule,
} from './qk-tui-primitives.mjs';
import { formatMoneyDelta, formatRateBadge, renderLiveTickerTape } from './qk-tui-live.mjs';
import { renderAdminHighQuantCanvas, renderPolyHighQuantCanvas } from './qk-tui-quant-admin.mjs';

function fmtN(n, digits = 2) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(digits) : 'n/a';
}

export function computeSlDistPct(side, entryPrice, stopPrice) {
  const entry = Number(entryPrice);
  const stop = Number(stopPrice);
  if (!Number.isFinite(entry) || !Number.isFinite(stop) || entry <= 0 || stop <= 0) return null;
  const s = String(side || '').toUpperCase();
  const pct = s === 'SHORT' || s === 'SELL'
    ? ((entry - stop) / entry) * 100
    : ((stop - entry) / entry) * 100;
  return Number(pct.toFixed(2));
}

export function renderHyperForestHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const hf = state.hyperforest || {};
  const d = detail || {};
  const rec = d.records || {};
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const viewBadge = renderViewModeBadge('quant');
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const coins = Array.isArray(d.coins) ? d.coins : [];
  const dot = (ok) => (ok ? `${C.green}●${C.reset}` : `${C.red}○${C.reset}`);
  const rtCount = rec.totalRecords > 0 ? rec.closedRoundTrips : (hf.roundTrips ?? 0);
  const uwPct = rec.totalRecords > 0 ? ((rec.emergencyUnwinds / rec.totalRecords) * 100).toFixed(2) : (hf.unwindPct ?? 0).toFixed(2);

  const lines = [
    topRule(width),
    renderTopTabBar('hyperforest', `${C.cyan}${C.bold}[SHADOW $0]${C.reset} ${viewBadge} ${pulse}`, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `TIME: ${timeStr} │ CYC: ${d.cycles ?? 0} ${formatRateBadge(live.hfCyc)} (seq #${d.seq ?? 0}) │ EQ: $${fmtN(d.equityUsd ?? 0)} │ KILL: ${d.killFlag ? colorLevel('CRITICAL', 'ON') : colorLevel('SAFE', 'OFF')} │ [v]→SUMMARY${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
  ];

  const left = [
    `${C.bold}1. DOUBLE-ENTRY LEDGER & PROMOTION GATE${C.reset}`,
    `   OPEN_PAIRS=${d.openPairsCount ?? 0} │ CLOSED_RT=${rtCount}/50 ${formatProgressBar(rtCount, 50, 8)}`,
    `   RECORDS=${rec.totalRecords ?? 0} │ UNWINDS=${rec.emergencyUnwinds ?? 0} (${uwPct}% <=2%) │ DELTA_ALERTS=${rec.deltaAlerts ?? 0}`,
    `   CUM_NET_PNL=$${fmtN(rec.cumNetPnlUsd ?? 0, 4)} │ MAX_RESIDUAL=${fmtN(rec.maxResidual ?? 0, 6)} │ P0=${hf.p0Count ?? 0}`,
    `   HEARTBEAT=${colorLevel(d.heartbeatLevel, `● ${d.heartbeatAgeText}`)} │ NEAR_MISS=${hf.nearMissCount ?? 0} (max +${fmtN(hf.maxNearMissEdgeBps ?? 0)}bp)`,
  ];
  const right = [
    `${C.bold}2. 3-VENUE FEED MATRIX (BN / BY / HL)${C.reset}`,
    ...(coins.length === 0
      ? ['   (no shadow_state.json quote snapshot)']
      : coins.slice(0, 6).map((c) => `   ${c.symbol.padEnd(5)} │ BN${dot(c.binance)} BY${dot(c.bybit)} HL${dot(c.hyperliquid)} │ +${c.maxEdgeBps.toFixed(2).padStart(5)}bp │ ${c.lastVeto}`)),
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

  const tail = Array.isArray(rec.tail) ? rec.tail : [];
  const tapeBudget = Number.isFinite(Number(rows)) ? Math.max(2, Number(rows) - lines.length - 5) : 6;
  lines.push(boxRow(`${C.bold}${C.cyan}3. EXECUTION TAPE (hf-shadow-records.jsonl — ${tail.length} recent / ${rec.totalRecords ?? 0} total)${C.reset}`, width));
  if (tail.length === 0) {
    lines.push(boxRow('   (no execution records in hf-shadow-records.jsonl yet)', width));
  } else {
    for (const r of tail.slice(-tapeBudget)) {
      const ts = String(r.ts || r.timestamp || (r.ts_ms ? new Date(r.ts_ms).toISOString() : '')).slice(11, 19) || 'n/a';
      const sym = String(r.symbol || r.pair || 'PAIR').padEnd(6);
      const act = String(r.action || r.event || (r.is_round_trip ? 'CLOSE' : 'REC')).toUpperCase().padEnd(6);
      const pnl = Number(r.net_pnl_usd ?? r.pnl_usd ?? 0);
      const pnlCol = pnl >= 0 ? C.green : C.red;
      const edge = r.edge_bps !== undefined ? ` edge=${fmtN(r.edge_bps, 1)}bp` : '';
      const flags = `${r.emergency_unwind ? ` ${C.red}[UNWIND]${C.reset}` : ''}${r.delta_alert ? ` ${C.yellow}[DELTA]${C.reset}` : ''}`;
      lines.push(boxRow(`   • [${ts}] ${sym} │ ${act} │ pnl=${pnlCol}${pnl >= 0 ? '+' : ''}$${pnl.toFixed(4)}${C.reset}${edge} │ resid=${fmtN(r.double_entry_residual ?? 0, 5)}${flags}`, width));
    }
  }

  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}HF SOPs: [1] 3-Venue Status  [2] Kill HF (2-step)  [3] Promote Check  [4] Near-Miss R&D  [5] Backup WAL${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}

export function renderCashClawHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const d = detail || {};
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const viewBadge = renderViewModeBadge('quant');
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const positions = Array.isArray(d.positions) ? d.positions : [];
  const bots = Array.isArray(d.bots) ? d.bots : [];
  const anBinhLeft = d.anBinhUntilMs > (state.nowMs || Date.now()) ? `${Math.ceil((d.anBinhUntilMs - (state.nowMs || Date.now())) / 60_000)}m` : 'OFF';
  const regime = d.regimeAdvisor?.regime || d.regimeAdvisor?.posture || 'n/a';
  const tickSym = d.tickerHeartbeat?.symbols ? Object.keys(d.tickerHeartbeat.symbols).length : d.tickerHeartbeat?.count ?? 'n/a';

  const lines = [
    topRule(width),
    renderTopTabBar('cashclaw', `${C.cyan}${C.bold}[FROZEN PAPER $0]${C.reset} ${viewBadge} ${pulse}`, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `TIME: ${timeStr} │ POSTURE: ${d.posture || 'PAPER_LAB'} │ EQ: $${fmtN(d.equityUsd ?? 0)} (PEAK $${fmtN(d.peakEquityUsd ?? 0)}) │ MTM: ${(d.openMtmUsd ?? 0) >= 0 ? `${C.green}+` : `${C.red}-`}$${fmtN(Math.abs(d.openMtmUsd ?? 0))}${C.reset} ${formatMoneyDelta(live.mtmDelta)} │ DD: ${fmtN(d.mtmDdPct ?? 0)}% │ [v]→SUMMARY${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
  ];

  const left = [
    `${C.bold}1. PORTFOLIO RISK & REGIME ADVISOR${C.reset}`,
    `   REAL_CAP=$0.00 (LOCKED) │ UTC00_EQ=$${fmtN(d.equityAtUtcMidnight ?? 0)} │ AN_BINH=${anBinhLeft}`,
    `   DD=${fmtN(d.mtmDdPct ?? 0)}% ${formatProgressBar(d.mtmDdPct ?? 0, 3, 8, { warnAtRatio: 0.66 })} (>=3%) │ PAUSE=${d.pauseFlag ? 'ON' : 'OFF'}`,
    `   REGIME=${regime} │ TICKER_HB=${tickSym} │ UPDATED=${d.updatedAgeText || 'n/a'}`,
  ];
  const right = [
    `${C.bold}2. LIVE POSITION BLOTTER (${positions.length} OPEN)${C.reset}`,
    ...(positions.length === 0
      ? ['   (0 open paper positions)']
      : positions.slice(0, 6).map((p) => {
          const slPct = computeSlDistPct(p.side, p.entryPrice, p.stopPrice);
          const slStr = slPct !== null ? `${slPct >= 0 ? '+' : ''}${slPct.toFixed(2)}%` : 'n/a';
          return `   • ${String(p.symbol).slice(0, 12).padEnd(12)} ${p.side.padEnd(5)} q=${fmtN(p.qty, 3)} avg=${fmtN(p.entryPrice, 4)} sl=${fmtN(p.stopPrice, 4)}(${slStr}) f=${fmtN(p.accruedFundingUsd, 2)}`;
        })),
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

  const botBudget = Number.isFinite(Number(rows)) ? Math.max(2, Number(rows) - lines.length - 5) : 6;
  lines.push(boxRow(`${C.bold}${C.cyan}3. BINH PHAP SUB-BOT ENGINE MATRIX (${bots.length} bots)${C.reset}`, width));
  if (bots.length === 0) {
    lines.push(boxRow('   (no Binh Phap sub-bot telemetry found)', width));
  } else {
    for (const b of bots.slice(0, botBudget)) {
      const id = String(b.botId || b.id || 'bot').slice(0, 18).padEnd(18);
      const ter = String(b.terrain || b.regime || 'FLAT').padEnd(10);
      const act = String(b.action || 'HOLD').padEnd(8);
      const reason = String(b.reason || 'idle');
      lines.push(boxRow(`   • ${id} │ ${ter} │ ${act} │ ${reason}`, width));
    }
  }

  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}CC SOPs: [1] Paper Posture  [2] Pause CC (2-step)  [3] Secrets 0600  [4] Scorecard  [5] Backup DB${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}

export function renderHighQuantCanvas(kit, state, detail, opts) {
  if (kit === 'poly') return renderPolyHighQuantCanvas(state, detail, opts);
  if (kit === 'hyperforest') return renderHyperForestHighQuantCanvas(state, detail, opts);
  if (kit === 'cashclaw') return renderCashClawHighQuantCanvas(state, detail, opts);
  return renderAdminHighQuantCanvas(state, opts);
}
