/**
 * qk-tui-kit-poly-hf.mjs — Nasdaq-Style Bilingual Live Canvases for PolyKit & HyperForestKit.
 */

import { formatBrierHuman, formatProgressBar, normalizeLang, t } from './qk-tui-glossary.mjs';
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
import { formatRateBadge, renderLiveTickerTape } from './qk-tui-live.mjs';

function fmtCount(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

export function renderPolyCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const isEn = norm === 'en';
  const poly = state.poly || {};
  const d = detail || {};
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const level = state.killAllActive ? 'CRITICAL' : poly.p0Count > 0 ? 'WARN' : 'SAFE';
  const badge = `${state.isLive ? `${C.bgRed}${C.bold}${C.white}[LIVE]${C.reset}` : `${C.cyan}${C.bold}[${t(norm, 'modePaper')}]${C.reset}`} ${colorLevel(level, `[${t(norm, level === 'CRITICAL' ? 'statusCritical' : level === 'WARN' ? 'statusWarn' : 'statusSafe')}]`)} ${renderViewModeBadge('non-quant')} ${pulse}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    topRule(width),
    renderTopTabBar('poly', badge, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `${t(norm, 'updatedLabel')}: ${timeStr} │ PID: ${d.pid ?? 'offline'} │ Model: ${d.llmModel} │ ${isEn ? 'Paused' : 'Tạm dừng (Paused)'}: ${d.paused ? colorLevel('WARN', 'YES') : colorLevel('SAFE', isEn ? 'NO' : 'KHÔNG')} │ [l]: ${norm.toUpperCase()}${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    midRule(width),
  ];

  const resolvedN = poly.resolvedN ?? 0;
  const diag = state.killAllActive
    ? colorLevel('CRITICAL', isEn ? '◆ MASTER KILL_ALL ACTIVE — PolyKit entries halted.' : '◆ CẦU DAO TỔNG ĐANG CẮT — PolyKit đã dừng vào lệnh.')
    : poly.p0Count > 0
      ? colorLevel('WARN', isEn ? `◆ ${poly.p0Count} P0 bug(s) in PolyKit (PAPER $0). Press [4] to inspect R&D Dossier.` : `◆ POLYKIT CÓ ${poly.p0Count} LỖI P0 (PAPER $0 — KHÔNG MẤT TIỀN THẬT): Bấm [4] xem báo cáo R&D.`)
      : resolvedN >= 30
        ? `${C.green}${isEn ? `[OK] POLYKIT SAMPLE READY (${resolvedN}/30): Press [3] to run Live Gate check.` : `[OK] POLYKIT ĐÃ ĐỦ MẪU (${resolvedN}/30): Bấm [3] để kiểm tra cổng Live.`}${C.reset}`
        : `${C.green}${isEn ? `[OK] POLYKIT STABLE: Gathering Paper sample (${resolvedN}/30). Keep in Paper, no manual tuning.` : `[OK] POLYKIT ỔN ĐỊNH: Đang gom mẫu Paper (${resolvedN}/30). CHƯA đủ 30 lệnh — giữ nguyên Paper.`}${C.reset}`;
  lines.push(boxRow(diag, width));

  const wsBadge = formatRateBadge(live.ws);
  const bnBadge = formatRateBadge(live.bn);
  const qwenBadge = formatRateBadge(live.qwen);
  const left = [
    isEn ? '1. LIVE DAEMON & DATA STREAM (LOCAL M1)' : '1. LUỒNG DỮ LIỆU & DAEMON TRỰC TIẾP (LOCAL M1)',
    `   ${isEn ? 'Mode      ' : 'Chế độ    '}: ${d.mode}${d.disableMtmStopLoss ? ' (no-MTM-SL)' : ''}`,
    `   ${isEn ? 'Markets   ' : 'Thị trường'}: ${d.trackedMarkets} ${isEn ? 'tracked' : 'kèo theo dõi'} │ ${d.openTrades} ${isEn ? 'open' : 'lệnh mở'}`,
    `   ${isEn ? 'WS Stream ' : 'Luồng WS  '}: ${fmtCount(d.wsMessages)}${wsBadge ? ` ${wsBadge}` : ''} │ BN: ${fmtCount(d.binanceTicks)}${bnBadge ? ` ${bnBadge}` : ''}`,
    `   ${isEn ? 'Qwen4 AI  ' : 'AI Qwen4  '}: ${d.qwenCalibrations} ${isEn ? 'calibrations' : 'hiệu chuẩn'}${qwenBadge ? ` ${qwenBadge}` : ''} │ Sniper=${d.sniperEntries}`,
    `   ${isEn ? 'Heartbeat ' : 'Nhịp tim  '}: ${colorLevel(d.heartbeatLevel, `● ${d.heartbeatAgeText}`)}`,
  ];
  const right = [
    isEn ? '2. PERFORMANCE & LIVE GATE (FLEET)' : '2. HIỆU SUẤT & CỔNG LÊN TIỀN THẬT (FLEET)',
    `   ${isEn ? 'Paper PnL ' : 'Tiền ảo   '}: $${(poly.realizedPnlUsd ?? 0).toFixed(2)} (${resolvedN} ${isEn ? 'closed' : 'lệnh chốt'})`,
    `   ${isEn ? 'AI Acc    ' : 'Độ chuẩnAI'}: ${formatBrierHuman(poly.brier, resolvedN, norm)}`,
    `   ${isEn ? 'CLV Edge  ' : 'Lợi thếCLV'}: ${poly.avgClvBps !== null && resolvedN >= 30 ? `${poly.avgClvBps} bps` : isEn ? 'Insufficient sample' : 'Chưa đủ mẫu (mục tiêu >+20 bps)'}`,
    `   ${isEn ? 'Live Gate ' : 'Tiến độ   '}: ${formatProgressBar(resolvedN, 30, 10)} ${resolvedN}/30 │ P0=${poly.p0Count ?? 0}`,
    `   ${isEn ? 'Meaning   ' : 'Ý nghĩa   '}: ${resolvedN < 30 ? (isEn ? 'Hold Paper until N>=30.' : 'Giữ Paper cho đến khi đủ >=30 lệnh.') : (isEn ? 'Ready for SOP [3] Live Gate check.' : 'Đã đủ mẫu — bấm [3] kiểm tra cổng Live.')}`,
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

  lines.push(boxRow(`${C.bold}${isEn ? '3. LATEST SCANNER HANDOFF' : '3. PHIÊN QUÉT GẦN NHẤT (Scanner Handoff)'} (seq #${d.sessionSeq ?? 'n/a'} │ ${d.lastMode || 'idle'})${C.reset}`, width));
  lines.push(boxRow(`   ${isEn ? 'Summary' : 'Tóm tắt'}: ${d.lastSummary || (isEn ? 'No scanner handoff recorded yet.' : 'Chưa có dữ liệu phiên quét.')}`, width));
  lines.push(boxRow(`   ${isEn ? 'Zero-trade streak' : 'Chuỗi 0 kèo'}: ${d.consecutiveZeroTradeTurns} — ${isEn ? 'Strict discipline active; do not force entries.' : 'Bot đang giữ kỷ luật (Strict discipline), không vào lệnh bừa.'}`, width));
  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}${isEn ? 'POLY SOPs: [1] Poly Health  [2] Stop/Kill (2-step)  [3] Live Gate  [4] R&D Dossier  [5] Backup DB' : 'SOP POLY: [1] Sức khỏe Poly  [2] Tạm dừng/Cắt cầu dao (2 bước)  [3] Cổng Live  [4] Báo cáo R&D  [5] Sao lưu'}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}

