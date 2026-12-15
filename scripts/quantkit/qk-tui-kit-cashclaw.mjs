/**
 * qk-tui-kit-cashclaw.mjs — Nasdaq-Style Bilingual CashClawKit Canvas, Kit Dispatcher,
 * and Kit-Specific 5-SOP Playbooks (all stop/kill actions require 2-step confirmation).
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
import { formatMoneyDelta, renderLiveTickerTape } from './qk-tui-live.mjs';
import { renderHyperForestCanvas, renderPolyCanvas } from './qk-tui-kit-poly-hf.mjs';
import { computeSlDistPct } from './qk-tui-quant-kits.mjs';
import { getSopPlaybooks } from './qk-tui-sops.mjs';

function translateTerrain(raw, isEn) {
  const s = String(raw || 'FLAT').toUpperCase();
  if (s === 'QUAI_DIA') return isEn ? 'CHOP (QUAI_DIA)' : 'Quái Địa / Chop';
  if (s === 'THONG_DIA') return isEn ? 'TREND (THONG_DIA)' : 'Thông Địa / Trend';
  if (s === 'TAN_DIA') return isEn ? 'FLAT (TAN_DIA)' : 'Tán Địa / Flat';
  return s;
}

export function renderCashClawCanvas(state, detail, { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {} } = {}) {
  const norm = normalizeLang(lang);
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const isEn = norm === 'en';
  const d = detail || {};
  const live = liveCtx.live || {};
  const pulse = live.pulse || `${C.green}● LIVE 1s${C.reset}`;
  const mtmDelta = formatMoneyDelta(live.mtmDelta);
  const level = state.killAllActive || d.killSwitchTriggered ? 'CRITICAL' : d.mtmDdPct >= 3 || d.pauseFlag ? 'WARN' : 'SAFE';
  const badge = `${C.cyan}${C.bold}[${isEn ? 'FROZEN PAPER $0' : 'ĐÓNG BĂNG PAPER $0'}]${C.reset} ${colorLevel(level, `[${t(norm, level === 'CRITICAL' ? 'statusCritical' : level === 'WARN' ? 'statusWarn' : 'statusSafe')}]`)} ${renderViewModeBadge('non-quant')} ${pulse}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    topRule(width),
    renderTopTabBar('cashclaw', badge, width, { lang: norm, entitledKits: state.entitledKits }),
    renderLiveTickerTape(state, liveCtx, width),
    midRule(width),
    boxRow(
      `${t(norm, 'updatedLabel')}: ${timeStr} │ ${isEn ? 'Posture' : 'Thế trận'}: ${d.posture || 'PAPER_LAB'} │ ${isEn ? 'Paper Eq' : 'Vốn ảo'}: $${(d.equityUsd ?? 0).toFixed(2)} │ Pause: ${d.pauseFlag ? colorLevel('WARN', 'ON') : colorLevel('SAFE', 'OFF')} │ [l]: ${norm.toUpperCase()}${busyText ? ` │ ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    midRule(width),
  ];

  const diag = state.killAllActive || d.killSwitchTriggered
    ? colorLevel('CRITICAL', isEn ? '◆ BREAKER TRIPPED — CashClawKit paused.' : '◆ CẦU DAO ĐANG CẮT — CashClawKit đã tạm dừng.')
    : d.mtmDdPct >= 3 || d.pauseFlag
      ? colorLevel('WARN', isEn ? `◆ ATTENTION: Paper DD=${(d.mtmDdPct ?? 0).toFixed(2)}% │ Pause=${d.pauseFlag ? 'ON' : 'OFF'} (still $0 real capital).` : `◆ CHÚ Ý: Sụt giảm Paper=${(d.mtmDdPct ?? 0).toFixed(2)}% │ Pause=${d.pauseFlag ? 'BẬT' : 'TẮT'} (vẫn $0 vốn thật).`)
      : `${C.green}${isEn ? '[OK] PAPER LAB SAFE ($0 REAL CAPITAL): Live orders hard-locked by doctrine. No intervention needed.' : '[OK] PAPER LAB AN TOÀN ($0 VỐN THẬT): Khóa cứng lệnh tiền thật theo kỷ luật. Không cần can thiệp.'}${C.reset}`;
  lines.push(boxRow(diag, width));

  const left = [
    isEn ? '1. PAPER LAB RISK OVERVIEW' : '1. TỔNG QUAN RỦI RO PAPER LAB',
    `   ${isEn ? 'Real Cap  ' : 'Vốn thật  '}: $0.00 (${isEn ? 'HARD-LOCKED' : 'KHÓA CỨNG 100% PAPER'})`,
    `   ${isEn ? 'Open MTM  ' : 'Lãi/Lỗ MTM'}: ${d.openMtmUsd >= 0 ? `${C.green}+` : C.red}$${(d.openMtmUsd ?? 0).toFixed(2)}${C.reset}${mtmDelta ? ` ${mtmDelta}` : ''}`,
    `   ${isEn ? 'Drawdown  ' : 'Sụt giảmDD'}: ${(d.mtmDdPct ?? 0).toFixed(2)}% ${formatProgressBar(d.mtmDdPct ?? 0, 3, 10, { warnAtRatio: 0.66 })} (>=3%)`,
    `   ${isEn ? 'Backup DB ' : 'Sao lưu DB'}: ${state.backup?.latestDir || (isEn ? 'none' : 'chưa có')} (${state.backup?.count ?? 0})`,
    `   ${isEn ? 'Meaning   ' : 'Ý nghĩa   '}: ${isEn ? 'Focus attention on PolyKit.' : 'Không cần sửa; tập trung PolyKit.'}`,
  ];
  const positions = Array.isArray(d.positions) ? d.positions : [];
  const right = [
    isEn ? `2. OPEN PAPER POSITIONS (${positions.length})` : `2. VỊ THẾ PAPER ĐANG MỞ (${positions.length})`,
    ...(positions.length === 0
      ? [`   (${isEn ? '0 open paper positions' : 'Không có vị thế paper đang mở'})`]
      : positions.slice(0, 5).map((p) => {
          const slPct = computeSlDistPct(p.side, p.entryPrice, p.stopPrice);
          const slDist = slPct !== null ? ` (${slPct >= 0 ? '+' : ''}${slPct.toFixed(1)}%)` : '';
          const openDot = (live.pulseOn ?? (Math.floor((state.nowMs || Date.now()) / 1000) % 2 === 0)) ? `${C.cyan}${C.bold}●${C.reset}` : `${C.dim}○${C.reset}`;
          return `   ${openDot} ${String(p.symbol).slice(0, 15).padEnd(15)} [${p.side}] sl=${p.stopPrice ? Number(p.stopPrice).toFixed(4) : 'n/a'}${slDist}`;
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

  const bots = Array.isArray(d.bots) ? d.bots : [];
  lines.push(boxRow(`${C.bold}${isEn ? `3. BINH PHAP SUB-BOTS (${bots.length})` : `3. DANH SÁCH BOT BINH PHÁP (${bots.length})`}${C.reset}`, width));
  if (bots.length === 0) {
    lines.push(boxRow(`   (${isEn ? 'No Binh Phap telemetry snapshot found' : 'Chưa có dữ liệu Binh Pháp telemetry'})`, width));
  } else {
    for (const b of bots.slice(0, 6)) {
      const id = String(b.botId || b.id || 'bot').slice(0, 18).padEnd(18);
      const terrain = translateTerrain(b.terrain || b.regime, isEn).padEnd(18);
      const reason = String(b.reason || b.action || 'hold');
      lines.push(boxRow(`   • ${id} │ ${terrain} │ ${reason}`, width));
    }
  }
  lines.push(midRule(width));
  lines.push(boxRow(`${C.bold}${isEn ? 'CC SOPs: [1] Paper Posture  [2] Pause CC (2-step)  [3] Secrets 0600  [4] Scorecard  [5] Backup DB' : 'SOP CC: [1] Kiểm tra Posture  [2] Tạm dừng CC (2 bước)  [3] Khóa 0600  [4] Scorecard  [5] Sao lưu'}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(norm, 'ctrlBar')}${C.reset}`, width));
  lines.push(botRule(width));
  return fitFrameToRows(lines, width, rows).join('\n');
}

export function renderKitCanvas(kit, state, detail, opts) {
  if (kit === 'poly') return renderPolyCanvas(state, detail, opts);
  if (kit === 'hyperforest') return renderHyperForestCanvas(state, detail, opts);
  if (kit === 'cashclaw') return renderCashClawCanvas(state, detail, opts);
  return null;
}

export function getKitSopPlaybooks(kit, state, lang = 'bi') {
  const norm = normalizeLang(lang);
  const base = getSopPlaybooks(state, norm);
  if (!kit || kit === 'admin') return base;
  const isEn = norm === 'en';

  if (kit === 'poly') {
    return [
      { id: 1, title: isEn ? 'POLY SOP [1]: PolyKit Health & Sync' : 'SOP POLY [1]: KIỂM TRA SỨC KHỎE POLYKIT', goal: isEn ? 'Verify daemon status, doctor, and fleet telemetry.' : 'Kiểm tra daemon PolyKit, bác sĩ hệ thống và đồng bộ 2 máy.', steps: [
        { id: 'poly-status', label: isEn ? 'Check PolyKit daemon (`qk poly daemon status`)' : 'Kiểm tra trạng thái daemon (`qk poly daemon status`)', qkArgs: ['poly', 'daemon', 'status'], safeAuto: true },
        { id: 'doctor', label: isEn ? 'System doctor (`qk doctor`)' : 'Kiểm tra hệ thống (`qk doctor`)', qkArgs: ['doctor', '--json'], safeAuto: true },
        { id: 'fleet-sync', label: isEn ? 'Sync 2-node telemetry (`qk fleet sync`)' : 'Đồng bộ dữ liệu 2 máy (`qk fleet sync`)', qkArgs: ['fleet', 'sync', '--json'], safeAuto: true },
      ] },
      { id: 2, title: isEn ? 'POLY SOP [2]: Emergency Stop / Breaker (2-Step)' : 'SOP POLY [2]: DỪNG KHẨN CẤP POLYKIT (Chốt 2 bước)', goal: isEn ? 'Halt PolyKit daemon or entire fleet safely.' : 'Dừng riêng PolyKit hoặc cắt cầu dao toàn cụm an toàn.', steps: [
        { id: 'poly-stop', label: isEn ? 'STOP PolyKit daemon (`qk poly daemon stop`)' : 'DỪNG daemon PolyKit (`qk poly daemon stop`)', qkArgs: ['poly', 'daemon', 'stop'], confirmWord: 'STOP', safeAuto: false },
        ...base[1].steps,
      ] },
      base[2], base[3], base[4],
    ];
  }

  if (kit === 'hyperforest') {
    return [
      { id: 1, title: isEn ? 'HF SOP [1]: 3-Venue Health & Sync' : 'SOP HF [1]: KIỂM TRA 3 SÀN HYPERFOREST', goal: isEn ? 'Verify HL/BN/BY quote freshness and status.' : 'Kiểm tra độ tươi giá 3 sàn Binance/Bybit/Hyperliquid.', steps: [
        { id: 'hf-status', label: isEn ? 'HyperForest status (`qk hyperforest status`)' : 'Trạng thái HyperForest (`qk hyperforest status`)', qkArgs: ['hyperforest', 'status', '--json'], safeAuto: true },
        { id: 'fleet-sync', label: isEn ? 'Sync 2-node telemetry (`qk fleet sync`)' : 'Đồng bộ dữ liệu 2 máy (`qk fleet sync`)', qkArgs: ['fleet', 'sync', '--json'], safeAuto: true },
      ] },
      { id: 2, title: isEn ? 'HF SOP [2]: Kill HyperForest / Fleet (2-Step)' : 'SOP HF [2]: CẮT CẦU DAO HYPERFOREST (Chốt 2 bước)', goal: isEn ? 'Trip HyperForest kill switch or fleet breaker.' : 'Kích hoạt kill_switch HyperForest hoặc cầu dao tổng.', steps: [
        { id: 'hf-kill', label: isEn ? 'KILL HyperForest (`qk hyperforest kill`)' : 'CẮT cầu dao HyperForest (`qk hyperforest kill`)', qkArgs: ['hyperforest', 'kill'], confirmWord: 'KILL', safeAuto: false },
        ...base[1].steps,
      ] },
      { id: 3, title: isEn ? 'HF SOP [3]: Shadow -> Live Promote Check' : 'SOP HF [3]: KIỂM TRA CỔNG PROMOTE SHADOW -> LIVE', goal: isEn ? 'Run objective HyperForest promotion gate.' : 'Kiểm tra cổng 50 RT và độ an toàn trước khi lên Live.', steps: [
        { id: 'hf-promote', label: isEn ? 'Run promote check (`qk hyperforest promote-check`)' : 'Chạy kiểm tra Promote (`qk hyperforest promote-check`)', qkArgs: ['hyperforest', 'promote-check', '--json'], safeAuto: true },
      ] },
      base[3], base[4],
    ];
  }

  return [
    { id: 1, title: isEn ? 'CC SOP [1]: CashClaw Paper Lab Check' : 'SOP CC [1]: KIỂM TRA PAPER LAB CASHCLAW', goal: isEn ? 'Check CashClaw posture and status ($0 real capital).' : 'Kiểm tra thế trận Binh Pháp và trạng thái Paper Lab ($0).', steps: [
      { id: 'cc-posture', label: isEn ? 'Paper posture (`qk cashclaw paper-ledger posture`)' : 'Thế trận Paper (`qk cashclaw paper-ledger posture`)', qkArgs: ['cashclaw', 'paper-ledger', 'posture'], safeAuto: true },
      { id: 'cc-status', label: isEn ? 'CashClaw status (`qk cashclaw status`)' : 'Trạng thái CashClaw (`qk cashclaw status`)', qkArgs: ['cashclaw', 'status', '--json'], safeAuto: true },
    ] },
    { id: 2, title: isEn ? 'CC SOP [2]: Pause CashClaw / Fleet (2-Step)' : 'SOP CC [2]: TẠM DỪNG CASHCLAW / CẦU DAO (Chốt 2 bước)', goal: isEn ? 'Pause CashClawKit or halt entire fleet.' : 'Tạm dừng CashClawKit hoặc cắt cầu dao toàn cụm.', steps: [
      { id: 'cc-stop', label: isEn ? 'STOP CashClaw (`qk cashclaw stop`)' : 'TẠM DỪNG CashClaw (`qk cashclaw stop`)', qkArgs: ['cashclaw', 'stop'], confirmWord: 'STOP', safeAuto: false },
      ...base[1].steps,
    ] },
    base[2],
    { id: 4, title: isEn ? 'CC SOP [4]: CashClaw Scorecard & R&D' : 'SOP CC [4]: SCORECARD & R&D CASHCLAW', goal: isEn ? 'Inspect Paper Lab scorecard and fleet R&D digest.' : 'Xem bảng điểm Paper Lab và báo cáo R&D.', steps: [
      { id: 'cc-score', label: isEn ? 'Paper scorecard (`qk cashclaw paper-ledger scorecard`)' : 'Bảng điểm Paper (`qk cashclaw paper-ledger scorecard`)', qkArgs: ['cashclaw', 'paper-ledger', 'scorecard'], safeAuto: true },
      ...base[3].steps,
    ] },
    base[4],
  ];
}
