/**
 * qk-tui-render.mjs — Pure, Flicker-Free ANSI Frame Renderer for `qk canvas`.
 *
 * Supports Wide (>=100 cols, 2x2 Kit Cards) and Compact (<100 cols, 1-column stack),
 * Interactive SOP Drawer, Card Drill-Down, and Non-Quant Glossary Overlay in VI/EN.
 * Guarantees every output line fits strictly within `cols` after ANSI stripping.
 */

import {
  evaluateFleetStatus,
  formatBrierHuman,
  formatProgressBar,
  GLOSSARY_ENTRIES,
  t,
} from './qk-tui-glossary.mjs';
import { getSopPlaybooks } from './qk-tui-sops.mjs';

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  bgRed: '\x1b[41m',
};

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_RE, '');
}

function fitLine(text, width) {
  const singleLine = String(text || '').replace(/[\r\n\t]+/g, ' ');
  const plain = stripAnsi(singleLine);
  if (plain.length <= width) {
    return `${singleLine}${' '.repeat(width - plain.length)}`;
  }
  // Truncate plain safely to avoid cutting mid-ANSI sequence
  return width > 3 ? `${plain.slice(0, width - 3)}...` : plain.slice(0, Math.max(0, width));
}

function boxRow(content, width, border = '|') {
  const inner = Math.max(1, width - 4);
  return `${border} ${fitLine(content, inner)} ${border}`;
}

function hRule(width, ch = '-', edge = '+') {
  return `${edge}${ch.repeat(Math.max(0, width - 2))}${edge}`;
}

function colorLevel(level, text) {
  if (level === 'CRITICAL') return `${C.bold}${C.red}${text}${C.reset}`;
  if (level === 'WARN') return `${C.bold}${C.yellow}${text}${C.reset}`;
  return `${C.bold}${C.green}${text}${C.reset}`;
}

