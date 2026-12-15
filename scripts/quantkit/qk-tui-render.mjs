/**
 * qk-tui-render.mjs — Nasdaq-Style Bilingual (VI có dấu NFC + EN) Frame Renderer
 * for Admin Fleet Board, SOP Drawer, Card Detail, and Non-Quant Glossary.
 */

import {
  evaluateFleetStatus,
  formatBrierHuman,
  formatProgressBar,
  GLOSSARY_ENTRIES,
  normalizeLang,
  t,
} from './qk-tui-glossary.mjs';
import {
  botRule,
  boxRow,
  C,
  clampCols,
  colorLevel,
  displayWidth,
  fitFrameToRows,
  midRule,
  renderSideBySide,
  renderTopTabBar,
  renderViewModeBadge,
  splitRule,
  stripAnsi,
  topRule,
} from './qk-tui-primitives.mjs';
import { formatMoneyDelta, formatRateBadge, renderLiveTickerTape } from './qk-tui-live.mjs';
import { getKitSopPlaybooks } from './qk-tui-kit-cashclaw.mjs';

export { displayWidth, stripAnsi };

function buildFourCards(state, lang, liveCtx = {}) {
  const norm = normalizeLang(lang);
  const isEn = norm === 'en';
  const poly = state.poly || {};
  const hf = state.hyperforest || {};
  const cc = state.cashclaw || {};
  const d = state.dossier || {};
  const live = liveCtx.live || {};
  const p0Bugs = Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : [];
  const drift = Array.isArray(d.statDriftClusters) ? d.statDriftClusters : [];
  const nearMiss = Array.isArray(d.nearMissClusters) ? d.nearMissClusters : [];
  const supVar = d.suppressedCounts?.varianceInsufficientN ?? 0;
  const wsBadge = formatRateBadge(live.ws);
  const hfBadge = formatRateBadge(live.hfCyc);
  const mtmDelta = formatMoneyDelta(live.mtmDelta);

  const polyStatus = poly.p0Count > 0
    ? colorLevel('WARN', isEn ? `[WARN] ${poly.p0Count} P0 bug` : `[CHÚ Ý] ${poly.p0Count} lỗi P0 (Paper $0)`)
    : colorLevel('SAFE', isEn ? '[SAFE] Collecting paper data' : '[AN TOÀN] Đang gom dữ liệu Paper');

  const card1 = [
    isEn ? '1. POLYKIT — Prediction Markets (Polymarket)' : '1. POLYKIT — Dự đoán thị trường (Polymarket)',
    `   ${isEn ? 'Status   ' : 'Trạng thái'}: ${polyStatus}`,
    `   ${isEn ? 'Paper PnL' : 'Tiền ảo   '}: $${(poly.realizedPnlUsd ?? 0).toFixed(2)} (${poly.resolvedN ?? 0} ${isEn ? 'closed' : 'lệnh chốt'})`,
    `   ${isEn ? 'AI Acc   ' : 'Độ chuẩnAI'}: ${formatBrierHuman(poly.brier, poly.resolvedN, norm)}`,
    `   ${isEn ? 'Live Feed' : 'Luồng live'}: ${liveCtx.polyDetail?.trackedMarkets ?? 0} ${isEn ? 'mkts' : 'kèo'} · ${liveCtx.polyDetail?.openTrades ?? 0} ${isEn ? 'open' : 'mở'}${wsBadge ? ` ${wsBadge}` : ''}`,
    `   ${isEn ? 'Live Gate' : 'Cổng Live '}: ${formatProgressBar(poly.resolvedN ?? 0, 30, 10)} ${poly.resolvedN ?? 0}/30 ${isEn ? 'trades' : 'lệnh'}`,
  ];

  const hfStatus = hf.p0Count > 0
    ? colorLevel('CRITICAL', isEn ? `[CRITICAL] ${hf.p0Count} P0 fault` : `[KHẨN CẤP] ${hf.p0Count} lỗi P0`)
    : colorLevel('SAFE', isEn ? '[SAFE] Shadow monitoring' : '[AN TOÀN] Quét giả lập (Shadow)');

  const card2 = [
    isEn ? '2. HYPERFORESTKIT — Cross-Venue (HL / BN / BY)' : '2. HYPERFORESTKIT — Chênh lệch 3 sàn (HL/BN/BY)',
    `   ${isEn ? 'Status   ' : 'Trạng thái'}: ${hfStatus}`,
    `   ${isEn ? 'Activity ' : 'Hoạt động '}: ${isEn ? 'Open' : 'Mở'}=${hf.openPairs ?? 0} │ RT=${hf.roundTrips ?? 0}/50${hfBadge ? ` ${hfBadge}` : ''}`,
    `   ${isEn ? 'Max Edge ' : 'Cơ hội max'}: +${(hf.maxNearMissEdgeBps ?? 0).toFixed(1)} bps (${isEn ? 'thin book' : 'sổ lệnh mỏng'})`,
    `   ${isEn ? 'Live Gate' : 'Cổng Live '}: ${formatProgressBar(hf.roundTrips ?? 0, 50, 10)} ${hf.roundTrips ?? 0}/50 RT`,
    `   ${isEn ? 'Meaning  ' : 'Ý nghĩa   '}: ${hf.nearMissCount > 0 ? (isEn ? 'Spread spotted; waiting deeper book.' : 'Thấy spread; chờ thanh khoản dày hơn.') : (isEn ? 'Scanning 3 venues cleanly.' : 'Đang quét giá 3 sàn ổn định.')}`,
  ];

  const mtm = Number(liveCtx.ccDetail?.openMtmUsd ?? 0);
  const card3 = [
    isEn ? '3. CASHCLAWKIT — CEX Paper Lab (Frozen $0)' : '3. CASHCLAWKIT — Giao dịch CEX (Paper Lab $0)',
    `   ${isEn ? 'Status   ' : 'Trạng thái'}: ${C.cyan}${isEn ? '[FROZEN SAFE] 100% Paper ($0)' : '[ĐÓNG BĂNG AN TOÀN] 100% Paper ($0)'}${C.reset}`,
    `   ${isEn ? 'Open MTM ' : 'Lãi/Lỗ MTM'}: ${mtm >= 0 ? `${C.green}+` : C.red}$${mtm.toFixed(2)}${C.reset}${mtmDelta ? ` ${mtmDelta}` : ''}`,
    `   ${isEn ? 'Drawdown ' : 'Sụt giảmDD'}: ${(cc.maxDdPct ?? 0).toFixed(2)}% ${formatProgressBar(cc.maxDdPct ?? 0, 3, 8, { warnAtRatio: 0.66 })} (>=3%)`,
    `   ${isEn ? 'Backup DB' : 'Sao lưu DB'}: ${state.backup?.latestDir || (isEn ? 'none' : 'chưa có')} (${state.backup?.count ?? 0} ${isEn ? 'snaps' : 'bản'})`,
    `   ${isEn ? 'Meaning  ' : 'Ý nghĩa   '}: ${isEn ? 'Hard-locked $0; focus on PolyKit.' : 'Khóa cứng $0; tập trung PolyKit.'}`,
  ];

  const card4 = [
    isEn ? '4. R&D BRAIN — Kongming (5 Anti-Overfit Gates)' : '4. BỘ NÃO R&D — Kongming (5 Cổng Chống Overfit)',
    `   ${isEn ? 'Guards   ' : 'Bảo vệ    '}: ${C.green}${isEn ? 'ACTIVE (5 Anti-Overfit Gates)' : 'ĐANG BẬT (Anti-Overfit ACTIVE)'}${C.reset}`,
    `   • ${isEn ? 'P0 Bugs  ' : 'Lỗi P0    '}: ${p0Bugs.length} (${p0Bugs.length > 0 ? (isEn ? 'fix now' : 'sửa ngay / fix now') : 'OK'})`,
    `   • ${isEn ? 'Drift    ' : 'Lệch CL   '}: ${drift.length} (${isEn ? 'suppressed noise' : 'nhiễu bị chặn'}=${supVar})`,
    `   • ${isEn ? 'Near-Miss' : 'Bỏ lỡ     '}: ${nearMiss.length} (max +${(hf.maxNearMissEdgeBps ?? 0).toFixed(1)} bps)`,
    `   ${isEn ? 'Meaning  ' : 'Ý nghĩa   '}: ${drift.length === 0 ? (isEn ? 'Do NOT tune params yet (noise).' : 'CHƯA chỉnh tham số (nhiễu mẫu nhỏ).') : (isEn ? 'Press [4] to inspect verified drift.' : 'Bấm [4] xem chiến lược lệch thật.')}`,
  ];

  return [card1, card2, card3, card4];
}

