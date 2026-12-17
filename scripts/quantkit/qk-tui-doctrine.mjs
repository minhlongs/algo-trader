/**
 * qk-tui-doctrine.mjs — Pure Binh Phap Ton Tu <-> High-Quant Causality Engine (<= 200 LOC).
 *
 * Manifest-driven N-Kit Army model + deterministic 3-clause causality lessons strictly
 * triggered by real on-disk telemetry (0 fake data, 0 decorative quotes).
 */

import { fmtSignedUsd } from './qk-tui-bento.mjs';
import { buildCommanderVerdict, buildDataTrustBadges, buildGateMatrix, filterActiveDriftClusters } from './qk-tui-command.mjs';

const ROLE_LABELS = Object.freeze({ CHINH: { vi: 'CHÍNH', en: 'MAIN' }, KY: { vi: 'KỲ', en: 'FLANK' }, HAU_BI: { vi: 'HẬU BỊ', en: 'RESERVE' } });

const DEFAULT_MANIFESTS = Object.freeze([
  { id: 'polykit', doctrine: { role: 'CHINH', unitLabel: 'PolyKit', theater: 'Polymarket CLOB', tabKey: 'p' } },
  { id: 'hyperforestkit', doctrine: { role: 'KY', unitLabel: 'HyperForest', theater: 'BN/BY/HL Perp', tabKey: 'h' } },
  { id: 'cashclawkit', doctrine: { role: 'HAU_BI', unitLabel: 'CashClaw', theater: 'CEX Paper Lab', tabKey: 'c' } },
]);

export function deriveUnitPosture(u, nowMs = Date.now(), lang = 'bi') {
  const unit = u && typeof u === 'object' ? u : {};
  const isEn = lang === 'en';
  if (unit.killAllActive || unit.killFlag || unit.paused || unit.frozen || (Number(unit.anBinhUntilMs) > nowMs)) return { code: 'AN_BINH', label: isEn ? 'HOLD ($0)' : 'ÁN BINH ($0)', colorKey: 'muted' };
  if (unit.policyDisabled && unit.trustLabel !== 'LIVE' && unit.trustLabel !== 'SYNC') return { code: 'STANDBY', label: isEn ? 'STANDBY (OFF)' : 'NGHỈ (TẮT)', colorKey: 'muted' };
  if (unit.trustLabel === 'STALE' || unit.trustLabel === 'DEAD') return { code: 'BLIND', label: isEn ? 'BLIND' : 'MẤT LIÊN LẠC', colorKey: 'red' };
  if ((Number(unit.openCount) || 0) > 0 && (Number(unit.p0Count) || 0) === 0) return { code: 'ACTIVE', label: isEn ? `ACTIVE (${unit.openCount})` : `XUẤT KÍCH (${unit.openCount})`, colorKey: 'green' };
  if ((Number(unit.probeCount) || 0) > 0) return { code: 'PROBE', label: isEn ? 'SHADOW PROBE' : 'THỬ HƯ THỰC', colorKey: 'accent' };
  if (unit.trustLabel === 'LIVE' || unit.trustLabel === 'SYNC') return { code: 'AMBUSH', label: isEn ? 'AMBUSH (0 op)' : 'PHỤC KÍCH (0 op)', colorKey: 'amber' };
  return { code: 'STANDBY', label: isEn ? 'STANDBY' : 'CHỜ LỆNH', colorKey: 'muted' };
}

