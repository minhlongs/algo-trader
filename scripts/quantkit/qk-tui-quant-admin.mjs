/**
 * qk-tui-quant-admin.mjs — USMC Tactical Command Deck (OODA 3-Zone Focus Layout)
 * for Admin Fleet & PolyKit High-Quant Live (`<= 200 LOC`, 0 fake data).
 */

import { normalizeLang, t } from './qk-tui-glossary.mjs';
import { clampCols, fitLine } from './qk-tui-primitives.mjs';
import { buildBentoHeader, finalizeBentoRows, fmtSignedUsd, getPalette, joinHorizontal, renderBar, renderBox, renderBrailleSparkline, renderTable, splitWidths } from './qk-tui-bento.mjs';
import { buildCommanderVerdict, buildDataTrustBadges, buildGateMatrix, buildSeverityTape, filterActiveDriftClusters, formatCompactAge } from './qk-tui-command.mjs';
import { buildBlotterRows } from './qk-tui-blotter.mjs';
import { formatFreshnessLine, readPolyDataFreshness } from './qk-tui-freshness.mjs';
import { formatRateBadge } from './qk-tui-live.mjs';

const fmtN = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toFixed(d) : 'n/a');
const fmtK = (n) => { const v = Number(n) || 0; return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(v); };

export function renderAdminHighQuantCanvas(state, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env, tapeFilter = 'exc', orderFilter = 'all', zoomZone = 0 } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const nowMs = state.nowMs || Date.now();
  const live = liveCtx.live || {};
  const polyD = liveCtx.polyDetail || {};
  const hfD = liveCtx.hfDetail || {};
  const ccD = liveCtx.ccDetail || {};
  const hfRec = hfD.records || {};
  const d = state.dossier || {};
  const timeStr = new Date(nowMs).toTimeString().slice(0, 8);
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const isMed = !compact && width >= 88;
  const zoom = Number(zoomZone) || 0;

  const trust = buildDataTrustBadges(state, liveCtx, nowMs);
  const gates = buildGateMatrix(state, liveCtx);
  const verdict = buildCommanderVerdict(state, liveCtx, norm);
  const tape = buildSeverityTape(state, liveCtx, { filterMode: tapeFilter, orderFilter, pal });

  const modeTag = `${state.isLive ? `${pal.red}${pal.bold}[LIVE]` : `${pal.accent}${pal.bold}[PAPER $0]`}${pal.reset} ${pal.muted}[e:${tapeFilter === 'all' ? 'ALL' : 'EXC'}] [z:${zoom || 'ALL'}]${pal.reset}`;
  const lines = [...buildBentoHeader('admin', modeTag, timeStr, pulse, busyText, width, pal, norm, state.entitledKits)];

  // OODA Verdict Banner (border lights up red/amber on exception, green on nominal)
  const vCol = pal[verdict.borderKey] || pal.border;
  const trustLine = `TRUST: POLY:${trust.poly.label}(${trust.poly.age}) HF:${trust.hf.label}(${trust.hf.age})`;
  const vBody = [
    `${vCol}${pal.bold}[${verdict.code}]${pal.reset}  ${pal.text}${verdict.headline}${pal.reset}`,
    `${pal.accent}${pal.bold}NEXT ACTION ▸${pal.reset} ${pal.text}${verdict.nextAction}${pal.reset}  ${pal.muted}│  PROMOTE: POLY ${gates.poly.ready ? '[READY]' : `[LOCKED ${gates.poly.resolvedN}/30]`} · HF ${gates.hf.ready ? '[READY]' : `[LOCKED ${gates.hf.roundTrips}/50]`}${pal.reset}`,
  ];
  lines.push(...renderBox(`! COMMANDER VERDICT (OODA)  ·  ${trustLine}`, vBody, width, 4, pal, { borderColor: vCol, titleColor: vCol }));

  const remH = Math.max(8, targetRows - lines.length - 2);
  const coins = (Array.isArray(hfD.coins) ? hfD.coins : []).filter((c) => c && typeof c === 'object');
  const dot = (ok) => (ok === null || ok === undefined ? `${pal.muted}-${pal.reset}` : ok ? `${pal.green}●${pal.reset}` : `${pal.red}○${pal.reset}`);
  const chk = (ok) => (ok ? `${pal.green}[✓]${pal.reset}` : `${pal.red}[✗]${pal.reset}`);

  // Zone 1: Active Missions & Live Promotion Gates (PolyKit + HyperForest)
  const buildZone1 = (boxW, boxH) => {
    const hudTag = polyD.hudEquityUsd !== null && polyD.hudEquityUsd !== undefined
      ? `$${fmtN(polyD.hudEquityUsd, 0)} ${pal[trust.hud.colorKey]}[${trust.hud.label} ${trust.hud.age}]${pal.reset}`
      : `${pal.muted}n/a${pal.reset}`;
    const eqSeries = Array.isArray(hfRec.equitySeries) && hfRec.equitySeries.length > 0 ? hfRec.equitySeries : (live.series?.hfRate || []);
    const venueRows = coins.map((c) => {
      const netStr = c.netEdgeBps !== null && c.netEdgeBps !== undefined
        ? `${c.netEdgeBps >= 0 ? pal.green : pal.red}${c.netEdgeBps >= 0 ? '+' : ''}${fmtN(c.netEdgeBps, 1)}bp${pal.reset}`
        : `${pal.muted}n/a${pal.reset}`;
      const isOkWhy = c.vetoShort === 'PASS' || c.vetoShort === 'CARRY_OK';
      const whyCol = c.vetoShort === 'IN_POS' ? pal.accent : isOkWhy ? pal.green : pal.muted;
      return {
        sym: `${pal.text}${c.symbol || 'SYM'}${pal.reset}`, bn: dot(c.binance), by: dot(c.bybit), hl: dot(c.hyperliquid),
        peak: `${pal.accent}+${fmtN(c.maxEdgeBps ?? 0, 1)}bp${pal.reset}`, net: netStr,
        why: `${whyCol}${c.vetoShort || 'none'}${pal.reset}`,
      };
    });
    const vCols = [
      { key: 'sym', label: 'SYM', width: 5 }, { key: 'bn', label: 'BN', width: 2 }, { key: 'by', label: 'BY', width: 2 }, { key: 'hl', label: 'HL', width: 2 },
      { key: 'peak', label: 'PEAK', width: 8, align: 'right' }, { key: 'net', label: 'NET_NOW', width: 8, align: 'right' }, { key: 'why', label: 'REASON', width: 12 },
    ];
    const openSummary = polyD.activeOpenTrades !== null && polyD.activeOpenTrades !== undefined
      ? `${polyD.activeOpenTrades}a/${polyD.shadowOpenTrades ?? 0}s`
      : `${polyD.openTrades ?? 0} open`;
    const brierStr = gates.poly.brier !== null
      ? `${fmtN(gates.poly.brier, 3)}${gates.poly.brierN !== null && gates.poly.brierN !== undefined ? `(${gates.poly.brierN})` : ''}`
      : 'n/a';
    const body = [
      `${pal.text}${pal.bold}[1] POLYKIT${pal.reset} ${pal[trust.poly.colorKey]}[${trust.poly.label} ${trust.poly.age}]${pal.reset} ${pal.muted}[LOCAL] HUD:${pal.reset} ${hudTag}`,
      `    ${pal.muted}[FLEET]${pal.reset} N=${gates.poly.resolvedN}/30 ${renderBar(gates.poly.resolvedN, 30, 8, pal)} B:${brierStr} CLV:${gates.poly.clv !== null ? `${fmtN(gates.poly.clv, 1)}bp` : 'n/a'} P0:${gates.poly.p0}${chk(gates.poly.p0 === 0)}`,
      `    ${pal.muted}[LOCAL] WS ${fmtK(polyD.wsMessages)} ${formatRateBadge(live.ws)} │ ${polyD.trackedMarkets ?? 0}m · ${openSummary} │ Block:${pal.reset} ${pal.amber}${gates.poly.blockers.join(', ') || 'READY'}${pal.reset}`,
      `${pal.text}${pal.bold}[2] HYPERFOREST${pal.reset} ${pal[trust.hf.colorKey]}[${trust.hf.label} ${trust.hf.age}]${pal.reset} ${pal.muted}[LOCAL] PnL${pal.reset} ${(hfRec.cumNetPnlUsd ?? 0) >= 0 ? pal.green : pal.red}${fmtSignedUsd(hfRec.cumNetPnlUsd ?? 0, 3)}${pal.reset} ${renderBrailleSparkline(eqSeries, 8, pal, 'accent')}`,
      `    ${pal.muted}[LOCAL]${pal.reset} RT=${gates.hf.roundTrips}/50 ${renderBar(gates.hf.roundTrips, 50, 8, pal)} UW:${gates.hf.unwindPct}%${chk(gates.hf.unwindPct <= 2)} R:${fmtN(gates.hf.maxResidual, 4)}${chk(gates.hf.maxResidual <= 1e-6)} ${pal.muted}[FLEET]${pal.reset}P0:${gates.hf.p0}${chk(gates.hf.p0 === 0)}`,
      ...renderTable(vCols, venueRows, boxW - 4, Math.max(2, boxH - 7), pal),
    ];
    return renderBox('ZONE 1: ACTIVE MISSIONS & LIVE PROMOTION GATES', body, boxW, boxH, pal);
  };

  // Zone 2: Kill-Chain Risk Budget & Data Trust (+ Deprioritized Frozen CashClaw)
  const buildZone2 = (boxW, boxH) => {
    const nodeSummary = (Array.isArray(state.nodes) ? state.nodes : []).filter((n) => n && typeof n === 'object')
      .map((n) => `${n.ageLevel === 'CRITICAL' ? pal.red : pal.green}●${pal.reset}${String(n.nodeId || 'n').slice(0, 7)} ${formatCompactAge(n.exportedAtMs, nowMs)}`)
      .join(' · ') || 'none';
    const shaSource = Array.isArray(d.nodeSummaries) && d.nodeSummaries.length > 0 ? d.nodeSummaries : (Array.isArray(state.nodes) ? state.nodes : []);
    const distinctShas = [...new Set(shaSource.map((n) => String(n?.gitHeadSha || '').trim()).filter((s) => s && s !== 'unknown'))];
    const shaDriftTag = distinctShas.length > 1 ? `${pal.amber}${pal.bold}SHA DRIFT${pal.reset} ` : '';
    const mtm = Number(ccD.openMtmUsd ?? 0);
    const body = [
      `${pal.muted}BREAKER    ${pal.reset} ${state.killAllActive ? `${pal.red}${pal.bold}TRIPPED (HALTED)${pal.reset}` : `${pal.green}CLEAR (ARMED)${pal.reset}`} ${pal.muted}(Fleet)${pal.reset}`,
      `${pal.muted}P0 BUGS    ${pal.reset} ${(d.fastTrackBugsP0 || []).length > 0 ? `${pal.red}${pal.bold}${(d.fastTrackBugsP0 || []).length} ACTIVE [FIX NOW]${pal.reset}` : `${pal.green}0 CLEAN${pal.reset}`}`,
      `${pal.muted}STAT DRIFT ${pal.reset} ${filterActiveDriftClusters(d.statDriftClusters, state, liveCtx).length} active ${pal.muted}(${d.suppressedCounts?.varianceInsufficientN ?? 0} noise sup.)${pal.reset}`,
      `${pal.muted}HF UNWIND  ${pal.reset} ${renderBar(gates.hf.unwindPct, 2, 8, pal, { warnRatio: 0.5, critRatio: 1 })} ${gates.hf.unwindPct}%/2%`,
      `${pal.muted}HF RESIDUAL${pal.reset} ${fmtN(gates.hf.maxResidual, 6)} ${chk(gates.hf.maxResidual <= 1e-6)}`,
      `${pal.muted}NODE SYNC  ${pal.reset} ${shaDriftTag}${nodeSummary}`,
      `${pal.muted}── FROZEN PAPER LAB ($0 · DEPRIORITIZED) ──${pal.reset}`,
      `${pal.muted}CC [FROZEN] $${fmtN(ccD.equityUsd ?? 0, 0)}(${fmtSignedUsd(mtm, 0)}) DD ${fmtN(ccD.mtmDdPct ?? 0, 1)}% · ${(ccD.positions || []).length}p [c]${pal.reset}`,
    ];
    return renderBox('ZONE 2: KILL-CHAIN RISK & DATA TRUST', body, boxW, boxH, pal);
  };

  // Zone 3: Severity-Split Actionable Exceptions & Execution Tape
  const buildZone3 = (boxW, boxH) => {
    const tCols = [{ key: 'sev', label: 'SEV', width: 7 }, { key: 'src', label: 'SOURCE', width: 15 }, { key: 'ev', label: 'EVENT / FILL', width: 22 }, { key: 'msg', label: 'DETAIL / IMPACT', width: 36 }];
    const filterLbl = tapeFilter === 'all' ? `ALL (${tape.totalCount})` : `EXC+CLOSES (${tape.shownCount}/${tape.totalCount})`;
    return renderBox(`ZONE 3: ACTIONABLE TAPE [${filterLbl} · e=toggle, z=zoom]`, renderTable(tCols, tape.rows, boxW - 4, Math.max(2, boxH - 2), pal), boxW, boxH, pal);
  };

  if (zoom === 1) lines.push(...buildZone1(width, remH));
  else if (zoom === 2) lines.push(...buildZone2(width, remH));
  else if (zoom === 3) lines.push(...buildZone3(width, remH));
  else {
    const topH = Math.max(8, Math.min(14, Math.floor(remH * 0.56)));
    const botH = Math.max(4, remH - topH);
    if (isMed) {
      const zCols = splitWidths(width, [62, 38]);
      lines.push(...joinHorizontal([buildZone1(zCols[0], topH), buildZone2(zCols[1], topH)]));
    } else {
      lines.push(...buildZone1(width, topH));
    }
    lines.push(...buildZone3(width, botH));
  }

  lines.push(fitLine(` ${pal.text}${pal.bold}${t(norm, 'sopBar')}${pal.reset}`, width));
  lines.push(fitLine(` ${pal.muted}${t(norm, 'ctrlBar')}${pal.reset}`, width));
  return finalizeBentoRows(lines, width, rows);
}

