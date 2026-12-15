/**
 * qk-tui-kit-cashclaw.mjs — CashClawKit Dedicated Canvas, Kit Canvas Dispatcher,
 * and Kit-Specific 5-SOP Playbooks (all destructive actions require 2-step confirmation).
 */

import { formatProgressBar, t } from './qk-tui-glossary.mjs';
import {
  boxRow,
  C,
  clampCols,
  colorLevel,
  hRule,
  renderSideBySide,
  renderTopTabBar,
} from './qk-tui-primitives.mjs';
import { renderHyperForestCanvas, renderPolyCanvas } from './qk-tui-kit-poly-hf.mjs';
import { getSopPlaybooks } from './qk-tui-sops.mjs';

export function renderCashClawCanvas(state, detail, { cols = 120, compact = false, lang = 'vi', busyText = '' } = {}) {
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const isEn = lang === 'en';
  const d = detail || {};
  const level = state.killAllActive || d.killSwitchTriggered ? 'CRITICAL' : d.mtmDdPct >= 3 ? 'WARN' : 'SAFE';
  const badge = `${C.cyan}${C.bold}[${isEn ? 'FROZEN PAPER $0' : 'DONG BANG PAPER $0'}]${C.reset} ${colorLevel(level, `[${t(lang, level === 'CRITICAL' ? 'statusCritical' : level === 'WARN' ? 'statusWarn' : 'statusSafe')}]`)}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    hRule(width, '=', '+'),
    renderTopTabBar('cashclaw', badge, width),
    boxRow(
      `${t(lang, 'updatedLabel')}: ${timeStr} | ${isEn ? 'Posture' : 'The tran'}: ${d.posture || 'PAPER_LAB'} | ${isEn ? 'Paper Eq' : 'Von ao'}: $${(d.equityUsd ?? 0).toFixed(2)} | Pause: ${d.pauseFlag ? colorLevel('WARN', 'ON') : colorLevel('SAFE', 'OFF')}${busyText ? ` | ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    hRule(width, '-', '+'),
  ];

  const diag = state.killAllActive || d.killSwitchTriggered
    ? colorLevel('CRITICAL', isEn ? '[!] BREAKER TRIPPED — CashClawKit paused.' : '[!] CAU DAO DANG CAT — CashClawKit da tam dung.')
    : d.mtmDdPct >= 3 || d.pauseFlag
      ? colorLevel('WARN', isEn ? `[!] ATTENTION: Paper DD=${(d.mtmDdPct ?? 0).toFixed(2)}% | Pause=${d.pauseFlag ? 'ON' : 'OFF'} (still $0 real capital).` : `[!] CHU Y: Sut giam Paper=${(d.mtmDdPct ?? 0).toFixed(2)}% | Pause=${d.pauseFlag ? 'BAT' : 'TAT'} (van $0 von that).`)
      : `${C.green}${isEn ? '[OK] PAPER LAB SAFE ($0 REAL CAPITAL): Live orders hard-locked by doctrine. No intervention needed.' : '[OK] PAPER LAB AN TOAN ($0 VON THAT): Khoa cung lenh tien that theo ky luat. Khong can can thiep.'}${C.reset}`;
  lines.push(boxRow(diag, width));
  lines.push(hRule(width, '-', '+'));

  const left = [
    isEn ? '1. PAPER LAB RISK OVERVIEW' : '1. TONG QUAN RUI RO PAPER LAB',
    `   ${isEn ? 'Real Cap  ' : 'Von that  '}: $0.00 (${isEn ? 'HARD-LOCKED' : 'KHOA CUNG 100% PAPER'})`,
    `   ${isEn ? 'Open MTM  ' : 'Lai/Lo tam'}: ${d.openMtmUsd >= 0 ? '+' : ''}$${(d.openMtmUsd ?? 0).toFixed(2)}`,
    `   ${isEn ? 'Drawdown  ' : 'Sut giamDD'}: ${(d.mtmDdPct ?? 0).toFixed(2)}% ${formatProgressBar(d.mtmDdPct ?? 0, 3, 10)} (warn >=3%)`,
    `   ${isEn ? 'Backup    ' : 'Sao luu   '}: ${state.backup?.latestDir || (isEn ? 'none' : 'chua co')} (${state.backup?.count ?? 0})`,
    `   ${isEn ? 'Meaning   ' : 'Y nghia   '}: ${isEn ? 'Focus attention on PolyKit.' : 'Khong can sua; tap trung PolyKit.'}`,
  ];
  const positions = Array.isArray(d.positions) ? d.positions : [];
  const right = [
    isEn ? `2. OPEN PAPER POSITIONS (${positions.length})` : `2. VI THE PAPER DANG MO (${positions.length})`,
    ...(positions.length === 0
      ? [`   (${isEn ? '0 open paper positions' : 'Khong co vi the paper dang mo'})`]
      : positions.slice(0, 5).map(
          (p) => `   * ${String(p.symbol).padEnd(10)} [${p.side}] in=${p.entryPrice || 0} sl=${p.stopPrice || 0}`,
        )),
  ];

  if (useCompact) {
    left.forEach((l) => lines.push(boxRow(l, width)));
    lines.push(hRule(width, '-', '+'));
    right.forEach((r) => lines.push(boxRow(r, width)));
  } else {
    lines.push(...renderSideBySide(left, right, width));
  }
  lines.push(hRule(width, '-', '+'));

  const bots = Array.isArray(d.bots) ? d.bots : [];
  lines.push(boxRow(`${C.bold}${isEn ? `3. BINH PHAP SUB-BOTS (${bots.length})` : `3. DANH SACH BOT BINH PHAP (${bots.length})`}${C.reset}`, width));
  if (bots.length === 0) {
    lines.push(boxRow(`   (${isEn ? 'No Binh Phap telemetry snapshot found' : 'Chua co du lieu Binh Phap telemetry'})`, width));
  } else {
    for (const b of bots.slice(0, 6)) {
      const id = String(b.botId || b.id || 'bot').slice(0, 20).padEnd(20);
      const sym = String(b.symbol || '').padEnd(9);
      const terrain = String(b.terrain || b.regime || 'FLAT').padEnd(10);
      const reason = String(b.reason || b.action || 'hold');
      lines.push(boxRow(`   * ${id} | ${sym} | ${terrain} | ${reason}`, width));
    }
  }
  lines.push(hRule(width, '-', '+'));
  lines.push(boxRow(`${C.bold}${isEn ? 'CC SOPs: [1] Paper Posture  [2] Pause CC (2-step)  [3] Secrets 0600  [4] Scorecard  [5] Backup DB' : 'SOP CC: [1] Kiem tra Posture  [2] Tam dung CC (2-buoc)  [3] Khoa 0600  [4] Scorecard  [5] Sao luu'}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${isEn ? 'KEYS: [0] Admin  [p/h/c] Switch Kit  [s] Sync  [d] Doctor  [?] Glossary  [Space] Refresh  [q] Quit' : 'PHIM: [0] Admin  [p/h/c] Doi Kit  [s] Dong bo  [d] Bac si  [?] Tu dien  [Space] Lam moi  [q] Thoat'}${C.reset}`, width));
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}

export function renderKitCanvas(kit, state, detail, opts) {
  if (kit === 'poly') return renderPolyCanvas(state, detail, opts);
  if (kit === 'hyperforest') return renderHyperForestCanvas(state, detail, opts);
  if (kit === 'cashclaw') return renderCashClawCanvas(state, detail, opts);
  return null;
}

export function getKitSopPlaybooks(kit, state, lang = 'vi') {
  const base = getSopPlaybooks(state, lang);
  if (!kit || kit === 'admin') return base;
  const isEn = lang === 'en';

  if (kit === 'poly') {
    return [
      { id: 1, title: isEn ? 'POLY SOP [1]: PolyKit Health & Sync' : 'SOP POLY [1]: KIEM TRA SUC KHOE POLYKIT', goal: isEn ? 'Verify daemon status, doctor, and fleet telemetry.' : 'Kiem tra daemon PolyKit, bac si he thong va dong bo 2 may.', steps: [
        { id: 'poly-status', label: isEn ? 'Check PolyKit daemon (`qk poly daemon status`)' : 'Kiem tra trang thai daemon (`qk poly daemon status`)', qkArgs: ['poly', 'daemon', 'status'], safeAuto: true },
        { id: 'doctor', label: isEn ? 'System doctor (`qk doctor`)' : 'Kiem tra he thong (`qk doctor`)', qkArgs: ['doctor', '--json'], safeAuto: true },
        { id: 'fleet-sync', label: isEn ? 'Sync 2-node telemetry (`qk fleet sync`)' : 'Dong bo du lieu 2 may (`qk fleet sync`)', qkArgs: ['fleet', 'sync', '--json'], safeAuto: true },
      ] },
      { id: 2, title: isEn ? 'POLY SOP [2]: Emergency Stop / Breaker (2-Step)' : 'SOP POLY [2]: DUNG KHAN CAP POLYKIT (Chot 2 buoc)', goal: isEn ? 'Halt PolyKit daemon or entire fleet safely.' : 'Dung rieng PolyKit hoac cat cau dao toan cum an toan.', steps: [
        { id: 'poly-stop', label: isEn ? 'STOP PolyKit daemon (`qk poly daemon stop`)' : 'DUNG daemon PolyKit (`qk poly daemon stop`)', qkArgs: ['poly', 'daemon', 'stop'], confirmWord: 'STOP', safeAuto: false },
        ...base[1].steps,
      ] },
      base[2], base[3], base[4],
    ];
  }

  if (kit === 'hyperforest') {
    return [
      { id: 1, title: isEn ? 'HF SOP [1]: 3-Venue Health & Sync' : 'SOP HF [1]: KIEM TRA 3 SAN HYPERFOREST', goal: isEn ? 'Verify HL/BN/BY quote freshness and status.' : 'Kiem tra do tuoi gia 3 san Binance/Bybit/Hyperliquid.', steps: [
        { id: 'hf-status', label: isEn ? 'HyperForest status (`qk hyperforest status`)' : 'Trang thai HyperForest (`qk hyperforest status`)', qkArgs: ['hyperforest', 'status', '--json'], safeAuto: true },
        { id: 'fleet-sync', label: isEn ? 'Sync 2-node telemetry (`qk fleet sync`)' : 'Dong bo du lieu 2 may (`qk fleet sync`)', qkArgs: ['fleet', 'sync', '--json'], safeAuto: true },
      ] },
      { id: 2, title: isEn ? 'HF SOP [2]: Kill HyperForest / Fleet (2-Step)' : 'SOP HF [2]: CAT CAU DAO HYPERFOREST (Chot 2 buoc)', goal: isEn ? 'Trip HyperForest kill switch or fleet breaker.' : 'Kich hoat kill_switch HyperForest hoac cau dao tong.', steps: [
        { id: 'hf-kill', label: isEn ? 'KILL HyperForest (`qk hyperforest kill`)' : 'CAT cau dao HyperForest (`qk hyperforest kill`)', qkArgs: ['hyperforest', 'kill'], confirmWord: 'KILL', safeAuto: false },
        ...base[1].steps,
      ] },
      { id: 3, title: isEn ? 'HF SOP [3]: Shadow -> Live Promote Check' : 'SOP HF [3]: KIEM TRA CONG PROMOTE SHADOW -> LIVE', goal: isEn ? 'Run objective HyperForest promotion gate.' : 'Kiem tra cong 50 RT va do an toan truoc khi len Live.', steps: [
        { id: 'hf-promote', label: isEn ? 'Run promote check (`qk hyperforest promote-check`)' : 'Chay kiem tra Promote (`qk hyperforest promote-check`)', qkArgs: ['hyperforest', 'promote-check', '--json'], safeAuto: true },
      ] },
      base[3], base[4],
    ];
  }

  // cashclaw
  return [
    { id: 1, title: isEn ? 'CC SOP [1]: CashClaw Paper Lab Check' : 'SOP CC [1]: KIEM TRA PAPER LAB CASHCLAW', goal: isEn ? 'Check CashClaw posture and status ($0 real capital).' : 'Kiem tra the tran Binh Phap va trang thai Paper Lab ($0).', steps: [
      { id: 'cc-posture', label: isEn ? 'Paper posture (`qk cashclaw paper-ledger posture`)' : 'The tran Paper (`qk cashclaw paper-ledger posture`)', qkArgs: ['cashclaw', 'paper-ledger', 'posture'], safeAuto: true },
      { id: 'cc-status', label: isEn ? 'CashClaw status (`qk cashclaw status`)' : 'Trang thai CashClaw (`qk cashclaw status`)', qkArgs: ['cashclaw', 'status', '--json'], safeAuto: true },
    ] },
    { id: 2, title: isEn ? 'CC SOP [2]: Pause CashClaw / Fleet (2-Step)' : 'SOP CC [2]: TAM DUNG CASHCLAW / CAU DAO (Chot 2 buoc)', goal: isEn ? 'Pause CashClawKit or halt entire fleet.' : 'Tam dung CashClawKit hoac cat cau dao toan cum.', steps: [
      { id: 'cc-stop', label: isEn ? 'STOP CashClaw (`qk cashclaw stop`)' : 'TAM DUNG CashClaw (`qk cashclaw stop`)', qkArgs: ['cashclaw', 'stop'], confirmWord: 'STOP', safeAuto: false },
      ...base[1].steps,
    ] },
    base[2],
    { id: 4, title: isEn ? 'CC SOP [4]: CashClaw Scorecard & R&D' : 'SOP CC [4]: SCORECARD & R&D CASHCLAW', goal: isEn ? 'Inspect Paper Lab scorecard and fleet R&D digest.' : 'Xem bang diem Paper Lab va bao cao R&D.', steps: [
      { id: 'cc-score', label: isEn ? 'Paper scorecard (`qk cashclaw paper-ledger scorecard`)' : 'Bang diem Paper (`qk cashclaw paper-ledger scorecard`)', qkArgs: ['cashclaw', 'paper-ledger', 'scorecard'], safeAuto: true },
      ...base[3].steps,
    ] },
    base[4],
  ];
}
