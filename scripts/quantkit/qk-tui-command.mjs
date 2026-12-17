/**
 * qk-tui-command.mjs — Pure USMC OODA Decision Engine for QuantKit Command Deck.
 *
 * Computes Commander Verdict, Live Promotion Gate Matrix, Data Provenance Trust
 * Badges, and Severity-Ranked Tape strictly from real on-disk telemetry (0 fake data).
 */

import { formatClosedPnl, formatOpenMtm, renderClosedBadge, renderOpenBadge } from './qk-tui-blotter.mjs';

function toFinite(v, fallback = 0) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function formatCompactAge(tsMs, nowMs = Date.now()) {
  const ts = Number(tsMs);
  if (!tsMs || !Number.isFinite(ts) || ts <= 0) return 'n/a';
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function classifyAgeTrust(tsMs, nowMs) {
  const ts = Number(tsMs);
  if (!tsMs || !Number.isFinite(ts) || ts <= 0) return { label: 'NONE', age: 'n/a', colorKey: 'muted' };
  const mins = Math.max(0, (nowMs - ts) / 60_000);
  const age = formatCompactAge(ts, nowMs);
  if (mins < 2) return { label: 'LIVE', age, colorKey: 'green' };
  if (mins < 15) return { label: 'SYNC', age, colorKey: 'accent' };
  if (mins < 60) return { label: 'STALE', age, colorKey: 'amber' };
  return { label: 'DEAD', age, colorKey: 'red' };
}

export function buildDataTrustBadges(state, liveCtx = {}, nowMs = Date.now()) {
  const polyD = liveCtx.polyDetail || {};
  const hfD = liveCtx.hfDetail || {};
  const ccD = liveCtx.ccDetail || {};
  const d = state?.dossier || {};
  const polyTrust = classifyAgeTrust(polyD.daemonUpdatedAtMs, nowMs);
  const hfAgeTrust = classifyAgeTrust(hfD.heartbeatTsMs, nowMs);
  const hfTrust = hfD.policyDisabled && (hfAgeTrust.label === 'STALE' || hfAgeTrust.label === 'DEAD' || hfAgeTrust.label === 'NONE')
    ? { label: 'DISABLED', age: hfAgeTrust.age, colorKey: 'muted' }
    : hfAgeTrust;
  const ccAgeTrust = classifyAgeTrust(ccD.updatedAtMs, nowMs);
  const ccTrust = state?.cashclaw?.frozenPaperLab !== false
    ? { label: 'FROZEN', age: formatCompactAge(ccD.updatedAtMs, nowMs), colorKey: 'muted' }
    : (ccD.policyDisabled && (ccAgeTrust.label === 'STALE' || ccAgeTrust.label === 'DEAD' || ccAgeTrust.label === 'NONE')
      ? { label: 'DISABLED', age: ccAgeTrust.age, colorKey: 'muted' }
      : ccAgeTrust);
  return {
    poly: polyTrust,
    hud: polyD.hudLegacyReplaced
      ? (polyTrust.label === 'LIVE' || polyTrust.label === 'SYNC'
        ? { label: 'DAEMON', age: polyTrust.age, colorKey: 'accent' }
        : polyTrust)
      : classifyAgeTrust(polyD.hudUpdatedAtMs, nowMs),
    hf: hfTrust,
    dossier: classifyAgeTrust(d.generatedAtMs, nowMs),
    cc: ccTrust,
  };
}

export function buildGateMatrix(state, liveCtx = {}) {
  const poly = state?.poly || {};
  const hf = state?.hyperforest || {};
  const hfRec = liveCtx.hfDetail?.records || {};
  const polyN = toFinite(poly.resolvedN, 0);
  const polyP0 = toFinite(poly.p0Count, 0);
  const brier = toFinite(poly.brier, null);
  const brierN = toFinite(poly.brierN, null);
  const clv = toFinite(poly.avgClvBps, null);

  const polyBlockers = [];
  if (polyN < 30) polyBlockers.push(`N=${polyN}/30`);
  if (polyN >= 30 && (brier === null || brier >= 0.2)) polyBlockers.push(`Brier=${brier ?? 'n/a'}`);
  if (polyN >= 30 && (clv === null || clv <= 20)) polyBlockers.push(`CLV=${clv ?? 'n/a'}`);
  if (polyP0 > 0) polyBlockers.push(`P0=${polyP0}`);

  const totalRec = toFinite(hfRec.totalRecords, 0);
  const hfRt = totalRec > 0 ? toFinite(hfRec.closedRoundTrips, 0) : toFinite(hf.roundTrips, 0);
  const hfUwPct = totalRec > 0
    ? Number(((toFinite(hfRec.emergencyUnwinds, 0) / totalRec) * 100).toFixed(2))
    : toFinite(hf.unwindPct, 0);
  const hfResid = toFinite(hfRec.maxResidual, 0);
  const hfDelta = toFinite(hfRec.deltaAlerts, 0);
  const hfP0 = toFinite(hf.p0Count, 0);

  const hfBlockers = [];
  if (hfRt < 50) hfBlockers.push(`RT=${hfRt}/50`);
  if (hfUwPct > 2) hfBlockers.push(`UW=${hfUwPct}%`);
  if (hfResid > 1e-6) hfBlockers.push(`Resid=${hfResid.toFixed(5)}`);
  if (hfDelta > 0) hfBlockers.push(`Delta=${hfDelta}`);
  if (hfP0 > 0) hfBlockers.push(`P0=${hfP0}`);

  return {
    poly: { ready: polyBlockers.length === 0, resolvedN: polyN, brier, brierN, clv, p0: polyP0, blockers: polyBlockers },
    hf: { ready: hfBlockers.length === 0, roundTrips: hfRt, unwindPct: hfUwPct, maxResidual: hfResid, deltaAlerts: hfDelta, p0: hfP0, blockers: hfBlockers },
  };
}

export function filterActiveDriftClusters(clusters, state, liveCtx = {}) {
  const arr = (Array.isArray(clusters) ? clusters : []).filter((x) => x && typeof x === 'object');
  const hfDisabled = Boolean(liveCtx?.hfDetail?.policyDisabled);
  const ccDisabled = Boolean(liveCtx?.ccDetail?.policyDisabled) || state?.cashclaw?.frozenPaperLab !== false;
  return arr.filter((x) => {
    const kit = String(x.kit || '').trim().toLowerCase();
    if (hfDisabled && (kit === 'hyperforestkit' || kit === 'hyperforest')) return false;
    if (ccDisabled && (kit === 'cashclawkit' || kit === 'cashclaw')) return false;
    return true;
  });
}

export function buildCommanderVerdict(state, liveCtx = {}, lang = 'bi') {
  const isEn = lang === 'en';
  const d = state?.dossier || {};
  const bugs = (Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : []).filter((b) => b && typeof b === 'object');
  const drift = filterActiveDriftClusters(d.statDriftClusters, state, liveCtx);
  const staleNodes = (Array.isArray(state?.nodes) ? state.nodes : []).filter((n) => n && n.ageLevel === 'CRITICAL');
  const gates = buildGateMatrix(state, liveCtx);
  const riskTag = state?.isLive ? 'LIVE RISK' : '$0 Real Risk';

  if (state?.killAllActive) {
    return { code: 'HALTED', borderKey: 'red', headline: isEn ? `MASTER BREAKER ACTIVE (${state.killReason || 'KILL_ALL'})` : `CẦU DAO TỔNG ĐANG CẮT (${state.killReason || 'KILL_ALL'})`, nextAction: isEn ? 'Press [2] Inspect reason before REVIVE' : 'Bấm [2] Kiểm tra nguyên nhân trước khi REVIVE' };
  }
  if (bugs.length > 0) {
    const b = bugs[0];
    return { code: `INTERVENE · P0=${bugs.length}`, borderKey: 'red', headline: `${b.kit || 'kit'}/${b.nodeId || 'node'}: ${b.eventType || 'P0_BUG'} (${b.rootCauseTag || 'BUG'}) · ${riskTag}`, nextAction: isEn ? 'Press [4] Inspect R&D P0 Dossier' : 'Bấm [4] Xem báo cáo lỗi P0 (R&D Dossier)' };
  }
  if (staleNodes.length > 0) {
    const names = staleNodes.map((n) => n.nodeId).join(', ');
    return { code: 'STALE_BLIND', borderKey: 'amber', headline: isEn ? `Stale M1 node(s) >60m: ${names}` : `Mất đồng bộ máy M1 (>60m): ${names}`, nextAction: isEn ? 'Press [s] Run Fleet Sync now' : 'Bấm [s] Đồng bộ lại cụm M1 ngay' };
  }
  if (drift.length > 0) {
    return { code: `DRIFT=${drift.length}`, borderKey: 'amber', headline: isEn ? `${drift.length} verified strategy drift cluster(s) (N>=30, CI95<0)` : `${drift.length} chiến lược lệch hiệu quả thật (N>=30, CI95<0)`, nextAction: isEn ? 'Press [4] Review Kongming R&D Digest' : 'Bấm [4] Xem hồ sơ R&D Kongming' };
  }
  if (gates.poly.ready || gates.hf.ready) {
    const readyKit = gates.poly.ready ? 'POLYKIT' : 'HYPERFOREST';
    return {
      code: `PROMOTE_READY · ${readyKit}`,
      borderKey: 'green',
      headline: isEn ? `${readyKit} passed all paper/shadow promotion gates` : `${readyKit} đã đạt toàn bộ tiêu chuẩn lên Live`,
      nextAction: isEn ? 'Press [3] Run Live Promotion Gate Check' : 'Bấm [3] Chạy kiểm tra Cổng Lên Live',
    };
  }
  return {
    code: 'HOLD_FIRE',
    borderKey: 'green',
    headline: isEn
      ? `All systems nominal · Collecting sample (Poly ${gates.poly.resolvedN}/30 · HF ${gates.hf.roundTrips}/50)`
      : `Hệ thống ổn định · Đang gom mẫu (Poly ${gates.poly.resolvedN}/30 · HF ${gates.hf.roundTrips}/50)`,
    nextAction: isEn ? 'NO ACTION NEEDED · Do not tune params (N<30)' : 'KHÔNG CẦN THAO TÁC · Không chỉnh tham số (N<30)',
  };
}

function shortKitPrefix(kit) {
  const k = String(kit || 'kit').toLowerCase();
  if (k.startsWith('hyperforest') || k === 'hf') return 'HF';
  if (k.startsWith('poly')) return 'POLY';
  if (k.startsWith('cashclaw') || k === 'cc') return 'CC';
  return k.slice(0, 4).toUpperCase();
}

function shortNodeId(nodeId) {
  return String(nodeId || 'node').replace(/-local$/, '').slice(0, 8);
}

export function buildSeverityTape(state, liveCtx = {}, { filterMode = 'exc', orderFilter = 'all', pal } = {}) {
  const d = state?.dossier || {};
  const polyD = liveCtx.polyDetail || {};
  const hfRec = liveCtx.hfDetail?.records || {};
  const ccD = liveCtx.ccDetail || {};
  const pulseOn = liveCtx.live?.pulseOn ?? (Math.floor((state?.nowMs || Date.now()) / 1000) % 2 === 0);
  const p = pal || { red: '', amber: '', green: '', accent: '', muted: '', bold: '', reset: '' };

  const lintMap = new Map();
  for (const e of (Array.isArray(polyD.linterTail) ? polyD.linterTail : []).filter((x) => x && typeof x === 'object')) {
    const code = String(e.code || 'lint');
    const prev = lintMap.get(code);
    lintMap.set(code, { severity: e.severity, code, message: String(e.message || e.severity || ''), count: (prev?.count || 0) + 1 });
  }
  const lintRows = Array.from(lintMap.values()).map((e) => ({
    sev: `${e.severity === 'ERROR' || e.severity === 'CRITICAL' ? p.red : p.amber}[LINT]${p.reset}`,
    src: 'polykit',
    ev: e.count > 1 ? `${e.code} (×${e.count})` : e.code,
    msg: e.message,
  }));

  const activeDrift = filterActiveDriftClusters(d.statDriftClusters, state, liveCtx);
  const excRows = [
    ...(Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : []).filter((b) => b && typeof b === 'object').map((b) => {
      const pnl = toFinite(b.metrics?.pnlUsd, 0);
      const resid = toFinite(b.metrics?.residual, 0);
      const inst = String(b.instrument || b.symbol || '').trim();
      const arm = String(b.strategyArm || '').trim();
      const evText = [inst, arm].filter(Boolean).join(' ') || String(b.eventType || 'BUG');
      const msgText = b.metrics?.unwindRatio !== undefined && b.metrics?.unwindRatio !== null
        ? `${b.eventType || 'BUG'} ratio=${(Number(b.metrics.unwindRatio) * 100).toFixed(1)}% (${b.metrics.emergencyUnwinds ?? '?'}/${b.metrics.totalRecords ?? '?'})`
        : `${b.eventType || 'BUG'} pnl=${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} r=${resid.toFixed(4)}`;
      return {
        sev: `${p.red}[P0]${p.reset}`,
        src: `${shortKitPrefix(b.kit)}/${shortNodeId(b.nodeId)}`,
        ev: evText,
        msg: msgText,
      };
    }),
    ...activeDrift.map((x) => {
      const nVal = toFinite(x.uniqueN, toFinite(x.n, '?'));
      const ci95 = toFinite(x.ci95UpperUsd, null);
      const clv = toFinite(x.avgClvBps, null);
      const pnl = toFinite(x.totalPnlUsd, 0);
      const reason = ci95 !== null && ci95 < 0
        ? 'CI95<0'
        : (clv !== null ? `CLV ${clv.toFixed(0)}bp` : 'DRIFT');
      return {
        sev: `${p.amber}[DRIFT]${p.reset}`,
        src: `${shortKitPrefix(x.kit)}/${String(x.strategyArm || 'arm').slice(0, 10)}`,
        ev: `${x.eventType || x.rootCauseTag || 'STAT_DRIFT'}`,
        msg: `N=${nVal} ${reason} pnl=${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`,
      };
    }),
    ...lintRows,
    ...(Array.isArray(d.nearMissClusters) ? d.nearMissClusters : []).filter((m) => m && typeof m === 'object').map((m) => (
      m.eventType === 'UNWIND_RECOVERED'
        ? { sev: `${p.amber}[UNWD]${p.reset}`, src: `HF/${m.strategyArm || m.symbol || m.instrument || 'pair'}`, ev: 'UNWIND_RECOVERED', msg: `Clean unwind r=0 (N=${m.uniqueN ?? 1})` }
        : { sev: `${p.amber}[MISS]${p.reset}`, src: `HF/${m.symbol || m.instrument || 'pair'}`, ev: 'HIGH_EDGE_VETO', msg: `Peak +${Number(m.maxObservedEdgeBps || 0).toFixed(2)}bp (book too thin)` }
    )),
  ];

  const hfTail = (Array.isArray(hfRec.tail) ? hfRec.tail : []).filter((r) => r && typeof r === 'object').slice().reverse();
  const closeRows = [];
  const polyOpenSorted = (Array.isArray(polyD.blotter?.openTrades) ? polyD.blotter.openTrades : [])
    .filter((t) => t && typeof t === 'object')
    .sort((a, b) => {
      const aShadow = String(a.mode || 'active').toLowerCase() === 'shadow' ? 1 : 0;
      const bShadow = String(b.mode || 'active').toLowerCase() === 'shadow' ? 1 : 0;
      return aShadow - bShadow;
    });
  const liveOpenRows = [
    ...polyOpenSorted.slice(0, 6).map((t) => {
      const isShadow = String(t.mode || 'active').toLowerCase() === 'shadow';
      const modeTag = isShadow ? '[SH]' : '[ACT]';
      const title = String(t.market || t.id || '');
      const shortTitle = title.length > 14 ? title.slice(0, 14) : title;
      return {
        sev: renderOpenBadge(pulseOn, p),
        src: isShadow ? 'POLY/sh' : 'POLY/act',
        ev: `${modeTag} ${t.side || 'YES'} ${shortTitle}`,
        msg: `$${Number(t.sizeUsd || 0).toFixed(1)} @${Number(t.entryPrice || 0).toFixed(2)} mtm=${formatOpenMtm(t.mtmUsd, p, 2)}`,
      };
    }),
    ...Object.entries(liveCtx.hfDetail?.openPairs && typeof liveCtx.hfDetail.openPairs === 'object' ? liveCtx.hfDetail.openPairs : {}).map(([k, op]) => ({ sev: renderOpenBadge(pulseOn, p), src: `HF/${op?.symbol || k}`, ev: 'OPEN paired_hedge', msg: `mtm=${formatOpenMtm(op?.mtm_usd ?? op?.unrealized_pnl_usd ?? 0, p, 4)}` })),
    ...(Array.isArray(ccD.positions) ? ccD.positions : []).filter((pos) => pos && typeof pos === 'object').slice(0, 4).map((pos) => ({ sev: renderOpenBadge(pulseOn, p), src: `CC/${pos.symbol || 'POS'}`, ev: `OPEN ${pos.side || 'POS'}`, msg: `qty=${Number(pos.qty || 0).toFixed(3)} avg=${Number(pos.entryPrice || 0).toFixed(3)}` })),
  ];
  const logOpenRows = [];
  for (const t of (Array.isArray(polyD.blotter?.recentClosed) ? polyD.blotter.recentClosed : []).filter((x) => x && typeof x === 'object').slice(0, 6)) {
    closeRows.push({ sev: renderClosedBadge(t.pnlUsd, p), src: 'POLY/close', ev: `${t.side || 'YES'} ${String(t.market || t.id).slice(0, 16)}`, msg: `pnl=${formatClosedPnl(t.pnlUsd, p, 2)} ($${Number(t.sizeUsd || 0).toFixed(1)})` });
  }
  for (const r of hfTail) {
    const act = String(r.action || r.event || (r.is_round_trip ? 'CLOSE' : 'OPEN')).toUpperCase();
    const pnl = Number(r.net_pnl_usd ?? r.pnl_usd ?? 0);
    const isClose = r.is_round_trip === true || act.includes('CLOSE') || act.includes('EXIT');
    const row = { sev: isClose ? renderClosedBadge(pnl, p) : renderOpenBadge(pulseOn, p), src: `HF/${r.symbol || r.pair || 'PAIR'}`, ev: isClose ? 'CLOSE paired_hedge' : 'OPEN shadow_pair', msg: `net=${isClose ? formatClosedPnl(pnl, p, 4) : formatOpenMtm(pnl, p, 4)} resid=${Number(r.double_entry_residual || 0).toFixed(5)}` };
    (isClose ? closeRows : logOpenRows).push(row);
  }
  const allOpenRows = [...liveOpenRows, ...logOpenRows];
  const allRows = [...excRows, ...liveOpenRows, ...closeRows, ...logOpenRows];
  const rows = orderFilter === 'open' ? allOpenRows : orderFilter === 'closed' ? closeRows : (filterMode === 'all' ? allRows : [...excRows, ...liveOpenRows, ...closeRows]);
  return { rows, shownCount: rows.length, totalCount: allRows.length };
}
