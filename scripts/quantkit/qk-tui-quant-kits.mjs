/**
 * qk-tui-quant-kits.mjs — 2D Bento Grid High-Quant Renderers for HyperForestKit & CashClawKit,
 * plus unified `renderHighQuantCanvas` dispatcher (<= 200 LOC).
 */

import { normalizeLang, t } from './qk-tui-glossary.mjs';
import { clampCols, fitLine } from './qk-tui-primitives.mjs';
import { buildBentoHeader, finalizeBentoRows, fmtSignedUsd, getPalette, joinHorizontal, renderBar, renderBox, renderBrailleSparkline, renderTable, splitWidths } from './qk-tui-bento.mjs';
import { buildBlotterRows, formatClosedPnl, formatOrderAge, renderClosedBadge, renderOpenBadge } from './qk-tui-blotter.mjs';
import { formatMoneyDelta, formatRateBadge } from './qk-tui-live.mjs';
import { renderAdminHighQuantCanvas, renderPolyHighQuantCanvas } from './qk-tui-quant-admin.mjs';

const fmtN = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toFixed(d) : 'n/a');

export function computeSlDistPct(side, entryPrice, stopPrice) {
  const entry = Number(entryPrice);
  const stop = Number(stopPrice);
  if (!Number.isFinite(entry) || !Number.isFinite(stop) || entry <= 0 || stop <= 0) return null;
  const s = String(side || '').toUpperCase();
  const pct = s === 'SHORT' || s === 'SELL' ? ((entry - stop) / entry) * 100 : ((stop - entry) / entry) * 100;
  return Number(pct.toFixed(2));
}