export function renderPolyHighQuantCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env, orderFilter = 'all' } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const nowMs = state.nowMs || Date.now();
  const poly = state.poly || {};
  const d = detail || {};
  const live = liveCtx.live || {};
  const series = live.series || {};
  const trust = buildDataTrustBadges(state, { ...liveCtx, polyDetail: d }, nowMs);
  const timeStr = new Date(nowMs).toTimeString().slice(0, 8);
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const isMed = !compact && width >= 88;
  const lines = [...buildBentoHeader('poly', `${pal.accent}${pal.bold}[PAPER $0]${pal.reset}`, timeStr, pulse, busyText, width, pal, norm, state.entitledKits)];

  const remH = Math.max(8, targetRows - lines.length - 2);
  const topH = Math.max(remH >= 14 ? 8 : 7, Math.min(10, Math.floor(remH * 0.34)));
  const botH = Math.max(6, remH - topH);
  const watch = (Array.isArray(d.watchPositions) ? d.watchPositions : []).filter((w) => typeof w === 'string' || (w && typeof w === 'object'));
  const linter = (Array.isArray(d.linterTail) ? d.linterTail : []).filter((e) => e && typeof e === 'object');
  const mCols = isMed ? splitWidths(width, [50, 50]) : [width];
  const spW = Math.max(8, mCols[0] - 24);
  const eqVal = d.equityUsd ?? d.hudEquityUsd;
  const eqTrust = d.equitySource === 'daemon' ? trust.poly : trust.hud;
  const eqStr = eqVal !== null && eqVal !== undefined ? `$${fmtN(eqVal)} ${pal[eqTrust.colorKey]}[${eqTrust.label} ${eqTrust.age}]${pal.reset}` : `${pal.muted}awaiting daemon${pal.reset}`;
  const useDaemonEngine = Boolean(d.hudLegacyReplaced || d.daemonVersion || /maker-only/i.test(String(d.mode || '')));
  const engineStr = !useDaemonEngine && d.sessionSeq !== null && d.sessionSeq !== undefined ? `#${d.sessionSeq} ${d.lastMode || 'idle'}→${d.recommendedNextMode || 'hold'} │ zero=${d.consecutiveZeroTradeTurns ?? 0}` : `${d.mode || 'maker-only'} │ ${d.daemonVersion ? `v${d.daemonVersion}` : (d.epochLabel || 'default')} │ MTM ${fmtSignedUsd(d.blotter?.openTotalMtmUsd ?? d.openMtmUsd ?? 0, 2)}`;
  const freshness = readPolyDataFreshness({ polyDetail: d, env, nowMs });
  const leftBody = [
    `${pal.muted}PID/EPOCH${pal.reset} ${pal.text}${d.pid ?? 'off'} │ ${d.epochLabel || 'default'} │ ${pal[trust.poly.colorKey]}[${trust.poly.label} ${trust.poly.age}]${pal.reset}`,
    `${pal.muted}WS STREAM${pal.reset} ${pal.text}${fmtK(d.wsMessages).padStart(7)}${pal.reset} ${renderBrailleSparkline(series.wsRate, spW, pal, 'accent')}`,
    `${pal.muted}BN TICKS ${pal.reset} ${pal.text}${fmtK(d.binanceTicks).padStart(7)}${pal.reset} ${renderBrailleSparkline(series.bnRate, spW, pal, 'title')}`,
    `${pal.muted}MKTS/OPEN${pal.reset} ${pal.text}${d.trackedMarkets ?? 0} mkts │ ${d.openTrades ?? 0} open │ Skip ${d.skipActive ?? 0}/${d.skipTotal ?? 0}${pal.reset}`,
    `${pal.muted}QWEN4 AI ${pal.reset} ${pal.text}${d.qwenCalibrations ?? 0} calibs │ Sniper ${d.sniperEntries ?? 0}${pal.reset}`,
    `${pal.muted}FRESHNESS${pal.reset} ${formatFreshnessLine(freshness, pal)}`,
  ];
  const recentClosed = Array.isArray(d.blotter?.recentClosed) ? d.blotter.recentClosed.filter((t) => t && typeof t === 'object') : [];
  const shadowWins = recentClosed.filter((t) => Number(t.pnlUsd ?? 0) > 0).length;
  const shadowLosses = recentClosed.filter((t) => Number(t.pnlUsd ?? 0) < 0).length;
  const shadowWlStr = recentClosed.length > 0
    ? ` · Sh ${pal.green}${shadowWins}W${pal.reset}/${pal.red}${shadowLosses}L${pal.reset}`
    : '';
  const rightBody = [
    `${pal.muted}REALIZED ${pal.reset} ${pal.text}${pal.bold}$${fmtN(poly.realizedPnlUsd ?? 0)}${pal.reset} ${pal.muted}(N=${poly.resolvedN ?? 0}/30${shadowWlStr}${pal.muted} · P0=${poly.p0Count ?? 0})${pal.reset}`,
    `${pal.muted}BRIER/CLV${pal.reset} ${pal.text}${poly.brier !== null && poly.brier !== undefined ? fmtN(poly.brier, 4) : 'n/a'}${pal.reset} ${pal.muted}(<0.20) │ CLV ${poly.avgClvBps !== null && poly.avgClvBps !== undefined ? `${fmtN(poly.avgClvBps, 1)}bp` : 'n/a'}${pal.reset}`,
    `${pal.muted}LIVE GATE${pal.reset} ${renderBar(poly.resolvedN ?? 0, 30, Math.max(8, (mCols[1] || width) - 26), pal)} ${poly.resolvedN ?? 0}/30`,
    `${pal.muted}ENGINE   ${pal.reset} ${pal.text}${engineStr}${pal.reset}`,
    `${pal.muted}EQUITY   ${pal.reset} ${pal.text}${eqStr}${pal.reset}`,
  ];
  if (isMed) lines.push(...joinHorizontal([renderBox('1. POLY DAEMON & STREAM (60s BRAILLE)', leftBody, mCols[0], topH, pal), renderBox('2. CALIBRATION & LIVE GATE', rightBody, mCols[1], topH, pal)]));
  else lines.push(...renderBox('1. POLYKIT HIGH-QUANT', [...leftBody.slice(0, 3), ...rightBody.slice(0, 2)], width, topH, pal));

  const pulseOn = live.pulseOn ?? (Math.floor(nowMs / 1000) % 2 === 0);
  const bData = d.blotter || {};
  const hasBlotter = (Array.isArray(bData.openTrades) && bData.openTrades.length > 0) || (Array.isArray(bData.recentClosed) && bData.recentClosed.length > 0);
  const bCols = isMed ? splitWidths(width, [56, 44]) : [width];
  const blotter = buildBlotterRows({
    openRows: (Array.isArray(bData.openTrades) ? bData.openTrades : []).filter((t) => t && typeof t === 'object').map((t) => ({ id: t.id, market: t.market || t.id, side: t.side, sizeUsd: t.sizeUsd, entryPrice: t.entryPrice, mtmUsd: t.mtmUsd, tsMs: t.createdAtMs })),
    closedRows: (Array.isArray(bData.recentClosed) ? bData.recentClosed : []).filter((t) => t && typeof t === 'object').map((t) => ({ id: t.id, market: t.market || t.id, side: t.side, sizeUsd: t.sizeUsd, entryPrice: t.entryPrice, pnlUsd: t.pnlUsd, tsMs: t.closedAtMs })),
    totalOpenCount: bData.openCount ?? d.openTrades ?? 0, totalOpenMtmUsd: bData.openTotalMtmUsd,
    filter: orderFilter, maxRows: Math.max(2, botH - 3), pulseOn, flashIds: live.flashIds, nowMs, pal,
  });
  const oCols = [{ key: 'stat', label: 'STAT', width: 7 }, { key: 'mkt', label: 'MARKET', width: 19 }, { key: 'side', label: 'SD', width: 3 }, { key: 'size', label: 'SIZE', width: 6, align: 'right' }, { key: 'entry', label: 'PX', width: 6, align: 'right' }, { key: 'pnl', label: 'MTM/PNL', width: 10, align: 'right' }, { key: 'age', label: 'AGE', width: 4, align: 'right' }];
  const wRows = watch.map((w) => (typeof w === 'string' ? { mkt: w, side: 'WATCH', px: '-', ev: '-' } : { mkt: w.slug || w.marketId || w.question || 'mkt', side: String(w.side || 'YES'), px: fmtN(w.price ?? w.entryPrice, 3), ev: `+${fmtN(w.edgeBps ?? w.evBps, 1)}bp` }));
  const lRows = linter.slice().reverse().map((ev) => ({ ts: String(ev.ts || '').slice(11, 19) || 'n/a', sev: String(ev.severity || 'INFO'), code: String(ev.code || 'lint'), msg: String(ev.message || '') }));
  const wCols = [{ key: 'mkt', label: 'MARKET', width: 22 }, { key: 'side', label: 'SIDE', width: 6 }, { key: 'px', label: 'PX', width: 7, align: 'right' }, { key: 'ev', label: 'EDGE', width: 8, align: 'right' }];
  const lCols = [{ key: 'ts', label: 'TIME', width: 8 }, { key: 'sev', label: 'SEV', width: 6 }, { key: 'code', label: 'RULE', width: 16 }, { key: 'msg', label: 'MESSAGE', width: 20 }];
  const leftBotBox = hasBlotter
    ? renderBox(`3. ORDER BLOTTER [o:${orderFilter.toUpperCase()} · ${blotter.openTotal} OPEN · ${blotter.closedTotal} CLOSED]`, renderTable(oCols, blotter.rows, bCols[0] - 4, botH - 2, pal), bCols[0], botH, pal)
    : renderBox(`3. WATCH POSITIONS (${watch.length} · ${d.openTrades ?? 0} open awaiting poly-blotter.json)`, renderTable(wCols, wRows, bCols[0] - 4, botH - 2, pal), bCols[0], botH, pal);
  if (isMed) lines.push(...joinHorizontal([leftBotBox, renderBox(`4. QUANT-LINTER TAIL (${linter.length})`, renderTable(lCols, lRows, bCols[1] - 4, botH - 2, pal), bCols[1], botH, pal)]));
  else lines.push(...leftBotBox);
  lines.push(fitLine(` ${pal.text}${pal.bold}POLY SOPs: [1] Health  [2] Stop/Kill (2-step)  [3] Live Gate  [4] R&D Dossier  [5] Backup DB${pal.reset}`, width));
  lines.push(fitLine(` ${pal.muted}${t(norm, 'ctrlBar')}${pal.reset}`, width));
  return finalizeBentoRows(lines, width, rows);
}
