/**
 * qk-tui-quant-admin.mjs — 4-Tier 2D Bento Grid High-Quant Renderers for Admin Fleet & PolyKit.
 *
 * Uses btop/qterm visual grammar (rounded borders, TrueColor/256-color palette, aligned
 * columnar tables, 60s Braille sparklines, and dynamic proportional height fill).
 */

import { normalizeLang, t } from './qk-tui-glossary.mjs';
import { clampCols, fitLine } from './qk-tui-primitives.mjs';
import { buildBentoHeader, finalizeBentoRows, fmtSignedUsd, getPalette, joinHorizontal, renderBar, renderBox, renderBrailleSparkline, renderTable, splitWidths } from './qk-tui-bento.mjs';
import { formatMoneyDelta, formatRateBadge } from './qk-tui-live.mjs';

const fmtN = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toFixed(d) : 'n/a');
const fmtK = (n) => { const v = Number(n) || 0; return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(v); };

export function renderAdminHighQuantCanvas(state, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const live = liveCtx.live || {};
  const series = live.series || {};
  const polyD = liveCtx.polyDetail || {};
  const hfD = liveCtx.hfDetail || {};
  const ccD = liveCtx.ccDetail || {};
  const hfRec = hfD.records || {};
  const d = state.dossier || {};
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const isWide = !compact && width >= 120;
  const isMed = !compact && width >= 88;
  const modeTag = `${state.isLive ? `${pal.red}${pal.bold}[LIVE]` : `${pal.accent}${pal.bold}[PAPER $0]`}${pal.reset} ${pal.muted}BRK:${pal.reset}${state.killAllActive ? `${pal.red}TRIP` : `${pal.green}OPEN`}${pal.reset}`;
  const lines = [...buildBentoHeader('admin', modeTag, timeStr, pulse, busyText, width, pal, norm, state.entitledKits)];

  const mtm = Number(ccD.openMtmUsd ?? 0);
  const mtmCol = mtm >= 0 ? pal.green : pal.red;
  const rtTotal = state.hyperforest?.roundTrips ?? hfRec.closedRoundTrips ?? 0;
  const uwPct = hfRec.totalRecords > 0 ? ((hfRec.emergencyUnwinds / hfRec.totalRecords) * 100).toFixed(1) : fmtN(state.hyperforest?.unwindPct ?? 0, 1);
  const heroDefs = [
    ['EQUITY / PAPER MTM', [`${pal.text}${pal.bold}$${fmtN(ccD.equityUsd ?? 0)}${pal.reset}  ${mtmCol}${pal.bold}${fmtSignedUsd(mtm)}${pal.reset} ${formatMoneyDelta(live.mtmDelta)}`, `${pal.muted}Peak $${fmtN(ccD.peakEquityUsd ?? 0)} │ Pos ${(ccD.positions || []).length} │ $0 LOCK${pal.reset}`]],
    ['PORTFOLIO RISK & DD', [`${pal.text}DD ${fmtN(ccD.mtmDdPct ?? 0)}%${pal.reset} ${renderBar(ccD.mtmDdPct ?? 0, 3, 8, pal, { warnRatio: 0.66, critRatio: 1 })} ${pal.muted}/3%${pal.reset}`, `${pal.muted}P0:${(d.fastTrackBugsP0 || []).length} │ Drift:${(d.statDriftClusters || []).length} │ Nodes:${(state.nodes || []).length}${pal.reset}`]],
    ['POLYKIT EDGE & GATE', [`${pal.text}N=${state.poly?.resolvedN ?? 0}/30${pal.reset} ${renderBar(state.poly?.resolvedN ?? 0, 30, 8, pal)} ${pal.muted}B:${state.poly?.brier !== null && state.poly?.brier !== undefined ? fmtN(state.poly.brier, 3) : 'n/a'}${pal.reset}`, `${pal.muted}WS ${fmtK(polyD.wsMessages)} ${formatRateBadge(live.ws)} │ Mkts ${polyD.trackedMarkets ?? 0}${pal.reset}`]],
    ['HYPERFOREST 3-VENUE', [`${pal.text}RT=${rtTotal}/50${pal.reset} ${renderBar(rtTotal, 50, 8, pal)} ${pal.muted}UW ${uwPct}%${pal.reset}`, `${pal.muted}Edge +${fmtN(state.hyperforest?.maxNearMissEdgeBps ?? 0, 1)}bp │ PnL ${fmtSignedUsd(hfRec.cumNetPnlUsd ?? 0, 3)}${pal.reset}`]],
  ];

  if (isWide) {
    const ws = splitWidths(width, [1, 1, 1, 1]);
    lines.push(...joinHorizontal(heroDefs.map(([tt, b], i) => renderBox(tt, b, ws[i], 4, pal))));
  } else if (isMed && targetRows >= 28) {
    const ws = splitWidths(width, [1, 1]);
    lines.push(...joinHorizontal([renderBox(heroDefs[0][0], heroDefs[0][1], ws[0], 4, pal), renderBox(heroDefs[1][0], heroDefs[1][1], ws[1], 4, pal)]));
    lines.push(...joinHorizontal([renderBox(heroDefs[2][0], heroDefs[2][1], ws[0], 4, pal), renderBox(heroDefs[3][0], heroDefs[3][1], ws[1], 4, pal)]));
  } else {
    lines.push(...renderBox('KPI SUMMARY', heroDefs.map((h) => h[1][0]), width, 6, pal));
  }

  const remH = Math.max(8, targetRows - lines.length - 2);
  const midH = Math.max(4, Math.min(13, Math.floor(remH * 0.42)));
  const botH = Math.max(3, remH - midH);
  const coins = (Array.isArray(hfD.coins) ? hfD.coins : []).filter((c) => c && typeof c === 'object');
  const dot = (ok) => (ok ? `${pal.green}●${pal.reset}` : `${pal.red}○${pal.reset}`);
  const midCols = isWide ? splitWidths(width, [34, 33, 33]) : isMed ? splitWidths(width, [50, 50]) : [width];
  const sparkW = Math.max(8, midCols[0] - 24);
  const sparkBody = [
    `${pal.muted}MTM${pal.reset} ${mtmCol}${fmtSignedUsd(mtm).padStart(9)}${pal.reset} ${renderBrailleSparkline(series.mtm, sparkW, pal, mtm >= 0 ? 'green' : 'red')}`,
    `${pal.muted}WS ${pal.reset} ${pal.text}${`${Math.round(live.ws?.ratePerSec || 0)}/s`.padStart(9)}${pal.reset} ${renderBrailleSparkline(series.wsRate, sparkW, pal, 'accent')}`,
    `${pal.muted}BN ${pal.reset} ${pal.text}${`${Math.round(live.bn?.ratePerSec || 0)}/s`.padStart(9)}${pal.reset} ${renderBrailleSparkline(series.bnRate, sparkW, pal, 'title')}`,
    `${pal.muted}HF ${pal.reset} ${pal.text}${`${(live.hfCyc?.ratePerSec || 0).toFixed(1)}/s`.padStart(9)}${pal.reset} ${renderBrailleSparkline(series.hfRate, sparkW, pal, 'amber')}`,
    `${pal.muted}POLY GATE${pal.reset} ${renderBar(state.poly?.resolvedN ?? 0, 30, Math.max(6, midCols[0] - 26), pal)} ${state.poly?.resolvedN ?? 0}/30`,
    `${pal.muted}HF   GATE${pal.reset} ${renderBar(rtTotal, 50, Math.max(6, midCols[0] - 26), pal)} ${rtTotal}/50`,
  ];
  const venueRows = coins.map((c) => ({
    sym: `${pal.text}${c.symbol || 'SYM'}${pal.reset}`, bn: dot(c.binance), by: dot(c.bybit), hl: dot(c.hyperliquid),
    edge: `${pal.accent}+${fmtN(c.maxEdgeBps ?? 0, 1)}bp${pal.reset}`, bar: renderBar(c.maxEdgeBps ?? 0, 40, 6, pal),
    veto: `${pal.muted}${String(c.lastVeto || 'none').replace('EDGE_OR_BOOK_', '').slice(0, 8)}${pal.reset}`,
  }));
  const venueCols = [{ key: 'sym', label: 'SYM', width: 5 }, { key: 'bn', label: 'BN', width: 2 }, { key: 'by', label: 'BY', width: 2 }, { key: 'hl', label: 'HL', width: 2 }, { key: 'edge', label: 'EDGE', width: 8, align: 'right' }, { key: 'bar', label: 'DEPTH', width: 6 }, { key: 'veto', label: 'VETO', width: 8 }];
  const fleetRows = (Array.isArray(state.nodes) ? state.nodes : []).filter((n) => n && typeof n === 'object').map((n) => ({
    node: `${n.ageLevel === 'CRITICAL' ? pal.red : pal.green}●${pal.reset} ${n.nodeId || 'node'}`,
    age: `${pal.muted}${String(n.ageText || 'n/a').slice(0, 8)}${pal.reset}`, n: String(n.poly?.resolvedN ?? 0), rt: String(n.hfRoundTrips ?? 0),
    dd: `${fmtN(n.ccDdPct ?? 0, 2)}%`, p0: n.p0Count > 0 ? `${pal.red}${n.p0Count}${pal.reset}` : `${pal.green}0${pal.reset}`,
  }));
  const fleetCols = [{ key: 'node', label: 'NODE', width: 13 }, { key: 'age', label: 'AGE', width: 8 }, { key: 'n', label: 'N', width: 3, align: 'right' }, { key: 'rt', label: 'RT', width: 3, align: 'right' }, { key: 'dd', label: 'DD%', width: 6, align: 'right' }, { key: 'p0', label: 'P0', width: 2, align: 'right' }];

  if (isWide) {
    const fleetTbl = renderTable(fleetCols, fleetRows, midCols[2] - 4, Math.max(2, midH - 4), pal);
    fleetTbl.push(`${pal.muted}SupVar:${d.suppressedCounts?.varianceInsufficientN ?? 0} │ NearMiss:${(d.nearMissClusters || []).length} │ Drift:${(d.statDriftClusters || []).length}${pal.reset}`);
    lines.push(...joinHorizontal([
      renderBox('1. LIVE SPARKLINES (60s BRAILLE)', sparkBody, midCols[0], midH, pal),
      renderBox('2. 3-VENUE SPREAD MATRIX (BN·BY·HL)', renderTable(venueCols, venueRows, midCols[1] - 4, midH - 2, pal), midCols[1], midH, pal),
      renderBox('3. M1 FLEET & R&D ANTI-OVERFIT', fleetTbl, midCols[2], midH, pal),
    ]));
  } else if (isMed) {
    lines.push(...joinHorizontal([
      renderBox('1. LIVE SPARKLINES (60s)', sparkBody, midCols[0], midH, pal),
      renderBox('2. 3-VENUE SPREADS', renderTable(venueCols, venueRows, midCols[1] - 4, midH - 2, pal), midCols[1], midH, pal),
    ]));
  } else {
    lines.push(...renderBox('1. LIVE TELEMETRY & 3-VENUE', [...sparkBody.slice(0, 3), ...renderTable(venueCols, venueRows, width - 4, Math.max(2, midH - 5), pal)], width, midH, pal));
  }

  const posRows = [
    ...(Array.isArray(ccD.positions) ? ccD.positions : []).filter((p) => p && typeof p === 'object').map((p) => {
      const s = String(p.side || 'OPEN').toUpperCase();
      const sl = p.entryPrice > 0 && p.stopPrice > 0 ? (((s === 'SHORT' || s === 'SELL' ? p.entryPrice - p.stopPrice : p.stopPrice - p.entryPrice) / p.entryPrice) * 100).toFixed(2) : null;
      return { kit: `${pal.accent}CC${pal.reset}`, sym: p.symbol || 'SYM', side: s === 'LONG' ? `${pal.green}${s}${pal.reset}` : `${pal.red}${s}${pal.reset}`, qty: fmtN(p.qty, 3), avg: fmtN(p.entryPrice, 2), sl: sl !== null ? `${Number(sl) < 0 ? pal.amber : pal.green}${sl}%${pal.reset}` : 'n/a' };
    }),
    ...(Array.isArray(polyD.watchPositions) ? polyD.watchPositions : []).filter((w) => w && (typeof w === 'string' || typeof w === 'object')).map((w) => ({
      kit: `${pal.title}POLY${pal.reset}`, sym: typeof w === 'string' ? w : (w.slug || w.marketId || 'mkt'),
      side: typeof w === 'object' ? String(w.side || 'WATCH') : 'WATCH', qty: '-', avg: typeof w === 'object' ? fmtN(w.price ?? w.entryPrice, 3) : '-', sl: typeof w === 'object' && w.edgeBps !== undefined ? `+${fmtN(w.edgeBps, 0)}bp` : '-',
    })),
  ];
  const posCols = [{ key: 'kit', label: 'KIT', width: 4 }, { key: 'sym', label: 'SYMBOL', width: 14 }, { key: 'side', label: 'SIDE', width: 5 }, { key: 'qty', label: 'QTY', width: 7, align: 'right' }, { key: 'avg', label: 'AVG', width: 9, align: 'right' }, { key: 'sl', label: 'SL/EV', width: 8, align: 'right' }];
  const tapeRows = [
    ...(Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : []).filter((b) => b && typeof b === 'object').map((b) => ({ tag: `${pal.red}[P0]${pal.reset}`, src: `${b.kit || 'kit'}/${b.nodeId || 'node'}`, msg: `${b.eventType || 'BUG'} ▸ ${b.rootCauseTag || ''}` })),
    ...(Array.isArray(hfRec.tail) ? hfRec.tail : []).filter((r) => r && typeof r === 'object').slice().reverse().map((r) => { const p = Number(r.net_pnl_usd ?? r.pnl_usd ?? 0); return { tag: `${pal.accent}[${String(r.action || 'HF').toUpperCase().slice(0, 5)}]${pal.reset}`, src: `HF/${r.symbol || 'PAIR'}`, msg: `pnl=${p >= 0 ? pal.green : pal.red}${fmtSignedUsd(p, 4)}${pal.reset} resid=${fmtN(r.double_entry_residual ?? 0, 5)}` }; }),
    ...(Array.isArray(d.nearMissClusters) ? d.nearMissClusters : []).filter((m) => m && typeof m === 'object').map((m) => ({ tag: `${pal.amber}[MISS]${pal.reset}`, src: `HF/${m.symbol || m.instrument || 'pair'}`, msg: `maxEdge=+${fmtN(m.maxObservedEdgeBps ?? 0, 2)}bp (thin book)` })),
    ...(Array.isArray(polyD.linterTail) ? polyD.linterTail : []).filter((e) => e && typeof e === 'object').slice().reverse().map((e) => ({ tag: `${pal.muted}[LINT]${pal.reset}`, src: 'POLY', msg: `${e.code || e.rule || 'lint'} ${e.message || ''}` })),
  ];
  const tapeCols = [{ key: 'tag', label: 'TAG', width: 7 }, { key: 'src', label: 'SOURCE', width: 15 }, { key: 'msg', label: 'DETAIL', width: 32 }];

  if (isMed) {
    const bCols = splitWidths(width, [48, 52]);
    lines.push(...joinHorizontal([
      renderBox(`4. OPEN POSITIONS & WATCH BLOTTER (${posRows.length})`, renderTable(posCols, posRows, bCols[0] - 4, botH - 2, pal), bCols[0], botH, pal),
      renderBox(`5. LIVE EXECUTION / EXCEPTION / NEAR-MISS TAPE (${tapeRows.length})`, renderTable(tapeCols, tapeRows, bCols[1] - 4, botH - 2, pal), bCols[1], botH, pal),
    ]));
  } else {
    lines.push(...renderBox(`4. LIVE BLOTTER & TAPE (${posRows.length}/${tapeRows.length})`, renderTable(tapeCols, tapeRows, width - 4, botH - 2, pal), width, botH, pal));
  }

  lines.push(fitLine(` ${pal.text}${pal.bold}${t(norm, 'sopBar')}${pal.reset}`, width));
  lines.push(fitLine(` ${pal.muted}${t(norm, 'ctrlBar')}${pal.reset}`, width));
  return finalizeBentoRows(lines, width, rows);
}