export function renderMainCanvas(state, { cols = 120, rows, compact = false, lang = 'bi', selectedCard = -1, busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const { overallLevel, exceptions } = evaluateFleetStatus(state, norm);
  const modeBadge = state.isLive
    ? `${C.bgRed}${C.bold}${C.white}[${t(norm, 'modeLive')}]${C.reset}`
    : `${C.cyan}${C.bold}[${t(norm, 'modePaper')}]${C.reset}`;
  const statusKey = overallLevel === 'CRITICAL' ? 'statusCritical' : overallLevel === 'WARN' ? 'statusWarn' : 'statusSafe';
  const statusBadge = colorLevel(overallLevel, `[${t(norm, statusKey)}]`);
  const pulse = liveCtx.live?.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const onlineCount = (state.nodes || []).filter((n) => n.ageLevel !== 'CRITICAL').length;
  const totalCount = Math.max(1, (state.nodes || []).length);
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    topRule(width),
    renderTopTabBar('admin', `${modeBadge} ${statusBadge} ${renderViewModeBadge('non-quant')} ${pulse}`, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `${t(norm, 'updatedLabel')}: ${timeStr} │ ${norm === 'en' ? 'Breaker' : 'Cầu dao (Breaker)'}: ${state.killAllActive ? colorLevel('CRITICAL', t(norm, 'breakerTripped')) : colorLevel('SAFE', t(norm, 'breakerOpen'))} │ ${t(norm, 'nodesLabel')}: ${onlineCount}/${totalCount} │ [l]: ${norm.toUpperCase()}${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    midRule(width),
  ];

  if (exceptions.length === 0) {
    lines.push(boxRow(`${C.green}${t(norm, 'bannerOk')}${C.reset}`, width));
  } else {
    lines.push(boxRow(colorLevel(overallLevel, t(norm, 'bannerActionHeader')), width));
    for (const ex of exceptions.slice(0, 2)) {
      lines.push(boxRow(`  • ${ex.text}`, width));
      lines.push(boxRow(`    ▸ ${C.cyan}${ex.action}${C.reset}`, width));
    }
  }

  const [c1, c2, c3, c4] = buildFourCards(state, norm, liveCtx);
  if (useCompact) {
    lines.push(midRule(width));
    for (const [idx, card] of [c1, c2, c3, c4].entries()) {
      card.forEach((line, i) => {
        const prefix = i === 0 && selectedCard === idx ? `${C.bold}${C.cyan}▸ ` : '';
        lines.push(boxRow(`${prefix}${line}${prefix ? C.reset : ''}`, width));
      });
      lines.push(midRule(width));
    }
  } else {
    lines.push(splitRule(width, '╠', '╦', '╣'));
    lines.push(...renderSideBySide(c1, c2, width, selectedCard, 0, 1));
    lines.push(splitRule(width, '╠', '╬', '╣'));
    lines.push(...renderSideBySide(c3, c4, width, selectedCard, 2, 3));
    lines.push(splitRule(width, '╠', '╩', '╣'));
  }

  lines.push(boxRow(`${C.bold}${norm === 'en' ? 'M1 MAX FLEET' : 'CỤM MÁY M1 MAX FLEET'} (${onlineCount}/${totalCount} ONLINE)${C.reset}`, width));
  if (!state.nodes || state.nodes.length === 0) {
    lines.push(boxRow(`  (${norm === 'en' ? 'No synced nodes yet — press [s] to run qk fleet sync' : 'Chưa có dữ liệu đồng bộ — bấm [s] để chạy qk fleet sync'})`, width));
  } else {
    for (const n of state.nodes) {
      const dot = n.ageLevel === 'CRITICAL' ? `${C.red}○${C.reset}` : `${C.green}●${C.reset}`;
      const tag = colorLevel(n.ageLevel, n.ageLevel === 'CRITICAL' ? '[STALE]' : '[ONLINE]');
      lines.push(
        boxRow(
          `  ${dot} ${n.nodeId} (${n.role}): ${tag} ${n.ageText} │ sha=${n.gitHeadSha} │ Poly=${n.poly?.resolvedN ?? 0} │ HF_cyc=${n.hfCycles} │ P0=${n.p0Count}`,
          width,
        ),
      );
    }
  }

  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}${t(norm, 'sopBar')}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}

export function renderSopDrawer(state, { sopId = 1, kit = 'admin', selectedStep = 0, stepResults = {}, confirmState = null, cols = 120, lang = 'bi', busyText = '' } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const playbooks = getKitSopPlaybooks(kit, state, norm);
  const sop = playbooks.find((p) => p.id === sopId) || playbooks[0];

  const lines = [
    topRule(width),
    boxRow(`${C.bold}${C.cyan}${sop.title}${C.reset}`, width),
    boxRow(`${norm === 'en' ? 'Goal' : 'Mục tiêu (Goal)'}: ${sop.goal}${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`, width),
    midRule(width),
  ];

  sop.steps.forEach((step, idx) => {
    const res = stepResults[step.id];
    const mark = !res ? '[ ]' : res.ok ? `${C.green}[x]${C.reset}` : `${C.red}[!]${C.reset}`;
    const cursor = idx === selectedStep ? `${C.bold}${C.cyan}▸${C.reset}` : ' ';
    const guard = step.confirmWord ? ` ${C.red}(${norm === 'en' ? `type ${step.confirmWord}` : `gõ ${step.confirmWord}`})${C.reset}` : '';
    lines.push(boxRow(`${cursor} ${mark} ${idx + 1}. ${step.label}${guard}`, width));
    if (res?.summary) {
      lines.push(boxRow(`       ▸ ${res.summary}`, width));
    }
  });

  if (confirmState) {
    lines.push(midRule(width));
    lines.push(
      boxRow(
        `${C.bgRed}${C.bold}${C.white} ${norm === 'en' ? '2-STEP CONFIRM' : 'XÁC NHẬN 2 BƯỚC'} ${C.reset} ${norm === 'en' ? `Type exact word "${confirmState.expectedWord}" and press Enter (ESC cancels):` : `Gõ chính xác "${confirmState.expectedWord}" rồi bấm Enter (ESC hủy):`} ${C.bold}${confirmState.typed}_${C.reset}`,
        width,
      ),
    );
  }

  lines.push(midRule(width));
  lines.push(boxRow(`${C.dim}Audit log (0600): ${state.sopAuditPath}${C.reset}`, width));
  lines.push(boxRow(`${C.bold}${t(norm, 'sopHint')}${C.reset}`, width));
  lines.push(botRule(width));
  return lines.join('\n');
}

export function renderGlossaryOverlay({ cols = 120, lang = 'bi' } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const lines = [
    topRule(width),
    boxRow(`${C.bold}${C.cyan}${t(norm, 'helpTitle')}${C.reset}`, width),
    midRule(width),
  ];
  for (const item of GLOSSARY_ENTRIES) {
    const title = norm === 'en' ? item.en.label : norm === 'vi' ? item.vi.label : `${item.vi.label} (${item.en.label})`;
    const explain = norm === 'en' ? item.en.explain : item.vi.explain;
    lines.push(boxRow(`• ${C.bold}${title}${C.reset} [${item.rawKey}] (SOP ${item.sop})`, width));
    lines.push(boxRow(`    ${explain}`, width));
  }
  lines.push(botRule(width));
  return lines.join('\n');
}

export function renderCardDetail(state, { cardIndex = 0, cols = 120, lang = 'bi' } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const d = state.dossier || {};
  const titles = norm === 'en'
    ? ['1. POLYKIT DETAIL', '2. HYPERFORESTKIT DETAIL', '3. CASHCLAWKIT DETAIL', '4. R&D BRAIN & EXPERIMENTS']
    : ['1. CHI TIẾT POLYKIT', '2. CHI TIẾT HYPERFORESTKIT', '3. CHI TIẾT CASHCLAWKIT', '4. CHI TIẾT R&D & LỊCH SỬ THỬ NGHIỆM'];
  const lines = [
    topRule(width),
    boxRow(`${C.bold}${C.cyan}${titles[cardIndex] || titles[0]}${C.reset}   [ESC] ${norm === 'en' ? 'Back' : 'Quay lại'}`, width),
    midRule(width),
  ];
  if (cardIndex === 3) {
    const bugs = Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : [];
    const exps = Array.isArray(d.recentExperiments) ? d.recentExperiments : [];
    lines.push(boxRow(`${C.bold}${norm === 'en' ? 'P0 Bugs' : 'Lỗi P0 (System Bugs)'} (${bugs.length}):${C.reset}`, width));
    if (bugs.length === 0) lines.push(boxRow('  • None', width));
    for (const b of bugs.slice(0, 5)) {
      lines.push(boxRow(`  • [${b.kit}/${b.nodeId}] ${b.eventType} (${b.instrument}) ▸ ${b.rootCauseTag}`, width));
    }
    lines.push(boxRow(`${C.bold}${norm === 'en' ? 'Recent Experiments' : 'Thử nghiệm gần đây (Experiments)'} (${exps.length}):${C.reset}`, width));
    if (exps.length === 0) lines.push(boxRow('  • None', width));
    for (const e of exps.slice(-5)) {
      lines.push(boxRow(`  • ${e.experimentId} [${e.kit}/${e.strategyArm}] ${e.verdict}: ${e.hypothesis}`, width));
    }
  } else {
    const cards = buildFourCards(state, norm);
    for (const row of cards[cardIndex] || []) lines.push(boxRow(row, width));
    lines.push(midRule(width));
    lines.push(boxRow(`${C.bold}${norm === 'en' ? 'Recent SOP Audits:' : 'Lịch sử SOP gần đây (Audits):'}${C.reset}`, width));
    for (const a of (state.recentSopAudits || []).slice(-5)) {
      lines.push(boxRow(`  • ${a.ts} SOP[${a.sopId}] ${a.action} ok=${a.ok}: ${a.summary}`, width));
    }
  }
  lines.push(botRule(width));
  return lines.join('\n');
}
