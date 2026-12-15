/**
 * qk-tui-kit-poly-hf.mjs — Dedicated Non-Quant Canvases for PolyKit & HyperForestKit.
 */

import { formatBrierHuman, formatProgressBar, t } from './qk-tui-glossary.mjs';
import {
  boxRow,
  C,
  clampCols,
  colorLevel,
  hRule,
  renderSideBySide,
  renderTopTabBar,
} from './qk-tui-primitives.mjs';

function fmtCount(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

export function renderPolyCanvas(state, detail, { cols = 120, compact = false, lang = 'vi', busyText = '' } = {}) {
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const isEn = lang === 'en';
  const poly = state.poly || {};
  const d = detail || {};
  const level = state.killAllActive ? 'CRITICAL' : poly.p0Count > 0 ? 'WARN' : 'SAFE';
  const badge = `${state.isLive ? `${C.bgRed}${C.bold}${C.white}[LIVE]${C.reset}` : `${C.cyan}${C.bold}[${t(lang, 'modePaper')}]${C.reset}`} ${colorLevel(level, `[${t(lang, level === 'CRITICAL' ? 'statusCritical' : level === 'WARN' ? 'statusWarn' : 'statusSafe')}]`)}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    hRule(width, '=', '+'),
    renderTopTabBar('poly', badge, width),
    boxRow(
      `${t(lang, 'updatedLabel')}: ${timeStr} | PID: ${d.pid ?? 'offline'} | Model: ${d.llmModel} | ${isEn ? 'Paused' : 'Tam dung'}: ${d.paused ? colorLevel('WARN', 'YES') : colorLevel('SAFE', 'NO')}${busyText ? ` | ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    hRule(width, '-', '+'),
  ];

  const resolvedN = poly.resolvedN ?? 0;
  const diag = state.killAllActive
    ? colorLevel('CRITICAL', isEn ? '[!] MASTER KILL_ALL ACTIVE — PolyKit entries halted.' : '[!] CAU DAO TONG DANG CAT — PolyKit da dung vao lenh.')
    : poly.p0Count > 0
      ? colorLevel('WARN', isEn ? `[!] ${poly.p0Count} P0 bug(s) in PolyKit. Press [4] to inspect R&D Dossier.` : `[!] Co ${poly.p0Count} loi P0 o PolyKit (dang PAPER $0). Bam [4] xem bao cao R&D.`)
      : resolvedN >= 30
        ? `${C.green}${isEn ? `[OK] POLYKIT SAMPLE READY (${resolvedN}/30): Press [3] to run Live Gate check.` : `[OK] POLYKIT DA DU MAU (${resolvedN}/30): Bam [3] de kiem tra cong Live.`}${C.reset}`
        : `${C.green}${isEn ? `[OK] POLYKIT STABLE: Gathering Paper sample (${resolvedN}/30). Keep in Paper, no manual tuning.` : `[OK] POLYKIT ON DINH: Dang gom mau Paper (${resolvedN}/30). CHUA du 30 lenh — giu nguyen Paper.`}${C.reset}`;
  lines.push(boxRow(diag, width));
  lines.push(hRule(width, '-', '+'));

  const left = [
    isEn ? '1. DAEMON & DATA STREAM (LOCAL M1)' : '1. TRANG THAI DAEMON & LUONG GIA (M1 LOCAL)',
    `   ${isEn ? 'Mode      ' : 'Che do    '}: ${d.mode}${d.disableMtmStopLoss ? ' (no-MTM-SL)' : ''}`,
    `   ${isEn ? 'Markets   ' : 'Thi truong'}: ${d.trackedMarkets} ${isEn ? 'tracked' : 'keo theo doi'} | ${d.openTrades} ${isEn ? 'open' : 'lenh mo'}`,
    `   ${isEn ? 'Feed Ticks' : 'Luong gia '}: WS=${fmtCount(d.wsMessages)} | Binance=${fmtCount(d.binanceTicks)}`,
    `   ${isEn ? 'Qwen4 AI  ' : 'AI Qwen4  '}: ${d.qwenCalibrations} ${isEn ? 'calibrations' : 'lan hieu chuan'} | Sniper=${d.sniperEntries}`,
    `   ${isEn ? 'Heartbeat ' : 'Nhip tim  '}: ${colorLevel(d.heartbeatLevel, d.heartbeatAgeText)}`,
  ];
  const right = [
    isEn ? '2. PERFORMANCE & LIVE GATE (FLEET)' : '2. HIEU SUAT & CONG LEN TIEN THAT (FLEET)',
    `   ${isEn ? 'Paper PnL ' : 'Tien ao   '}: $${(poly.realizedPnlUsd ?? 0).toFixed(2)} (${poly.resolvedN ?? 0} ${isEn ? 'closed' : 'lenh chot'})`,
    `   ${isEn ? 'AI Acc    ' : 'Do chuanAI'}: ${formatBrierHuman(poly.brier, poly.resolvedN, lang)}`,
    `   ${isEn ? 'CLV Edge  ' : 'Loi theCLV'}: ${poly.avgClvBps !== null && poly.resolvedN >= 30 ? `${poly.avgClvBps} bps` : isEn ? 'Insufficient sample' : 'Chua du mau (muc tieu >+20 bps)'}`,
    `   ${isEn ? 'Live Gate ' : 'Tien do   '}: ${formatProgressBar(poly.resolvedN ?? 0, 30, 10)} ${poly.resolvedN ?? 0}/30 | P0=${poly.p0Count ?? 0}`,
    `   ${isEn ? 'Meaning   ' : 'Y nghia   '}: ${(poly.resolvedN ?? 0) < 30 ? (isEn ? 'Hold Paper until N>=30.' : 'Giu Paper cho den khi du >=30 lenh.') : (isEn ? 'Ready for SOP [3] Live Gate check.' : 'Da du mau — bam [3] kiem tra cong Live.')}`,
  ];

  if (useCompact) {
    left.forEach((l) => lines.push(boxRow(l, width)));
    lines.push(hRule(width, '-', '+'));
    right.forEach((r) => lines.push(boxRow(r, width)));
  } else {
    lines.push(...renderSideBySide(left, right, width));
  }
  lines.push(hRule(width, '-', '+'));

  lines.push(boxRow(`${C.bold}${isEn ? '3. LATEST SCANNER HANDOFF' : '3. PHIEN QUET GAN NHAT'} (seq #${d.sessionSeq ?? 'n/a'} | ${d.lastMode || 'idle'})${C.reset}`, width));
  lines.push(boxRow(`   ${isEn ? 'Summary' : 'Tom tat'}: ${d.lastSummary || (isEn ? 'No scanner handoff recorded yet.' : 'Chua co du lieu phien quet.')}`, width));
  lines.push(boxRow(`   ${isEn ? 'Zero-trade streak' : 'Chuoi 0 keo'}: ${d.consecutiveZeroTradeTurns} — ${isEn ? 'Bot enforces strict discipline; do not force entries.' : 'Bot dang giu ky luat, khong vao lenh bua khi thi truong xau.'}`, width));
  lines.push(hRule(width, '-', '+'));
  lines.push(boxRow(`${C.bold}${isEn ? 'POLY SOPs: [1] Poly Health  [2] Pause/Kill (2-step)  [3] Live Gate  [4] R&D Dossier  [5] Backup DB' : 'SOP POLY: [1] Kiem tra Poly  [2] Tam dung/Cat cau dao (2-buoc)  [3] Cong Live  [4] Bao cao R&D  [5] Sao luu'}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${isEn ? 'KEYS: [0] Admin  [p/h/c] Switch Kit  [s] Sync  [d] Doctor  [?] Glossary  [Space] Refresh  [q] Quit' : 'PHIM: [0] Admin  [p/h/c] Doi Kit  [s] Dong bo  [d] Bac si  [?] Tu dien  [Space] Lam moi  [q] Thoat'}${C.reset}`, width));
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}

export function renderHyperForestCanvas(state, detail, { cols = 120, compact = false, lang = 'vi', busyText = '' } = {}) {
  const width = clampCols(cols);
  const useCompact = compact || width < 100;
  const isEn = lang === 'en';
  const hf = state.hyperforest || {};
  const d = detail || {};
  const coins = Array.isArray(d.coins) ? d.coins : [];
  const allVenuesOk = coins.length > 0 && coins.every((c) => c.binance && c.bybit && c.hyperliquid);
  const level = state.killAllActive || d.killFlag || hf.p0Count > 0 ? 'CRITICAL' : !allVenuesOk && coins.length > 0 ? 'WARN' : 'SAFE';
  const badge = `${C.cyan}${C.bold}[SHADOW $0]${C.reset} ${colorLevel(level, `[${t(lang, level === 'CRITICAL' ? 'statusCritical' : level === 'WARN' ? 'statusWarn' : 'statusSafe')}]`)}`;
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    hRule(width, '=', '+'),
    renderTopTabBar('hyperforest', badge, width),
    boxRow(
      `${t(lang, 'updatedLabel')}: ${timeStr} | ${isEn ? 'Cycles' : 'Chu ky'}: ${d.cycles ?? 0} (seq #${d.seq ?? 0}) | Shadow Eq: $${(d.equityUsd ?? 0).toFixed(2)} | KillFlag: ${d.killFlag ? colorLevel('CRITICAL', 'ON') : colorLevel('SAFE', 'OFF')}${busyText ? ` | ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    hRule(width, '-', '+'),
  ];

  const diag = state.killAllActive || d.killFlag
    ? colorLevel('CRITICAL', isEn ? '[!] KILL SWITCH ACTIVE — HyperForestKit halted.' : '[!] CAU DAO HYPERFOREST DANG CAT — Da dung quet/vao lenh.')
    : hf.p0Count > 0
      ? colorLevel('CRITICAL', isEn ? `[!] ${hf.p0Count} P0 fault(s) in HyperForestKit. Press [4] to inspect R&D Dossier.` : `[!] Co ${hf.p0Count} loi P0 o HyperForestKit. Bam [4] xem bao cao R&D.`)
      : coins.length === 0
        ? colorLevel('WARN', isEn ? '[!] Waiting for shadow_state.json quote snapshot from 3 venues.' : '[!] Dang cho du lieu shadow_state.json tu 3 san.')
        : !allVenuesOk
          ? colorLevel('WARN', isEn ? '[!] One or more venue feeds are stale — press [1] to run 3-Venue Status.' : '[!] Co san bi cham gia — bam [1] de kiem tra trang thai 3 san.')
          : `${C.green}${isEn ? '[OK] SHADOW STABLE: 3 venues (Binance/Bybit/Hyperliquid) streaming fresh quotes; thin-book guard active.' : '[OK] SHADOW ON DINH: Ca 3 san (Binance/Bybit/Hyperliquid) deu tuoi gia; co che chong truot gia dang hoat dong.'}${C.reset}`;
  lines.push(boxRow(diag, width));
  lines.push(hRule(width, '-', '+'));

  const left = [
    isEn ? '1. 3-VENUE QUOTE FRESHNESS (BN / BY / HL)' : '1. KET NOI & DO TUOI GIA 3 SAN (BN / BY / HL)',
    ...(coins.length === 0
      ? [`   (${isEn ? 'No shadow_state.json found yet' : 'Chua co du lieu shadow_state.json'})`]
      : coins.slice(0, 6).map(
          (c) => `   ${c.symbol.padEnd(5)} : BN=${c.binance ? `${C.green}OK${C.reset}` : `${C.red}ERR${C.reset}`}  BY=${c.bybit ? `${C.green}OK${C.reset}` : `${C.red}ERR${C.reset}`}  HL=${c.hyperliquid ? `${C.green}OK${C.reset}` : `${C.red}ERR${C.reset}`}`,
        )),
    `   ${isEn ? 'Heartbeat' : 'Nhip tim '}: ${colorLevel(d.heartbeatLevel, d.heartbeatAgeText)}`,
  ];
  const right = [
    isEn ? '2. SHADOW -> LIVE PROMOTION GATE' : '2. TIEN DO CONG PROMOTE (SHADOW -> LIVE)',
    `   ${isEn ? 'Open Pairs' : 'Cap dang mo'}: ${d.openPairsCount ?? 0} | ${isEn ? 'Round Trips' : 'Vong chot'}: ${hf.roundTrips ?? 0}/50`,
    `   ${isEn ? 'Progress  ' : 'Tien do    '}: ${formatProgressBar(hf.roundTrips ?? 0, 50, 10)} ${hf.roundTrips ?? 0}/50 RT`,
    `   ${isEn ? 'Max Edge  ' : 'Co hoi max '}: +${(hf.maxNearMissEdgeBps ?? 0).toFixed(2)} bps (${isEn ? 'near-miss' : 'bo lo'}=${hf.nearMissCount ?? 0})`,
    `   ${isEn ? 'P0 Faults ' : 'Loi P0     '}: ${hf.p0Count ?? 0} (${hf.p0Count > 0 ? 'FIX NOW' : 'OK'})`,
    `   ${isEn ? 'Meaning   ' : 'Y nghia    '}: ${isEn ? 'Wait for 50 clean round-trips before Live.' : 'Cho du 50 vong RT sach truoc khi xet len Live.'}`,
  ];

  if (useCompact) {
    left.forEach((l) => lines.push(boxRow(l, width)));
    lines.push(hRule(width, '-', '+'));
    right.forEach((r) => lines.push(boxRow(r, width)));
  } else {
    lines.push(...renderSideBySide(left, right, width));
  }
  lines.push(hRule(width, '-', '+'));

  lines.push(boxRow(`${C.bold}${isEn ? '3. SPREAD OPPORTUNITIES & LATEST SAFETY VETO (NON-QUANT)' : '3. BANG SOI CHENH LECH & LY DO CHAN AN TOAN (NON-QUANT)'}${C.reset}`, width));
  if (coins.length === 0) {
    lines.push(boxRow(`   (${isEn ? 'Waiting for cross-venue quote snapshot' : 'Dang cho du lieu quet 3 san'})`, width));
  } else {
    for (const c of coins.slice(0, 6)) {
      const humanVeto = c.lastVeto.includes('thin_book')
        ? (isEn ? 'Thin orderbook -> waiting deeper liquidity' : 'So lenh mong -> cho thanh khoan day hon')
        : c.lastVeto;
      lines.push(boxRow(`   * ${c.symbol.padEnd(5)} | MaxEdge: +${c.maxEdgeBps.toFixed(2).padStart(5)} bps | ${humanVeto}`, width));
    }
  }
  lines.push(hRule(width, '-', '+'));
  lines.push(boxRow(`${C.bold}${isEn ? 'HF SOPs: [1] 3-Venue Status  [2] Kill HF (2-step)  [3] Promote Check  [4] Near-Miss R&D  [5] Backup WAL' : 'SOP HF: [1] Kiem tra 3 san  [2] Cat cau dao HF (2-buoc)  [3] Kiem tra Promote  [4] Near-Miss R&D  [5] Sao luu'}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${isEn ? 'KEYS: [0] Admin  [p/h/c] Switch Kit  [s] Sync  [d] Doctor  [?] Glossary  [Space] Refresh  [q] Quit' : 'PHIM: [0] Admin  [p/h/c] Doi Kit  [s] Dong bo  [d] Bac si  [?] Tu dien  [Space] Lam moi  [q] Thoat'}${C.reset}`, width));
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}
