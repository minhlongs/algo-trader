/**
 * qk-tui-command.mjs — Pure USMC OODA Decision Engine for QuantKit Command Deck.
 *
 * Computes Commander Verdict, Live Promotion Gate Matrix, Data Provenance Trust
 * Badges, and Severity-Ranked Tape strictly from real on-disk telemetry (0 fake data).
 */

import { fmtSignedUsd } from './qk-tui-bento.mjs';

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
  return {
    poly: polyTrust,
    hud: polyD.hudLegacyReplaced
      ? (polyTrust.label === 'LIVE' || polyTrust.label === 'SYNC'
        ? { label: 'DAEMON', age: polyTrust.age, colorKey: 'accent' }
        : polyTrust)
      : classifyAgeTrust(polyD.hudUpdatedAtMs, nowMs),
    hf: classifyAgeTrust(hfD.heartbeatTsMs, nowMs),
    dossier: classifyAgeTrust(d.generatedAtMs, nowMs),
    cc: state?.cashclaw?.frozenPaperLab !== false
      ? { label: 'FROZEN', age: formatCompactAge(ccD.updatedAtMs, nowMs), colorKey: 'muted' }
      : classifyAgeTrust(ccD.updatedAtMs, nowMs),
  };
}

export function buildGateMatrix(state, liveCtx = {}) {
  const poly = state?.poly || {};
  const hf = state?.hyperforest || {};
  const hfRec = liveCtx.hfDetail?.records || {};
  const polyN = toFinite(poly.resolvedN, 0);
  const polyP0 = toFinite(poly.p0Count, 0);
  const brier = toFinite(poly.brier, null);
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
    poly: { ready: polyBlockers.length === 0, resolvedN: polyN, brier, clv, p0: polyP0, blockers: polyBlockers },
    hf: { ready: hfBlockers.length === 0, roundTrips: hfRt, unwindPct: hfUwPct, maxResidual: hfResid, deltaAlerts: hfDelta, p0: hfP0, blockers: hfBlockers },
  };
}

export function buildCommanderVerdict(state, liveCtx = {}, lang = 'bi') {
  const isEn = lang === 'en';
  const d = state?.dossier || {};
  const bugs = (Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : []).filter((b) => b && typeof b === 'object');
  const drift = (Array.isArray(d.statDriftClusters) ? d.statDriftClusters : []).filter((x) => x && typeof x === 'object');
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

export function buildSeverityTape(state, liveCtx = {}, { filterMode = 'exc', pal } = {}) {
  const d = state?.dossier || {};
  const polyD = liveCtx.polyDetail || {};
  const hfRec = liveCtx.hfDetail?.records || {};
  const p = pal || { red: '', amber: '', green: '', accent: '', muted: '', reset: '' };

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

  const excRows = [
    ...(Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : []).filter((b) => b && typeof b === 'object').map((b) => ({
      sev: `${p.red}[P0]${p.reset}`, src: `${b.kit || 'kit'}/${b.nodeId || 'node'}`, ev: String(b.eventType || 'BUG'),
      msg: `${b.rootCauseTag || 'EXECUTION_BUG'} · Press [4] R&D Dossier`,
    })),
    ...(Array.isArray(d.statDriftClusters) ? d.statDriftClusters : []).filter((x) => x && typeof x === 'object').map((x) => ({
      sev: `${p.amber}[DRIFT]${p.reset}`, src: `${x.kit || 'kit'}/${x.strategyArm || 'arm'}`, ev: 'STAT_DRIFT',
      msg: `N=${x.n ?? '?'} CI95<0 · Press [4] R&D`,
    })),
    ...lintRows,
    ...(Array.isArray(d.nearMissClusters) ? d.nearMissClusters : []).filter((m) => m && typeof m === 'object').map((m) => ({
      sev: `${p.amber}[MISS]${p.reset}`, src: `HF/${m.symbol || m.instrument || 'pair'}`, ev: 'HIGH_EDGE_VETO',
      msg: `Peak +${Number(m.maxObservedEdgeBps || 0).toFixed(2)}bp (book too thin)`,
    })),
  ];

  const hfTail = (Array.isArray(hfRec.tail) ? hfRec.tail : []).filter((r) => r && typeof r === 'object').slice().reverse();
  const closeRows = [];
  const openRows = [];
  for (const r of hfTail) {
    const act = String(r.action || r.event || (r.is_round_trip ? 'CLOSE' : 'OPEN')).toUpperCase();
    const pnl = Number(r.net_pnl_usd ?? r.pnl_usd ?? 0);
    const isClose = r.is_round_trip === true || act.includes('CLOSE') || act.includes('EXIT');
    const row = {
      sev: isClose ? `${p.green}[RT+]${p.reset}` : `${p.muted}[OPEN]${p.reset}`,
      src: `HF/${r.symbol || r.pair || 'PAIR'}`,
      ev: isClose ? 'CLOSE paired_hedge' : 'OPEN shadow_pair',
      msg: `net=${pnl >= 0 ? p.green : p.red}${fmtSignedUsd(pnl, 4)}${p.reset} resid=${Number(r.double_entry_residual || 0).toFixed(5)}`,
    };
    if (isClose) closeRows.push(row);
    else openRows.push(row);
  }

  const allRows = [...excRows, ...closeRows, ...openRows];
  const rows = filterMode === 'all' ? allRows : [...excRows, ...closeRows];
  return { rows, shownCount: rows.length, totalCount: allRows.length };
}