function buildUnitSnapshot(manifest, state, liveCtx, gates, trust, nowMs, lang) {
  const isEn = lang === 'en';
  const id = String(manifest.id || 'kit').toLowerCase();
  const doc = manifest.doctrine && typeof manifest.doctrine === 'object' ? manifest.doctrine : {};
  const roleCode = String(doc.role || 'KY').toUpperCase();
  const roleLabel = (ROLE_LABELS[roleCode] || ROLE_LABELS.KY)[isEn ? 'en' : 'vi'];
  const unitLabel = String(doc.unitLabel || manifest.displayName || id).slice(0, 14);
  const tabKey = doc.tabKey ? `[${doc.tabKey}]` : '';
  const theater = String(doc.theater || 'Custom Kit');

  if (id === 'polykit') {
    const p = liveCtx.polyDetail || {};
    const posture = deriveUnitPosture({
      killAllActive: state?.killAllActive, paused: p.paused, openCount: p.openTrades,
      probeCount: p.qwenCalibrations, p0Count: gates.poly.p0, trustLabel: trust.poly.label,
    }, nowMs, lang);
    return {
      id, unitLabel: `${unitLabel} ${tabKey}`.trim(), roleCode, roleLabel, theater, posture,
      gateSummary: `N=${gates.poly.resolvedN}/30 B:${gates.poly.brier !== null ? gates.poly.brier.toFixed(2) : 'n/a'}`,
      trust: trust.poly,
      detailLine: `${p.trackedMarkets ?? 0} mkts · ${p.openTrades ?? 0} open · Skip ${p.skipActive ?? 0}/${p.skipTotal ?? 0} · Qwen ${p.qwenCalibrations ?? 0} calibs`,
      studyMath: `Gate: N>=30 (${gates.poly.resolvedN}), Brier<0.20 (${gates.poly.brier ?? 'n/a'}), CLV>+20bp (${gates.poly.clv ?? 'n/a'}), P0==0 (${gates.poly.p0}).`,
      studyDoctrine: isEn ? 'Quân Hình (Invincibility First): prove positive EV & zero P0 before scaling capital.' : 'Quân Hình (Tiên Vi Bất Khả Thắng): chứng minh xác suất dương & 0 lỗi P0 trước khi tăng vốn.',
      studySop: isEn ? 'Press [p] inspect PolyKit · [3] Live Gate check.' : 'Bấm [p] soi PolyKit · [3] kiểm tra Cổng Live.',
    };
  }
  if (id === 'hyperforestkit') {
    const hf = liveCtx.hfDetail || {};
    const rec = hf.records || {};
    const posture = deriveUnitPosture({
      killAllActive: state?.killAllActive, killFlag: hf.killFlag, policyDisabled: Boolean(hf.policyDisabled),
      openCount: hf.openPairsCount, probeCount: hf.cycles, p0Count: gates.hf.p0, trustLabel: trust.hf.label,
    }, nowMs, lang);
    return {
      id, unitLabel: `${unitLabel} ${tabKey}`.trim(), roleCode, roleLabel, theater, posture,
      gateSummary: `RT=${gates.hf.roundTrips}/50 ${fmtSignedUsd(rec.cumNetPnlUsd ?? 0, 2)}`,
      trust: trust.hf,
      detailLine: `Cycles ${hf.cycles ?? 0} · UW ${gates.hf.unwindPct}%/2% · Resid ${gates.hf.maxResidual.toFixed(4)} · Open ${hf.openPairsCount ?? 0}`,
      studyMath: `Gate: RT>=50 (${gates.hf.roundTrips}), UW<=2% (${gates.hf.unwindPct}%), Resid<=1e-6 (${gates.hf.maxResidual.toFixed(6)}), P0==0 (${gates.hf.p0}).`,
      studyDoctrine: isEn ? 'Hư Thực (Avoid Strong, Strike Weak): reject thin-book UNFILLABLE traps automatically.' : 'Hư Thực (Tránh Thực Đánh Hư): tự hủy bẫy sổ mỏng UNFILLABLE thay vì khớp lỗ.',
      studySop: isEn ? 'Press [h] inspect 3-venue book · [3] Live Gate check.' : 'Bấm [h] soi sổ 3 sàn · [3] kiểm tra Cổng Live.',
    };
  }
  if (id === 'cashclawkit') {
    const cc = liveCtx.ccDetail || {};
    const posture = deriveUnitPosture({
      killAllActive: state?.killAllActive, frozen: state?.cashclaw?.frozenPaperLab !== false,
      paused: cc.pauseFlag || cc.killSwitchTriggered, policyDisabled: Boolean(cc.policyDisabled),
      anBinhUntilMs: cc.anBinhUntilMs, trustLabel: trust.cc.label,
    }, nowMs, lang);
    return {
      id, unitLabel: `${unitLabel} ${tabKey}`.trim(), roleCode, roleLabel, theater, posture,
      gateSummary: `DD ${Number(cc.mtmDdPct ?? 0).toFixed(1)}% · ${(cc.positions || []).length} pos`,
      trust: trust.cc,
      detailLine: `Posture ${cc.posture || 'PAPER_LAB'} · Eq $${Number(cc.equityUsd ?? 0).toFixed(0)} · Frozen $0 real risk`,
      studyMath: `Frozen Paper Lab ($0 real capital): MTM DD=${Number(cc.mtmDdPct ?? 0).toFixed(2)}%, Open=${(cc.positions || []).length}.`,
      studyDoctrine: isEn ? 'Binh Thế (Concentration of Force): freeze non-core VIP-0 theater to focus capital on primary edge.' : 'Binh Thế (Tập Trung Binh Lực): khóa chiến trường phụ ($0) để dồn toàn lực vào PolyKit & HyperForest.',
      studySop: isEn ? 'Press [c] inspect Paper Lab (keep frozen).' : 'Bấm [c] xem Paper Lab (giữ nguyên khóa $0).',
    };
  }
  return {
    id, unitLabel: `${unitLabel} ${tabKey}`.trim(), roleCode, roleLabel, theater,
    posture: deriveUnitPosture({ killAllActive: state?.killAllActive, trustLabel: 'NONE' }, nowMs, lang),
    gateSummary: `v${manifest.version || '1.0'} · ${theater.slice(0, 12)}`,
    trust: { label: 'READY', age: 'n/a', colorKey: 'muted' },
    detailLine: `Manifest kit (${id}) · lane=${manifest.localPlane?.priorityLane || 'n/a'} · theater=${theater}`,
    studyMath: `N-Kit manifest detected (${id}@${manifest.version || '1.0'}). Add live telemetry adapter when activated.`,
    studyDoctrine: isEn ? 'Kỳ Chính Tương Sinh: extensible N-Kit architecture ready for new alpha theaters.' : 'Kỳ Chính Tương Sinh: kiến trúc N-Kit mở rộng sẵn sàng tiếp nhận binh chủng mới.',
    studySop: isEn ? 'Run `qk kit validate` to verify schema.' : 'Chạy `qk kit validate` để kiểm tra schema.',
  };
}