export function renderHyperForestHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env, orderFilter = 'all' } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const hf = state.hyperforest || {};
  const d = detail || {};
  const rec = d.records || {};
  const live = liveCtx.live || {};
  const series = live.series || {};
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const coins = (Array.isArray(d.coins) ? d.coins : []).filter((c) => c && typeof c === 'object');
  const dot = (ok) => (ok ? `${pal.green}●${pal.reset}` : `${pal.red}○${pal.reset}`);
  const rtCount = rec.totalRecords > 0 ? rec.closedRoundTrips : (hf.roundTrips ?? 0);
  const uwPct = rec.totalRecords > 0 ? ((rec.emergencyUnwinds / rec.totalRecords) * 100).toFixed(2) : fmtN(hf.unwindPct ?? 0, 2);
  const isMed = !compact && width >= 88;

  const lines = [...buildBentoHeader('hyperforest', `${pal.accent}${pal.bold}[SHADOW $0]${pal.reset}`, timeStr, pulse, busyText, width, pal, norm, state.entitledKits)];
  const remH = Math.max(8, targetRows - lines.length - 2);
  const topH = Math.max(8, Math.min(13, Math.floor(remH * 0.42)));
  const botH = Math.max(6, remH - topH);

  const mCols = isMed ? splitWidths(width, [48, 52]) : [width];
  const spW = Math.max(8, mCols[0] - 24);
  const pnlCol = (rec.cumNetPnlUsd ?? 0) >= 0 ? pal.green : pal.red;
  const eqSeries = Array.isArray(rec.equitySeries) && rec.equitySeries.length > 0 ? rec.equitySeries : series.hfRate;
  const ledgerBody = [
    `${pal.muted}EQUITY/CYC${pal.reset} ${pal.text}${pal.bold}$${fmtN(d.equityUsd ?? 0)}${pal.reset} ${pal.muted}│ Cyc ${d.cycles ?? 0} ${formatRateBadge(live.hfCyc)} │ seq #${d.seq ?? 0}${pal.reset}`,
    `${pal.muted}EQ CURVE  ${pal.reset} ${pnlCol}${fmtSignedUsd(rec.cumNetPnlUsd ?? 0, 3).padStart(8)}${pal.reset} ${renderBrailleSparkline(eqSeries, spW, pal, 'amber')}`,
    `${pal.muted}PROMOTE RT${pal.reset} ${renderBar(rtCount, 50, Math.max(8, mCols[0] - 26), pal)} ${rtCount}/50`,
    `${pal.muted}RECORDS   ${pal.reset} ${pal.text}${rec.totalRecords ?? 0}${pal.reset} ${pal.muted}│ Unwind ${rec.emergencyUnwinds ?? 0} (${uwPct}%) │ Delta ${rec.deltaAlerts ?? 0}${pal.reset}`,
    `${pal.muted}CUM PNL   ${pal.reset} ${pnlCol}${fmtSignedUsd(rec.cumNetPnlUsd ?? 0, 4)}${pal.reset} ${pal.muted}│ MaxResid ${fmtN(rec.maxResidual ?? 0, 6)} │ P0 ${hf.p0Count ?? 0}${pal.reset}`,
    `${pal.muted}HEARTBEAT ${pal.reset} ${pal.text}${d.heartbeatAgeText || 'n/a'}${pal.reset} ${pal.muted}│ OpenPairs ${d.openPairsCount ?? 0} │ Kill ${d.killFlag ? 'ON' : 'OFF'}${pal.reset}`,
  ];
  const venueRows = coins.map((c) => {
    const netStr = c.netEdgeBps !== null && c.netEdgeBps !== undefined
      ? `${c.netEdgeBps >= 0 ? pal.green : pal.red}${c.netEdgeBps >= 0 ? '+' : ''}${fmtN(c.netEdgeBps, 1)}bp${pal.reset}`
      : `${pal.muted}n/a${pal.reset}`;
    return {
      sym: `${pal.text}${c.symbol || 'SYM'}${pal.reset}`, bn: dot(c.binance), by: dot(c.bybit), hl: dot(c.hyperliquid),
      edge: `${pal.accent}+${fmtN(c.maxEdgeBps ?? 0, 1)}bp${pal.reset}`,
      net: netStr,
      veto: `${c.vetoShort === 'PASS' ? pal.green : pal.muted}${c.vetoShort || c.lastVeto || 'none'}${pal.reset}`,
    };
  });
  const venueCols = [
    { key: 'sym', label: 'SYM', width: 5 }, { key: 'bn', label: 'BN', width: 2 }, { key: 'by', label: 'BY', width: 2 },
    { key: 'hl', label: 'HL', width: 2 }, { key: 'edge', label: 'PEAK', width: 8, align: 'right' },
    { key: 'net', label: 'NET_NOW', width: 8, align: 'right' }, { key: 'veto', label: 'REASON', width: 12 },
  ];
  if (isMed) {
    lines.push(...joinHorizontal([
      renderBox('1. DOUBLE-ENTRY LEDGER & GATE', ledgerBody, mCols[0], topH, pal),
      renderBox('2. 3-VENUE QUOTE & SPREAD MATRIX', renderTable(venueCols, venueRows, mCols[1] - 4, topH - 2, pal), mCols[1], topH, pal),
    ]));
  } else {
    lines.push(...renderBox('1. HYPERFOREST LEDGER', ledgerBody, width, topH, pal));
  }

  const nowMs = state.nowMs || Date.now();
  const pulseOn = live.pulseOn ?? (Math.floor(nowMs / 1000) % 2 === 0);
  const openPairsObj = d.openPairs && typeof d.openPairs === 'object' ? d.openPairs : {};
  const openHfRows = Object.entries(openPairsObj).map(([k, op]) => ({
    id: `hf:${k}`, market: String(op?.symbol || k), side: String(op?.side || 'HEDGE'),
    sizeLabel: op?.notional_usd ? `$${Number(op.notional_usd).toFixed(0)}` : 'PAIR',
    entryPrice: Number(op?.entry_price ?? op?.entry_spread_bps ?? 0),
    mtmUsd: Number(op?.mtm_usd ?? op?.unrealized_pnl_usd ?? 0), tsMs: Number(op?.opened_at_ms ?? op?.ts_ms ?? 0),
  }));
  const tail = (Array.isArray(rec.tail) ? rec.tail : []).filter((r) => r && typeof r === 'object' && (r.is_round_trip === true || /CLOSE|EXIT/i.test(String(r.action || r.event || '')))).slice().reverse();
  const closedHfRows = tail.map((r) => ({
    id: `hfr:${r.id || r.trade_id || `${r.symbol || 'p'}:${r.ts_ms || r.ts || ''}`}`,
    market: String(r.symbol || r.pair || 'PAIR'), side: String(r.action || r.event || 'CLOSE').toUpperCase().slice(0, 5),
    sizeLabel: r.edge_bps !== undefined ? `+${fmtN(r.edge_bps, 1)}bp` : '-', entryPrice: Number(r.double_entry_residual ?? 0),
    pnlUsd: Number(r.net_pnl_usd ?? r.pnl_usd ?? 0), tsMs: Number(r.ts_ms || (r.ts ? Date.parse(r.ts) : 0)),
  }));
  const hfBlotter = buildBlotterRows({ openRows: openHfRows, closedRows: closedHfRows, filter: orderFilter, maxRows: Math.max(2, botH - 3), pulseOn, flashIds: live.flashIds, nowMs, pal, digits: 4 });
  const tapeCols = [
    { key: 'stat', label: 'STAT', width: 7 }, { key: 'mkt', label: 'SYMBOL', width: 10 }, { key: 'side', label: 'ACT', width: 6 },
    { key: 'size', label: 'EDGE/SZ', width: 9, align: 'right' }, { key: 'entry', label: 'RESID', width: 8, align: 'right' },
    { key: 'pnl', label: 'NET_PNL', width: 13, align: 'right' }, { key: 'age', label: 'AGE', width: 5, align: 'right' },
  ];
  lines.push(...renderBox(`3. EXECUTION TAPE [o:${orderFilter.toUpperCase()} · ${openHfRows.length} OPEN · ${tail.length} CLOSED (WR ${hfBlotter.wrPct}%)]`, renderTable(tapeCols, hfBlotter.rows, width - 4, botH - 2, pal), width, botH, pal));
  lines.push(fitLine(` ${pal.text}${pal.bold}HF SOPs: [1] 3-Venue Status  [2] Kill HF (2-step)  [3] Promote Check  [4] Near-Miss R&D  [5] Backup WAL${pal.reset}`, width));
  lines.push(fitLine(` ${pal.muted}${t(norm, 'ctrlBar')}${pal.reset}`, width));
  return finalizeBentoRows(lines, width, rows);
}