function buildFourCards(state, lang) {
  const isEn = lang === 'en';
  const poly = state.poly || {};
  const hf = state.hyperforest || {};
  const cc = state.cashclaw || {};
  const d = state.dossier || {};
  const p0Bugs = Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : [];
  const drift = Array.isArray(d.statDriftClusters) ? d.statDriftClusters : [];
  const nearMiss = Array.isArray(d.nearMissClusters) ? d.nearMissClusters : [];
  const supVar = d.suppressedCounts?.varianceInsufficientN ?? 0;

  const polyStatus = poly.p0Count > 0
    ? colorLevel('WARN', isEn ? `[WARN] ${poly.p0Count} P0 bug` : `[CHU Y] ${poly.p0Count} loi P0`)
    : colorLevel('SAFE', isEn ? '[SAFE] Collecting paper data' : '[AN TOAN] Dang gom du lieu');

  const card1 = [
    isEn ? '1. POLYKIT (Prediction Markets - Polymarket)' : '1. POLYKIT (Du doan thi truong - Polymarket)',
    `   ${isEn ? 'Status  ' : 'Trang thai'}: ${polyStatus}`,
    `   ${isEn ? 'PaperPnL' : 'Tien ao   '}: $${(poly.realizedPnlUsd ?? 0).toFixed(2)} (${poly.resolvedN ?? 0} ${isEn ? 'closed' : 'lenh chot'})`,
    `   ${isEn ? 'AI Acc  ' : 'Do chuanAI'}: ${formatBrierHuman(poly.brier, poly.resolvedN, lang)}`,
    `   ${isEn ? 'LiveGate' : 'Tien do   '}: ${formatProgressBar(poly.resolvedN ?? 0, 30, 10)} ${poly.resolvedN ?? 0}/30 ${isEn ? 'trades' : 'lenh'}`,
    `   ${isEn ? 'Meaning ' : 'Y nghia   '}: ${(poly.resolvedN ?? 0) < 30 ? (isEn ? 'Gathering sample; keep in Paper.' : 'Dang gom mau; giu nguyen Paper.') : (isEn ? 'Sample ready for SOP [3] check.' : 'Da du mau kiem tra o SOP [3].')}`,
  ];

  const hfStatus = hf.p0Count > 0
    ? colorLevel('CRITICAL', isEn ? `[CRITICAL] ${hf.p0Count} P0 fault` : `[KHAN CAP] ${hf.p0Count} loi P0`)
    : colorLevel('SAFE', isEn ? '[SAFE] Shadow monitoring' : '[AN TOAN] Dang chay gia lap (Shadow)');

  const card2 = [
    isEn ? '2. HYPERFORESTKIT (Cross-Venue HL/BN/BY)' : '2. HYPERFORESTKIT (Chenh lech gia HL/BN/BY)',
    `   ${isEn ? 'Status  ' : 'Trang thai'}: ${hfStatus}`,
    `   ${isEn ? 'Activity' : 'Hoat dong '}: ${isEn ? 'Open' : 'Mo'}=${hf.openPairs ?? 0} | RT=${hf.roundTrips ?? 0}/50 | ${isEn ? 'NearMiss' : 'Bo lo'}=${hf.nearMissCount ?? 0}`,
    `   ${isEn ? 'MaxEdge ' : 'Co hoi max'}: +${(hf.maxNearMissEdgeBps ?? 0).toFixed(1)} bps (${isEn ? 'thin book veto' : 'so lenh mong'})`,
    `   ${isEn ? 'LiveGate' : 'Tien do   '}: ${formatProgressBar(hf.roundTrips ?? 0, 50, 10)} ${hf.roundTrips ?? 0}/50 RT`,
    `   ${isEn ? 'Meaning ' : 'Y nghia   '}: ${hf.nearMissCount > 0 ? (isEn ? 'Spotted spread; waiting deeper book.' : 'Thay co hoi, cho thanh khoan day hon.') : (isEn ? 'Scanning 3 venues cleanly.' : 'Dang quet gia 3 san on dinh.')}`,
  ];

  const card3 = [
    isEn ? '3. CASHCLAWKIT (CEX Paper Lab - Frozen)' : '3. CASHCLAWKIT (Giao dich CEX - Paper Lab)',
    `   ${isEn ? 'Status  ' : 'Trang thai'}: ${C.cyan}${isEn ? '[FROZEN SAFE] 100% Paper ($0)' : '[DONG BANG AN TOAN] 100% Paper ($0)'}${C.reset}`,
    `   ${isEn ? 'Drawdown' : 'Sut giamDD'}: ${(cc.maxDdPct ?? 0).toFixed(2)}% (${isEn ? 'warn >=3.0%' : 'canh bao >=3.0%'})`,
    `   ${isEn ? 'Capital ' : 'Von that  '}: $0.00 (${isEn ? 'live orders hard-locked' : 'khoa cung lenh tien that'})`,
    `   ${isEn ? 'Backup  ' : 'Sao luu   '}: ${state.backup?.latestDir || (isEn ? 'none' : 'chua co')} (${state.backup?.count ?? 0} ${isEn ? 'snaps' : 'ban'})`,
    `   ${isEn ? 'Meaning ' : 'Y nghia   '}: ${isEn ? 'No action needed; focus on PolyKit.' : 'Khong can can thiep; tap trung PolyKit.'}`,
  ];

  const card4 = [
    isEn ? '4. R&D BRAIN (Kongming Anti-Overfit Engine)' : '4. R&D BRAIN (Bo nao cai tien Kongming)',
    `   ${isEn ? 'Guards  ' : 'Chong loi '}: ${C.green}${isEn ? 'ACTIVE (5 Anti-Overfit Gates)' : 'DANG BAT (5 cong chong overfit)'}${C.reset}`,
    `   - ${isEn ? 'P0 Bugs  ' : 'Loi P0    '}: ${p0Bugs.length} (${p0Bugs.length > 0 ? (isEn ? 'fix now' : 'can sua ngay') : 'OK'})`,
    `   - ${isEn ? 'Drift    ' : 'Lech CL   '}: ${drift.length} (${isEn ? 'suppressed noise' : 'nhieu bi chan'}=${supVar})`,
    `   - ${isEn ? 'NearMiss ' : 'Bo lo     '}: ${nearMiss.length} (max +${(hf.maxNearMissEdgeBps ?? 0).toFixed(1)} bps)`,
    `   ${isEn ? 'Meaning ' : 'Y nghia   '}: ${drift.length === 0 ? (isEn ? 'Do NOT tune params yet (noise only).' : 'CHUA nen sua tham so chien luoc.') : (isEn ? 'Press [4] to inspect verified drift.' : 'Bam [4] de xem chien luoc lech.')}`,
  ];

  return [card1, card2, card3, card4];
}