export function renderPolyHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const poly = state.poly || {};
  const d = detail || {};
  const live = liveCtx.live || {};
  const series = live.series || {};
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const isMed = !compact && width >= 88;
  const lines = [...buildBentoHeader('poly', `${pal.accent}${pal.bold}[PAPER $0]${pal.reset}`, timeStr, pulse, busyText, width, pal, norm, state.entitledKits)];

  const remH = Math.max(8, targetRows - lines.length - 2);
  const topH = Math.max(7, Math.min(10, Math.floor(remH * 0.34)));
  const botH = Math.max(6, remH - topH);
  const watch = (Array.isArray(d.watchPositions) ? d.watchPositions : []).filter((w) => typeof w === 'string' || (w && typeof w === 'object'));
  const linter = (Array.isArray(d.linterTail) ? d.linterTail : []).filter((e) => e && typeof e === 'object');
  const mCols = isMed ? splitWidths(width, [50, 50]) : [width];
  const spW = Math.max(8, mCols[0] - 24);
  const leftBody = [
    `${pal.muted}PID/EPOCH${pal.reset} ${pal.text}${d.pid ?? 'off'} │ ${d.epochLabel || 'default'} │ ${d.mode}${pal.reset}`,
    `${pal.muted}WS STREAM${pal.reset} ${pal.text}${fmtK(d.wsMessages).padStart(7)}${pal.reset} ${renderBrailleSparkline(series.wsRate, spW, pal, 'accent')}`,
    `${pal.muted}BN TICKS ${pal.reset} ${pal.text}${fmtK(d.binanceTicks).padStart(7)}${pal.reset} ${renderBrailleSparkline(series.bnRate, spW, pal, 'title')}`,
    `${pal.muted}MKTS/OPEN${pal.reset} ${pal.text}${d.trackedMarkets ?? 0} mkts │ ${d.openTrades ?? 0} open │ Skip ${d.skipActive ?? 0}/${d.skipTotal ?? 0}${pal.reset}`,
    `${pal.muted}QWEN4 AI ${pal.reset} ${pal.text}${d.qwenCalibrations ?? 0} calibs │ Sniper ${d.sniperEntries ?? 0} │ HB ${d.heartbeatAgeText || 'n/a'}${pal.reset}`,
  ];
  const rightBody = [
    `${pal.muted}REALIZED ${pal.reset} ${pal.text}${pal.bold}$${fmtN(poly.realizedPnlUsd ?? 0)}${pal.reset} ${pal.muted}(N=${poly.resolvedN ?? 0}/30 · P0=${poly.p0Count ?? 0})${pal.reset}`,
    `${pal.muted}BRIER/CLV${pal.reset} ${pal.text}${poly.brier !== null && poly.brier !== undefined ? fmtN(poly.brier, 4) : 'n/a'}${pal.reset} ${pal.muted}(<0.20) │ CLV ${poly.avgClvBps !== null && poly.avgClvBps !== undefined ? `${fmtN(poly.avgClvBps, 1)}bp` : 'n/a'}${pal.reset}`,
    `${pal.muted}LIVE GATE${pal.reset} ${renderBar(poly.resolvedN ?? 0, 30, Math.max(8, (mCols[1] || width) - 26), pal)} ${poly.resolvedN ?? 0}/30`,
    `${pal.muted}HANDOFF  ${pal.reset} ${pal.text}#${d.sessionSeq ?? 'n/a'} ${d.lastMode || 'idle'}→${d.recommendedNextMode || 'hold'} │ zeroStreak=${d.consecutiveZeroTradeTurns ?? 0}${pal.reset}`,
    `${pal.muted}HUD EQ   ${pal.reset} ${pal.text}${d.hudState?.equityUsd !== undefined ? `$${fmtN(d.hudState.equityUsd)}` : 'n/a'}${pal.reset}`,
  ];
  if (isMed) lines.push(...joinHorizontal([renderBox('1. POLY DAEMON & STREAM (60s BRAILLE)', leftBody, mCols[0], topH, pal), renderBox('2. CALIBRATION & LIVE GATE', rightBody, mCols[1], topH, pal)]));
  else lines.push(...renderBox('1. POLYKIT HIGH-QUANT', [...leftBody.slice(0, 3), ...rightBody.slice(0, 2)], width, topH, pal));

  const wRows = watch.map((w) => (typeof w === 'string' ? { mkt: w, side: 'WATCH', px: '-', ev: '-' } : { mkt: w.slug || w.marketId || w.question || 'mkt', side: String(w.side || 'YES'), px: fmtN(w.price ?? w.entryPrice, 3), ev: `+${fmtN(w.edgeBps ?? w.evBps, 1)}bp` }));
  const lRows = linter.slice().reverse().map((ev) => ({ ts: String(ev.ts || ev.timestamp || '').slice(11, 19) || 'n/a', sev: String(ev.severity || ev.level || 'INFO').toUpperCase(), code: String(ev.code || ev.rule || 'lint'), msg: String(ev.message || ev.detail || '') }));
  const wCols = [{ key: 'mkt', label: 'MARKET', width: 22 }, { key: 'side', label: 'SIDE', width: 6 }, { key: 'px', label: 'PX', width: 7, align: 'right' }, { key: 'ev', label: 'EDGE', width: 8, align: 'right' }];
  const lCols = [{ key: 'ts', label: 'TIME', width: 8 }, { key: 'sev', label: 'SEV', width: 5 }, { key: 'code', label: 'RULE', width: 12 }, { key: 'msg', label: 'MESSAGE', width: 24 }];
  if (isMed) {
    const bCols = splitWidths(width, [48, 52]);
    lines.push(...joinHorizontal([renderBox(`3. WATCH POSITIONS BLOTTER (${watch.length})`, renderTable(wCols, wRows, bCols[0] - 4, botH - 2, pal), bCols[0], botH, pal), renderBox(`4. QUANT-LINTER EVENT TAIL (${linter.length})`, renderTable(lCols, lRows, bCols[1] - 4, botH - 2, pal), bCols[1], botH, pal)]));
  } else {
    lines.push(...renderBox(`3. QUANT-LINTER TAIL (${linter.length})`, renderTable(lCols, lRows, width - 4, botH - 2, pal), width, botH, pal));
  }
  lines.push(fitLine(` ${pal.text}${pal.bold}POLY SOPs: [1] Health  [2] Stop/Kill (2-step)  [3] Live Gate  [4] R&D Dossier  [5] Backup DB${pal.reset}`, width));
  lines.push(fitLine(` ${pal.muted}${t(norm, 'ctrlBar')}${pal.reset}`, width));
  return finalizeBentoRows(lines, width, rows);
}