export function buildDoctrineLessons(state, liveCtx, gates, lang = 'bi') {
  const isEn = lang === 'en';
  const ctx = liveCtx && typeof liveCtx === 'object' ? liveCtx : {};
  const gPoly = gates?.poly && typeof gates.poly === 'object' ? gates.poly : { ready: false, resolvedN: 0 };
  const gHf = gates?.hf && typeof gates.hf === 'object' ? gates.hf : { ready: false, roundTrips: 0 };
  const d = state?.dossier || {};
  const bugs = (Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : []).filter((b) => b && typeof b === 'object');
  const drift = filterActiveDriftClusters(d.statDriftClusters, state, ctx);
  const staleNodes = (Array.isArray(state?.nodes) ? state.nodes : []).filter((n) => n && n.ageLevel === 'CRITICAL');
  const hfCoins = (Array.isArray(ctx.hfDetail?.coins) ? ctx.hfDetail.coins : []).filter((c) => c && typeof c === 'object');
  const topVeto = hfCoins.find((c) => c.vetoShort && !['PASS', 'IN_POS', 'CARRY_OK'].includes(c.vetoShort));
  const suppressedNoise = Number(d.suppressedCounts?.varianceInsufficientN ?? 0);
  const lessons = [];

  if (state?.killAllActive) {
    lessons.push({
      sev: 'red',
      event: `KILL_ALL (${state.killReason || 'ACTIVE'})`,
      principle: isEn ? 'PRESERVE FORCE (Hỏa Công / Cắt Mạch)' : 'BẢO TOÀN LỰC LƯỢNG (Cắt Mạch)',
      learn: isEn ? 'Infrastructure fault overrides alpha — halt all entries first.' : 'Mất kiểm soát hạ tầng thì rút toàn quân trước khi bàn lợi nhuận.',
      sop: isEn ? 'Press [2] inspect root cause before REVIVE.' : 'Bấm [2] kiểm tra nguyên nhân trước khi REVIVE.',
    });
  }
  if (bugs.length > 0) {
    lessons.push({
      sev: 'red',
      event: `P0=${bugs.length} (${bugs[0].eventType || 'BUG'})`,
      principle: isEn ? 'STRICT DISCIPLINE (Quân Pháp Nghiêm Minh)' : 'QUÂN PHÁP NGHIÊM MINH (Trị Nội Loạn)',
      learn: isEn ? 'Deterministic P0 bug invalidates EV math; debugger assigned.' : 'Lỗi thực thi P0 phá hỏng mọi kỳ vọng toán học; debugger đã nhận.',
      sop: isEn ? 'Press [4] open R&D Dossier immediately.' : 'Bấm [4] mở hồ sơ R&D Dossier ngay.',
    });
  }
  if (staleNodes.length > 0) {
    lessons.push({
      sev: 'amber',
      event: `STALE NODE (${staleNodes.map((n) => n.nodeId).join(',')})`,
      principle: isEn ? 'BROKEN INTEL (Dụng Gián Đứt Mạch)' : 'DỤNG GIÁN ĐỨT MẠCH (Mù Tình Báo)',
      learn: isEn ? 'Never fight blind without fresh telemetry; trading-sre alerted.' : 'Không đánh khi mất tình báo cụm M1; trading-sre đang cảnh báo.',
      sop: isEn ? 'Press [s] run Fleet Sync now.' : 'Bấm [s] chạy đồng bộ cụm M1 ngay.',
    });
  }
  if (drift.length > 0) {
    lessons.push({
      sev: 'amber',
      event: `STAT_DRIFT=${drift.length} (N>=30, CI95<0)`,
      principle: isEn ? 'ADAPT LIKE WATER (Thủy Vô Thường Hình)' : 'THỦY VÔ THƯỜNG HÌNH (Thế Đã Đổi)',
      learn: isEn ? 'Verified statistical drift — do not cling to broken params.' : 'Đủ bằng chứng thống kê chiến lược hết edge — không ngoan cố giữ cũ.',
      sop: isEn ? 'Press [4] review Kongming R&D Digest.' : 'Bấm [4] rà soát cùng quant-engineer / Kongming.',
    });
  }
  if (topVeto) {
    const netTxt = topVeto.netEdgeBps !== null && topVeto.netEdgeBps !== undefined ? `${topVeto.netEdgeBps >= 0 ? '+' : ''}${Number(topVeto.netEdgeBps).toFixed(1)}bp` : topVeto.vetoShort;
    lessons.push({
      sev: 'accent',
      event: `HF ${topVeto.symbol}: ${topVeto.vetoShort} (${netTxt})`,
      principle: isEn ? 'STRIKE VOID, AVOID SOLID (Hư Thực)' : 'HƯ THỰC (Tránh Thực Đánh Hư)',
      learn: isEn ? 'High peak edge but thin book — auto-veto protects capital.' : 'Peak edge cao nhưng sổ mỏng — bot tự veto là giữ vốn, không bỏ lỡ.',
      sop: isEn ? 'Keep filter tight. Press [h] inspect 3 venues.' : 'Giữ nguyên bộ lọc. Bấm [h] xem chi tiết 3 sàn.',
    });
  }
  if (!gPoly.ready || !gHf.ready || suppressedNoise > 0) {
    lessons.push({
      sev: 'green',
      event: `LOCKED (Poly ${gPoly.resolvedN ?? 0}/30 · HF ${gHf.roundTrips ?? 0}/50 · sup=${suppressedNoise})`,
      principle: isEn ? 'INVINCIBILITY FIRST (Quân Hình / Miếu Toán)' : 'QUÂN HÌNH & MIẾU TOÁN (Tiên Vi Bất Khả Thắng)',
      learn: isEn ? 'Small sample N<30 is noise — do NOT tune params or go Live.' : 'Mẫu nhỏ N<30 chỉ là nhiễu — tuyệt đối không chỉnh tham số hay lên Live.',
      sop: isEn ? 'Hold formation. Press [3] only to check Gate.' : 'Giữ nguyên trận. Chỉ bấm [3] để kiểm tra Gate.',
    });
  }
  return lessons.slice(0, 3);
}