function renderSideBySide(leftLines, rightLines, width, selectedIdx, leftIdx, rightIdx) {
  const half = Math.floor((width - 3) / 2);
  const rightW = width - 3 - half;
  const rows = Math.max(leftLines.length, rightLines.length);
  const out = [];
  for (let i = 0; i < rows; i++) {
    let l = leftLines[i] || '';
    let r = rightLines[i] || '';
    if (i === 0 && selectedIdx === leftIdx) l = `${C.bold}${C.cyan}> ${l}${C.reset}`;
    if (i === 0 && selectedIdx === rightIdx) r = `${C.bold}${C.cyan}> ${r}${C.reset}`;
    out.push(`| ${fitLine(l, half - 2)} | ${fitLine(r, rightW - 2)} |`);
  }
  return out;
}

export function renderMainCanvas(state, { cols = 120, compact = false, lang = 'vi', selectedCard = -1, busyText = '' } = {}) {
  const width = Math.max(40, Math.min(160, Number(cols) || 120));
  const useCompact = compact || width < 100;
  const { overallLevel, exceptions } = evaluateFleetStatus(state, lang);
  const modeBadge = state.isLive
    ? `${C.bgRed}${C.bold}${C.white}[${t(lang, 'modeLive')}]${C.reset}`
    : `${C.cyan}${C.bold}[${t(lang, 'modePaper')}]${C.reset}`;
  const statusKey = overallLevel === 'CRITICAL' ? 'statusCritical' : overallLevel === 'WARN' ? 'statusWarn' : 'statusSafe';
  const statusBadge = colorLevel(overallLevel, `[${t(lang, statusKey)}]`);
  const onlineCount = (state.nodes || []).filter((n) => n.ageLevel !== 'CRITICAL').length;
  const totalCount = Math.max(1, (state.nodes || []).length);
  const timeStr = new Date(state.nowMs || Date.now()).toTimeString().slice(0, 8);

  const lines = [
    hRule(width, '=', '+'),
    boxRow(`${C.bold}${t(lang, 'title')}${C.reset} | ${modeBadge} | ${statusBadge} | ${t(lang, 'nodesLabel')}: ${onlineCount}/${totalCount} M1`, width),
    boxRow(
      `${t(lang, 'updatedLabel')}: ${timeStr} | ${lang === 'en' ? 'Breaker' : 'Cau dao'}: ${state.killAllActive ? colorLevel('CRITICAL', t(lang, 'breakerTripped')) : colorLevel('SAFE', t(lang, 'breakerOpen'))}${busyText ? ` | ${C.yellow}${busyText}${C.reset}` : ''}`,
      width,
    ),
    hRule(width, '-', '+'),
  ];

  // Exception-First Banner
  if (exceptions.length === 0) {
    lines.push(boxRow(`${C.green}${t(lang, 'bannerOk')}${C.reset}`, width));
  } else {
    lines.push(boxRow(colorLevel(overallLevel, t(lang, 'bannerActionHeader')), width));
    for (const ex of exceptions.slice(0, 2)) {
      lines.push(boxRow(`  * ${ex.text}`, width));
      lines.push(boxRow(`    --> ${C.cyan}${ex.action}${C.reset}`, width));
    }
  }
  lines.push(hRule(width, '-', '+'));

  // 4 Kit Cards (Wide 2x2 or Compact 1-col)
  const [c1, c2, c3, c4] = buildFourCards(state, lang);
  if (useCompact) {
    for (const [idx, card] of [c1, c2, c3, c4].entries()) {
      card.forEach((line, i) => {
        const prefix = i === 0 && selectedCard === idx ? `${C.bold}${C.cyan}> ` : '';
        lines.push(boxRow(`${prefix}${line}${prefix ? C.reset : ''}`, width));
      });
      lines.push(hRule(width, '-', '+'));
    }
  } else {
    lines.push(...renderSideBySide(c1, c2, width, selectedCard, 0, 1));
    lines.push(hRule(width, '-', '+'));
    lines.push(...renderSideBySide(c3, c4, width, selectedCard, 2, 3));
    lines.push(hRule(width, '-', '+'));
  }

  // Multi-M1 Fleet Strip
  lines.push(boxRow(`${C.bold}${lang === 'en' ? 'M1 MAX FLEET' : 'CUM MAY M1 MAX FLEET'}${C.reset}`, width));
  if (!state.nodes || state.nodes.length === 0) {
    lines.push(boxRow(`  (${lang === 'en' ? 'No synced nodes yet — press [s] to run qk fleet sync' : 'Chua co du lieu dong bo — bam [s] de chay qk fleet sync'})`, width));
  } else {
    for (const n of state.nodes) {
      const tag = colorLevel(n.ageLevel, n.ageLevel === 'CRITICAL' ? '[STALE]' : '[ONLINE]');
      lines.push(
        boxRow(
          `  * ${n.nodeId} (${n.role}): ${tag} ${n.ageText} | sha=${n.gitHeadSha} | Poly=${n.poly?.resolvedN ?? 0} | HF_cyc=${n.hfCycles} | P0=${n.p0Count}`,
          width,
        ),
      );
    }
  }

  lines.push(hRule(width, '-', '+'));
  lines.push(boxRow(`${C.bold}${t(lang, 'sopBar')}${C.reset}`, width));
  lines.push(boxRow(`${C.dim}${t(lang, 'ctrlBar')}${C.reset}`, width));
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}