export function renderCashClawHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const d = detail || {};
  const live = liveCtx.live || {};
  const series = live.series || {};
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const positions = (Array.isArray(d.positions) ? d.positions : []).filter((p) => p && typeof p === 'object');
  const bots = (Array.isArray(d.bots) ? d.bots : []).filter((b) => b && typeof b === 'object');
  const mtm = Number(d.openMtmUsd ?? 0);
  const mtmCol = mtm >= 0 ? pal.green : pal.red;
  const anBinhLeft = d.anBinhUntilMs > (state.nowMs || Date.now()) ? `${Math.ceil((d.anBinhUntilMs - (state.nowMs || Date.now())) / 60_000)}m` : 'OFF';
  const regime = d.regimeAdvisor?.regime || d.regimeAdvisor?.posture || 'n/a';
  const tickSym = d.tickerHeartbeat?.symbols ? Object.keys(d.tickerHeartbeat.symbols).length : d.tickerHeartbeat?.count ?? 'n/a';
  const isMed = !compact && width >= 88;

  const lines = [...buildBentoHeader('cashclaw', `${pal.accent}${pal.bold}[FROZEN PAPER $0]${pal.reset}`, timeStr, pulse, busyText, width, pal, norm, state.entitledKits)];
  const remH = Math.max(8, targetRows - lines.length - 2);
  const topH = Math.max(7, Math.min(11, Math.floor(remH * 0.36)));
  const botH = Math.max(6, remH - topH);

  const mCols = isMed ? splitWidths(width, [44, 56]) : [width];
  const spW = Math.max(8, mCols[0] - 24);
  const riskBody = [
    `${pal.muted}EQUITY/MTM${pal.reset} ${pal.text}${pal.bold}$${fmtN(d.equityUsd ?? 0)}${pal.reset}  ${mtmCol}${pal.bold}${fmtSignedUsd(mtm)}${pal.reset} ${formatMoneyDelta(live.mtmDelta)}`,
    `${pal.muted}MTM 60s   ${pal.reset} ${renderBrailleSparkline(series.mtm, spW + 8, pal, mtm >= 0 ? 'green' : 'red')}`,
    `${pal.muted}DRAWDOWN  ${pal.reset} ${renderBar(d.mtmDdPct ?? 0, 3, Math.max(8, mCols[0] - 26), pal, { warnRatio: 0.66, critRatio: 1 })} ${fmtN(d.mtmDdPct ?? 0)}%/3%`,
    `${pal.muted}POSTURE   ${pal.reset} ${pal.text}${d.posture || 'PAPER_LAB'}${pal.reset} ${pal.muted}│ Peak $${fmtN(d.peakEquityUsd ?? 0)} │ UTC00 $${fmtN(d.equityAtUtcMidnight ?? 0)}${pal.reset}`,
    `${pal.muted}REGIME    ${pal.reset} ${pal.text}${regime}${pal.reset} ${pal.muted}│ TickHB ${tickSym} │ AnBinh ${anBinhLeft} │ Pause ${d.pauseFlag ? 'ON' : 'OFF'}${pal.reset}`,
  ];
  const ccNowMs = state.nowMs || Date.now();
  const ccPulseOn = live.pulseOn ?? (Math.floor(ccNowMs / 1000) % 2 === 0);
  const ccClosed = (Array.isArray(d.recentClosed) ? d.recentClosed : []).filter((c) => c && typeof c === 'object');
  const posRows = [
    ...positions.map((p) => {
      const s = String(p.side || 'OPEN').toUpperCase();
      const slPct = computeSlDistPct(s, p.entryPrice, p.stopPrice);
      const slStr = slPct !== null ? `${slPct >= 0 ? pal.green : pal.amber}${slPct >= 0 ? '+' : ''}${slPct.toFixed(2)}%${pal.reset}` : 'n/a';
      return {
        stat: renderOpenBadge(ccPulseOn, pal), sym: p.symbol || 'SYM',
        side: s === 'LONG' ? `${pal.green}${s}${pal.reset}` : `${pal.red}${s}${pal.reset}`,
        qty: fmtN(p.qty, 3), avg: fmtN(p.entryPrice, 4), dist: slStr, age: formatOrderAge(p.openedAtMs, ccNowMs),
      };
    }),
    ...ccClosed.slice(0, 3).map((c) => ({
      stat: renderClosedBadge(c.pnlUsd ?? c.pnl ?? 0, pal), sym: c.symbol || 'SYM',
      side: `${pal.muted}${String(c.side || 'CLS').toUpperCase()}${pal.reset}`,
      qty: fmtN(c.qty, 3), avg: fmtN(c.exitPrice ?? c.entryPrice, 4),
      dist: formatClosedPnl(c.pnlUsd ?? c.pnl ?? 0, pal, 2), age: formatOrderAge(c.closedAtMs, ccNowMs),
    })),
  ];
  const posCols = [
    { key: 'stat', label: 'STAT', width: 7 }, { key: 'sym', label: 'SYMBOL', width: 10 }, { key: 'side', label: 'SIDE', width: 5 },
    { key: 'qty', label: 'QTY', width: 7, align: 'right' }, { key: 'avg', label: 'AVG_PX', width: 8, align: 'right' },
    { key: 'dist', label: 'SL/PNL', width: 10, align: 'right' }, { key: 'age', label: 'AGE', width: 4, align: 'right' },
  ];
  if (isMed) {
    lines.push(...joinHorizontal([
      renderBox('1. PORTFOLIO RISK & MTM (60s BRAILLE)', riskBody, mCols[0], topH, pal),
      renderBox(`2. LIVE POSITION BLOTTER (${positions.length} OPEN · ${ccClosed.length} recent closed)`, renderTable(posCols, posRows, mCols[1] - 4, topH - 2, pal), mCols[1], topH, pal),
    ]));
  } else {
    lines.push(...renderBox('1. CASHCLAW RISK & POSITIONS', [...riskBody.slice(0, 3), ...renderTable(posCols, posRows, width - 4, Math.max(2, topH - 5), pal)], width, topH, pal));
  }

  const botRows = bots.map((b) => ({
    id: String(b.botId || b.id || 'bot'), ter: String(b.terrain || b.regime || 'FLAT'),
    act: String(b.action || 'HOLD'), reason: String(b.reason || 'idle'),
  }));
  const botCols = [{ key: 'id', label: 'BOT_ID', width: 20 }, { key: 'ter', label: 'TERRAIN', width: 12 }, { key: 'act', label: 'ACTION', width: 10 }, { key: 'reason', label: 'REASON', width: 32 }];
  lines.push(...renderBox(`3. BINH PHAP SUB-BOT ENGINE MATRIX (${bots.length} bots)`, renderTable(botCols, botRows, width - 4, botH - 2, pal), width, botH, pal));
  lines.push(fitLine(` ${pal.text}${pal.bold}CC SOPs: [1] Paper Posture  [2] Pause CC (2-step)  [3] Secrets 0600  [4] Scorecard  [5] Backup DB${pal.reset}`, width));
  lines.push(fitLine(` ${pal.muted}${t(norm, 'ctrlBar')}${pal.reset}`, width));
  return finalizeBentoRows(lines, width, rows);
}

export function renderHighQuantCanvas(kit, state, detail, opts) {
  if (kit === 'poly') return renderPolyHighQuantCanvas(state, detail, opts);
  if (kit === 'hyperforest') return renderHyperForestHighQuantCanvas(state, detail, opts);
  if (kit === 'cashclaw') return renderCashClawHighQuantCanvas(state, detail, opts);
  return renderAdminHighQuantCanvas(state, opts);
}