export function buildWarRoomModel(state, liveCtx = {}, manifests = null, lang = 'bi') {
  const ctx = liveCtx && typeof liveCtx === 'object' ? liveCtx : {};
  const nowMs = state?.nowMs || Date.now();
  const gates = buildGateMatrix(state, ctx);
  const trust = buildDataTrustBadges(state, ctx, nowMs);
  const verdict = buildCommanderVerdict(state, ctx, lang);
  const rawList = Array.isArray(manifests) && manifests.length > 0 ? manifests : (Array.isArray(state?.kitManifests) && state.kitManifests.length > 0 ? state.kitManifests : DEFAULT_MANIFESTS);
  const list = rawList.filter((m) => m && typeof m === 'object');
  const armyUnits = (list.length > 0 ? list : DEFAULT_MANIFESTS).map((m) => buildUnitSnapshot(m, state, ctx, gates, trust, nowMs, lang));
  const lessons = buildDoctrineLessons(state, ctx, gates, lang);
  const triage = state?.triage || { activeDispatches: [], issues24h: 0, staleStreaks: {} };
  const activeCount = Array.isArray(triage.activeDispatches) ? triage.activeDispatches.length : 0;
  const p0Count = Array.isArray(state?.dossier?.fastTrackBugsP0) ? state.dossier.fastTrackBugsP0.length : 0;
  const driftCount = filterActiveDriftClusters(state?.dossier?.statDriftClusters, state, ctx).length;
  const hasCriticalNode = (Array.isArray(state?.nodes) ? state.nodes : []).some((n) => n && n.ageLevel === 'CRITICAL');
  const maxStaleStreak = Object.values(triage.staleStreaks || {}).reduce((mx, v) => Math.max(mx, Number(v) || 0), 0);
  const agents = {
    debugger: p0Count > 0 ? `${activeCount > 0 ? 'DISPATCHED' : 'QUEUED'} (${p0Count} P0 · ${triage.issues24h ?? 0}/2 24h)` : `STANDBY (0 P0 · ${triage.issues24h ?? 0}/2 24h)`,
    sre: maxStaleStreak >= 2 ? `ALERTED (streak=${maxStaleStreak})` : hasCriticalNode ? 'WATCH (node >60m)' : 'STANDBY (all nodes <60m)',
    quantEng: driftCount > 0 ? `NEED_REVIEW (${driftCount} drift · manual)` : 'ARMED (0 drift N>=30)',
  };
  return { verdict, gates, trust, armyUnits, lessons, agents };
}