export function renderSopDrawer(state, { sopId = 1, selectedStep = 0, stepResults = {}, confirmState = null, cols = 120, lang = 'vi', busyText = '' } = {}) {
  const width = Math.max(40, Math.min(160, Number(cols) || 120));
  const playbooks = getSopPlaybooks(state, lang);
  const sop = playbooks.find((p) => p.id === sopId) || playbooks[0];

  const lines = [
    hRule(width, '=', '+'),
    boxRow(`${C.bold}${C.cyan}${sop.title}${C.reset}`, width),
    boxRow(`${lang === 'en' ? 'Goal' : 'Muc tieu'}: ${sop.goal}${busyText ? ` | ${C.yellow}${busyText}${C.reset}` : ''}`, width),
    hRule(width, '-', '+'),
  ];

  sop.steps.forEach((step, idx) => {
    const res = stepResults[step.id];
    const mark = !res ? '[ ]' : res.ok ? `${C.green}[x]${C.reset}` : `${C.red}[!]${C.reset}`;
    const cursor = idx === selectedStep ? `${C.bold}${C.cyan}>${C.reset}` : ' ';
    const guard = step.confirmWord ? ` ${C.red}(${lang === 'en' ? `type ${step.confirmWord}` : `go ${step.confirmWord}`})${C.reset}` : '';
    lines.push(boxRow(`${cursor} ${mark} ${idx + 1}. ${step.label}${guard}`, width));
    if (res?.summary) {
      lines.push(boxRow(`       -> ${res.summary}`, width));
    }
  });

  if (confirmState) {
    lines.push(hRule(width, '-', '+'));
    lines.push(
      boxRow(
        `${C.bgRed}${C.bold}${C.white} ${lang === 'en' ? '2-STEP CONFIRM' : 'XAC NHAN 2 BUOC'} ${C.reset} ${lang === 'en' ? `Type exact word "${confirmState.expectedWord}" and press Enter (ESC cancels):` : `Go chinh xac "${confirmState.expectedWord}" roi bam Enter (ESC huy):`} ${C.bold}${confirmState.typed}_${C.reset}`,
        width,
      ),
    );
  }

  lines.push(hRule(width, '-', '+'));
  lines.push(boxRow(`${C.dim}Audit log (0600): ${state.sopAuditPath}${C.reset}`, width));
  lines.push(boxRow(`${C.bold}${t(lang, 'sopHint')}${C.reset}`, width));
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}