export function renderHyperForestCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const isEn = norm === 'en';
  const hf = state.hyperforest || {};
  const d = detail || {};
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const hfBadge = formatRateBadge(live.hfCyc);
  const coins = Array.isArray(d.coins) ? d.coins : [];
  const allVenuesOk = coins.length > 0 && coins.every((c) => c.binance && c.bybit && c.hyperliquid);
  const level = state.killAllActive || d.killFlag || hf.p0Count > 0 ? 'CRITICAL' : !allVenuesOk && coins.length > 0 ? 'WARN' : 'SAFE';
  const badge = `${C.cyan}${C.bold}[SHADOW $0]${C.reset} ${colorLevel(level, `[${t(norm, level === 'CRITICAL' ? 'statusCritical' : level === 'WARN' ? 'statusWarn' : 'statusSafe')}]`)} ${renderViewModeBadge('non-quant')} ${pulse}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    topRule(width),
    renderTopTabBar('hyperforest', badge, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `${t(norm, 'updatedLabel')}: ${timeStr} │ ${isEn ? 'Cycles' : 'Chu kỳ'}: ${d.cycles ?? 0}${hfBadge ? ` ${hfBadge}` : ''} (seq #${d.seq ?? 0}) │ Shadow Eq: $${(d.equityUsd ?? 0).toFixed(2)} │ KillFlag: ${d.killFlag ? colorLevel('CRITICAL', 'ON') : colorLevel('SAFE', 'OFF')} │ [l]: ${norm.toUpperCase()}${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    midRule(width),
  ];

  const diag = state.killAllActive || d.killFlag
    ? colorLevel('CRITICAL', isEn ? '◆ KILL SWITCH ACTIVE — HyperForestKit halted.' : '◆ CẦU DAO HYPERFOREST ĐANG CẮT — Đã dừng quét/vào lệnh.')
    : hf.p0Count > 0
      ? colorLevel('CRITICAL', isEn ? `◆ ${hf.p0Count} P0 fault(s) in HyperForestKit. Press [4] to inspect R&D Dossier.` : `◆ Có ${hf.p0Count} lỗi P0 ở HyperForestKit. Bấm [4] xem báo cáo R&D.`)
      : coins.length === 0
        ? colorLevel('WARN', isEn ? '◆ Waiting for shadow_state.json quote snapshot from 3 venues.' : '◆ Đang chờ dữ liệu shadow_state.json từ 3 sàn.')
        : !allVenuesOk
          ? colorLevel('WARN', isEn ? '◆ One or more venue feeds are stale — press [1] to run 3-Venue Status.' : '◆ Có sàn bị chậm giá — bấm [1] để kiểm tra trạng thái 3 sàn.')
          : `${C.green}${isEn ? '[OK] SHADOW STABLE: 3 venues (Binance/Bybit/Hyperliquid) streaming fresh quotes; thin-book guard active.' : '[OK] SHADOW ỔN ĐỊNH: Cả 3 sàn (Binance/Bybit/Hyperliquid) đều tươi giá; chống trượt giá đang bật.'}${C.reset}`;
  lines.push(boxRow(diag, width));

  const dot = (ok) => (ok ? `${C.green}●${C.reset}` : `${C.red}○${C.reset}`);
  const left = [
    isEn ? '1. 3-VENUE QUOTE FRESHNESS (BN / BY / HL)' : '1. ĐỘ TƯƠI GIÁ 3 SÀN TRỰC TIẾP (BN / BY / HL)',
    ...(coins.length === 0
      ? [`   (${isEn ? 'No shadow_state.json found yet' : 'Chưa có dữ liệu shadow_state.json'})`]
      : coins.slice(0, 6).map((c) => `   ${c.symbol.padEnd(5)} │ BN ${dot(c.binance)}  BY ${dot(c.bybit)}  HL ${dot(c.hyperliquid)}  ${formatProgressBar(c.maxEdgeBps, 30, 6)} +${c.maxEdgeBps.toFixed(1)}bps`)),
    `   ${isEn ? 'Heartbeat' : 'Nhịp tim '}: ${colorLevel(d.heartbeatLevel, `● ${d.heartbeatAgeText}`)}`,
  ];
  const openDot = (live.pulseOn ?? (Math.floor((state.nowMs || Date.now()) / 1000) % 2 === 0)) ? `${C.cyan}${C.bold}●${C.reset}` : `${C.dim}○${C.reset}`;
  const right = [
    isEn ? '2. SHADOW -> LIVE PROMOTION GATE' : '2. TIẾN ĐỘ CỔNG PROMOTE (SHADOW -> LIVE)',
    `   ${isEn ? 'Open Pairs' : 'Cặp đang mở'}: ${(d.openPairsCount ?? 0) > 0 ? `${openDot} ` : ''}${d.openPairsCount ?? 0} │ ${isEn ? 'Round Trips' : 'Vòng chốt'}: ${hf.roundTrips ?? 0}/50`,
    `   ${isEn ? 'Progress  ' : 'Tiến độ    '}: ${formatProgressBar(hf.roundTrips ?? 0, 50, 10)} ${hf.roundTrips ?? 0}/50 RT`,
    `   ${isEn ? 'Max Edge  ' : 'Cơ hội max '}: +${(hf.maxNearMissEdgeBps ?? 0).toFixed(2)} bps (${isEn ? 'near-miss' : 'bỏ lỡ'}=${hf.nearMissCount ?? 0})`,
    `   ${isEn ? 'P0 Faults ' : 'Lỗi P0     '}: ${hf.p0Count ?? 0} (${hf.p0Count > 0 ? 'FIX NOW' : 'OK'})`,
    `   ${isEn ? 'Meaning   ' : 'Ý nghĩa    '}: ${isEn ? 'Wait for 50 clean round-trips before Live.' : 'Chờ đủ 50 vòng RT sạch trước khi xét lên Live.'}`,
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

  lines.push(boxRow(`${C.bold}${isEn ? '3. SPREAD OPPORTUNITIES & SAFETY VETO (NON-QUANT)' : '3. BẢNG SOI CHÊNH LỆCH & LÝ DO CHẶN AN TOÀN (NON-QUANT)'}${C.reset}`, width));
  if (coins.length === 0) {
    lines.push(boxRow(`   (${isEn ? 'Waiting for cross-venue quote snapshot' : 'Đang chờ dữ liệu quét 3 sàn'})`, width));
  } else {
    for (const c of coins.slice(0, 6)) {
      const vetoLow = c.lastVeto.toLowerCase();
      const humanVeto = vetoLow.includes('thin_book') || vetoLow.includes('unfillable')
        ? (isEn ? `Thin orderbook (${c.lastVeto}) -> waiting deeper liquidity` : `Sổ lệnh mỏng (Thin book) ▸ chờ thanh khoản dày hơn (${c.lastVeto})`)
        : c.lastVeto;
      lines.push(boxRow(`   • ${c.symbol.padEnd(5)} │ MaxEdge: +${c.maxEdgeBps.toFixed(2).padStart(5)} bps │ ${humanVeto}`, width));
    }
  }
  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}${isEn ? 'HF SOPs: [1] 3-Venue Status  [2] Kill HF (2-step)  [3] Promote Check  [4] Near-Miss R&D  [5] Backup WAL' : 'SOP HF: [1] Kiểm tra 3 sàn  [2] Cắt cầu dao HF (2 bước)  [3] Kiểm tra Promote  [4] Near-Miss R&D  [5] Sao lưu'}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}