export function renderGlossaryOverlay({ cols = 120, lang = 'vi' } = {}) {
  const width = Math.max(40, Math.min(160, Number(cols) || 120));
  const lines = [
    hRule(width, '=', '+'),
    boxRow(`${C.bold}${C.cyan}${t(lang, 'helpTitle')}${C.reset}`, width),
    hRule(width, '-', '+'),
  ];
  for (const item of GLOSSARY_ENTRIES) {
    const loc = lang === 'en' ? item.en : item.vi;
    lines.push(boxRow(`* ${C.bold}${loc.label}${C.reset} (${item.rawKey}) [SOP ${item.sop}]`, width));
    lines.push(boxRow(`    ${loc.explain}`, width));
  }
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}

export function renderCardDetail(state, { cardIndex = 0, cols = 120, lang = 'vi' } = {}) {
  const width = Math.max(40, Math.min(160, Number(cols) || 120));
  const d = state.dossier || {};
  const titles = lang === 'en'
    ? ['1. POLYKIT DETAIL', '2. HYPERFORESTKIT DETAIL', '3. CASHCLAWKIT DETAIL', '4. R&D BRAIN & EXPERIMENTS']
    : ['1. CHI TIET POLYKIT', '2. CHI TIET HYPERFORESTKIT', '3. CHI TIET CASHCLAWKIT', '4. CHI TIET R&D & LICH SU THU NGHIEM'];
  const lines = [
    hRule(width, '=', '+'),
    boxRow(`${C.bold}${C.cyan}${titles[cardIndex] || titles[0]}${C.reset}   [ESC] ${lang === 'en' ? 'Back' : 'Quay lai'}`, width),
    hRule(width, '-', '+'),
  ];
  if (cardIndex === 3) {
    const bugs = Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0 : [];
    const exps = Array.isArray(d.recentExperiments) ? d.recentExperiments : [];
    lines.push(boxRow(`${C.bold}P0 Bugs (${bugs.length}):${C.reset}`, width));
    if (bugs.length === 0) lines.push(boxRow('  - None', width));
    for (const b of bugs.slice(0, 5)) {
      lines.push(boxRow(`  - [${b.kit}/${b.nodeId}] ${b.eventType} (${b.instrument}) -> ${b.rootCauseTag}`, width));
    }
    lines.push(boxRow(`${C.bold}${lang === 'en' ? 'Recent Experiments' : 'Thu nghiem gan day'} (${exps.length}):${C.reset}`, width));
    if (exps.length === 0) lines.push(boxRow('  - None', width));
    for (const e of exps.slice(-5)) {
      lines.push(boxRow(`  - ${e.experimentId} [${e.kit}/${e.strategyArm}] ${e.verdict}: ${e.hypothesis}`, width));
    }
  } else {
    const cards = buildFourCards(state, lang);
    for (const row of cards[cardIndex] || []) {
      lines.push(boxRow(row, width));
    }
    lines.push(hRule(width, '-', '+'));
    lines.push(boxRow(`${C.bold}${lang === 'en' ? 'Recent SOP Audits:' : 'Lich su SOP gan day:'}${C.reset}`, width));
    for (const a of (state.recentSopAudits || []).slice(-5)) {
      lines.push(boxRow(`  - ${a.ts} SOP[${a.sopId}] ${a.action} ok=${a.ok}: ${a.summary}`, width));
    }
  }
  lines.push(hRule(width, '=', '+'));
  return lines.join('\n');
}
