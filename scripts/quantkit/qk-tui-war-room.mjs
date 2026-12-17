/**
 * qk-tui-war-room.mjs — Binh Phap Ton Tu Realtime War Room TUI Renderer (<= 200 LOC).
 *
 * Parallel 3rd view mode (`[v]` cycle: SUMMARY -> TACTICAL -> WAR-ROOM) rendering
 * Scouts (Dung Gian), N-Kit Active Armies (Chinh-Ky), Law & Logistics (Quan Phap),
 * and Live 3-Clause Causality Learning / [i] Study Card on 100% real telemetry.
 */

import { normalizeLang, t } from './qk-tui-glossary.mjs';
import { clampCols, fitLine } from './qk-tui-primitives.mjs';
import {
  buildBentoHeader,
  finalizeBentoRows,
  getPalette,
  joinHorizontal,
  renderBox,
  renderBrailleSparkline,
  renderTable,
  splitWidths,
} from './qk-tui-bento.mjs';
import { formatCompactAge } from './qk-tui-command.mjs';
import { buildWarRoomModel } from './qk-tui-doctrine.mjs';
import { renderOpenDot } from './qk-tui-blotter.mjs';
import { formatRateBadge } from './qk-tui-live.mjs';

const fmtK = (n) => {
  const v = Number(n) || 0;
  return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(v);
};

export function renderWarRoomCanvas(
  state,
  { cols = 120, rows, compact = false, lang = 'bi', busyText = '', liveCtx = {}, env = process.env, selectedUnitIdx = 0, studyOpen = false } = {},
) {
  const norm = normalizeLang(lang);
  const isEn = norm === 'en';
  const width = clampCols(cols);
  const pal = getPalette(env);
  const targetRows = Number.isFinite(Number(rows)) && Number(rows) >= 14 ? Math.floor(Number(rows)) : 36;
  const nowMs = state?.nowMs || Date.now();
  const live = liveCtx.live || {};
  const polyD = liveCtx.polyDetail || {};
  const hfD = liveCtx.hfDetail || {};
  const ccD = liveCtx.ccDetail || {};
  const d = state?.dossier || {};
  const timeStr = new Date(nowMs).toTimeString().slice(0, 8);
  const pulse = live.pulse || `${pal.green}● LIVE 1s${pal.reset}`;
  const isWide = !compact && width >= 110;

  const model = buildWarRoomModel(state, liveCtx, state?.kitManifests, norm);
  const { verdict, gates, trust, armyUnits, lessons, agents } = model;
  const selIdx = armyUnits.length > 0 ? ((Number(selectedUnitIdx) || 0) % armyUnits.length + armyUnits.length) % armyUnits.length : 0;
  const selUnit = armyUnits[selIdx] || null;

  const modeTag = `${state?.isLive ? `${pal.red}${pal.bold}[LIVE]` : `${pal.accent}${pal.bold}[PAPER $0]`}${pal.reset} ${pal.muted}[Tab]${studyOpen ? ` ${pal.green}[i:STUDY]` : ' [i:Study]'}${pal.reset}`;
  const lines = [...buildBentoHeader('admin', modeTag, timeStr, pulse, busyText, width, pal, norm, state?.entitledKits, '[v: WAR-ROOM]')];

  // Top Banner: MIEU TOAN (Grand Strategy Verdict)
  const vCol = pal[verdict.borderKey] || pal.border;
  const trustHdr = `TRUST: POLY:${trust.poly.label}(${trust.poly.age}) HF:${trust.hf.label}(${trust.hf.age}) DOSSIER:${trust.dossier.label}(${trust.dossier.age})`;
  const postureBrief = armyUnits.slice(0, 3).map((u) => `${u.roleLabel}:${u.posture.label}`).join(' · ');
  const mieuTitle = isEn ? `! GRAND STRATEGY (MIẾU TOÁN)  ·  ${trustHdr}` : `! MIẾU TOÁN (TỔNG QUAN CHIẾN CỤC)  ·  ${trustHdr}`;
  lines.push(...renderBox(mieuTitle, [
    `${vCol}${pal.bold}[${verdict.code}]${pal.reset}  ${pal.text}${verdict.headline}${pal.reset}`,
    `${pal.accent}${pal.bold}${isEn ? 'FORMATION ▸' : 'THẾ TRẬN ▸'}${pal.reset} ${pal.text}${postureBrief}${pal.reset}  ${pal.muted}│  ${verdict.nextAction}${pal.reset}`,
  ], width, 4, pal, { borderColor: vCol, titleColor: vCol }));

  const remH = Math.max(8, targetRows - lines.length - 2);
  const dot = (ok) => (ok ? `${pal.green}●${pal.reset}` : `${pal.red}○${pal.reset}`);
  const chk = (ok) => (ok ? `${pal.green}[✓]${pal.reset}` : `${pal.red}[✗]${pal.reset}`);

  // Box 1: DUNG GIAN (Scouts & Intel)
  const buildScoutsBox = (boxW, boxH) => {
    const coins = (Array.isArray(hfD.coins) ? hfD.coins : []).filter((c) => c && typeof c === 'object');
    const bnOk = coins.some((c) => c.binance);
    const byOk = coins.some((c) => c.bybit);
    const hlOk = coins.some((c) => c.hyperliquid);
    const lintArr = Array.isArray(polyD.linterTail) ? polyD.linterTail : [];
    const lintErr = lintArr.filter((x) => x?.severity === 'ERROR' || x?.severity === 'CRITICAL').length;
    const nodeSync = (state?.nodes || []).map((n) => `${n.ageLevel === 'SAFE' ? pal.green : n.ageLevel === 'WARN' ? pal.amber : pal.red}●${pal.reset}${String(n.nodeId || '').slice(0, 7)} ${formatCompactAge(n.exportedAtMs, nowMs)}`).join(' · ') || 'none';
    const topVeto = coins.find((c) => c.vetoShort && !['PASS', 'IN_POS', 'CARRY_OK'].includes(c.vetoShort));
    const vetoLine = topVeto
      ? `${pal.amber}${topVeto.symbol} ${topVeto.netEdgeBps !== null && topVeto.netEdgeBps !== undefined ? `${Number(topVeto.netEdgeBps).toFixed(1)}bp` : ''} [${topVeto.vetoShort}]${pal.reset}`
      : `${pal.green}0 active vetoes${pal.reset}`;
    const regime = ccD.regimeAdvisor?.regime || ccD.regimeAdvisor?.terrain || 'n/a';
    const body = [
      `${pal.muted}[FEED]${pal.reset} Poly WS ${pal.text}${fmtK(polyD.wsMessages)}${pal.reset} ${formatRateBadge(live.ws)} ${renderBrailleSparkline(live.series?.wsRate || [], 8, pal, 'accent')}`,
      `${pal.muted}[FEED]${pal.reset} BN Tick ${pal.text}${fmtK(polyD.binanceTicks)}${pal.reset} ${formatRateBadge(live.bn)}`,
      `${pal.muted}[FEED]${pal.reset} HF 3-San BN${dot(bnOk)} BY${dot(byOk)} HL${dot(hlOk)} (${coins.length} pairs)`,
      `${pal.muted}[LINT]${pal.reset} quant-linter: ${lintErr > 0 ? pal.red : pal.green}${lintErr} ERR${pal.reset} · ${lintArr.length - lintErr} ADV`,
      `${pal.muted}[SYNC]${pal.reset} ${nodeSync}`,
      `${pal.muted}[REGM]${pal.reset} Advisor: ${pal.text}${regime}${pal.reset}`,
      `${pal.muted}[VETO]${pal.reset} ${vetoLine}`,
    ];
    return renderBox(isEn ? '1. SCOUTS & INTEL (DỤNG GIÁN)' : '1. DỤNG GIÁN (SCOUTS & INTEL)', body, boxW, boxH, pal);
  };

  // Box 2: CHINH BINH & KY BINH (N-Kit Active Armies)
  const pulseOn = live.pulseOn ?? (Math.floor(nowMs / 1000) % 2 === 0);
  const buildArmiesBox = (boxW, boxH) => {
    const rowsData = armyUnits.map((u, idx) => ({
      unit: `${idx === selIdx ? `${pal.accent}▸` : ' '}${pal.text}${u.unitLabel}${pal.reset}`,
      role: `${u.roleCode === 'CHINH' ? pal.accent : u.roleCode === 'KY' ? pal.green : pal.muted}${u.roleLabel}${pal.reset}`,
      post: `${u.posture.code === 'ACTIVE' ? `${renderOpenDot(pulseOn, pal)} ` : ''}${pal[u.posture.colorKey] || pal.text}${u.posture.label}${pal.reset}`,
      gate: `${pal.text}${u.gateSummary}${pal.reset}`,
      tr: `${pal[u.trust.colorKey] || pal.muted}${u.trust.label} ${u.trust.age}${pal.reset}`,
    }));
    const colsDef = [
      { key: 'unit', label: 'UNIT', width: 15 },
      { key: 'role', label: 'ROLE', width: 7 },
      { key: 'post', label: 'POSTURE', width: 16 },
      { key: 'gate', label: 'GATE / EV', width: 16 },
      { key: 'tr', label: 'TRUST', width: 10 },
    ];
    const tableLines = renderTable(colsDef, rowsData, boxW - 4, Math.max(2, boxH - 4), pal);
    const detail = selUnit ? `${pal.accent}${pal.bold}▸ ${selUnit.unitLabel}:${pal.reset} ${pal.muted}${selUnit.detailLine}${pal.reset}` : '';
    return renderBox(
      isEn ? `2. MAIN & FLANK ARMIES (N-KIT: ${armyUnits.length})` : `2. CHÍNH BINH & KỲ BINH (N-KIT: ${armyUnits.length})`,
      [...tableLines, detail].filter(Boolean),
      boxW,
      boxH,
      pal,
    );
  };

  // Box 3: QUAN PHAP & HAU CAN (Risk, Breaker, Triage Agents)
  const buildLawBox = (boxW, boxH) => {
    const p0Count = Array.isArray(d.fastTrackBugsP0) ? d.fastTrackBugsP0.length : 0;
    const supNoise = Number(d.suppressedCounts?.varianceInsufficientN ?? 0);
    const lastAudit = (state?.recentSopAudits || []).slice(-1)[0];
    const auditTxt = lastAudit ? `${String(lastAudit.ts || '').slice(11, 16)} ${lastAudit.ok ? '[OK]' : '[ERR]'} ${lastAudit.action}` : 'none';
    const bkp = state?.backup?.latestDir ? `${state.backup.latestDir} (${state.backup.count})` : 'none';
    const body = [
      `${pal.muted}BREAKER${pal.reset}  ${state?.killAllActive ? `${pal.red}${pal.bold}TRIPPED (${state.killReason || 'KILL'})` : `${pal.green}OPEN (An toàn)`}${pal.reset}`,
      `${pal.muted}P0 BUGS${pal.reset}  ${p0Count > 0 ? `${pal.red}${pal.bold}${p0Count} ACTIVE` : `${pal.green}0 ACTIVE`}${pal.reset}  ${pal.muted}│ NOISE SUP:${pal.reset} ${supNoise}`,
      `${pal.muted}HF RISK${pal.reset}  UW ${gates.hf.unwindPct}%/2%${chk(gates.hf.unwindPct <= 2)} · Resid ${gates.hf.maxResidual.toFixed(4)}${chk(gates.hf.maxResidual <= 1e-6)}`,
      `${pal.muted}TRIAGE${pal.reset}   debugger: ${p0Count > 0 ? pal.red : pal.green}${agents.debugger}${pal.reset}`,
      `         trading-sre: ${agents.sre.startsWith('ALERT') ? pal.amber : pal.muted}${agents.sre}${pal.reset}`,
      `         quant-eng: ${agents.quantEng.startsWith('NEED_REVIEW') ? pal.amber : pal.accent}${agents.quantEng}${pal.reset}`,
      `${pal.muted}AUDIT${pal.reset}    ${auditTxt}  ${pal.muted}│ BKP:${pal.reset} ${bkp}`,
    ];
    return renderBox(isEn ? '3. LAW & LOGISTICS (QUÂN PHÁP & TRIAGE)' : '3. QUÂN PHÁP & HẬU CẦN (RISK · TRIAGE)', body, boxW, boxH, pal);
  };

  // Box 4: LIVE CAUSALITY LEARNING or [i] STUDY CARD
  const buildLearningBox = (boxW, boxH) => {
    if (studyOpen && selUnit) {
      const body = [
        `${pal.accent}${pal.bold}STUDY UNIT: ${selUnit.unitLabel} (${selUnit.roleLabel} · ${selUnit.theater})${pal.reset}`,
        `${pal.muted}POSTURE ▸${pal.reset} ${pal[selUnit.posture.colorKey] || pal.text}${selUnit.posture.label}${pal.reset}  ${pal.muted}│  TRUST: ${selUnit.trust.label} (${selUnit.trust.age})${pal.reset}`,
        `${pal.muted}MATH    ▸${pal.reset} ${pal.text}${selUnit.studyMath}${pal.reset}`,
        `${pal.amber}BINH PHÁP ▸${pal.reset} ${pal.text}${selUnit.studyDoctrine}${pal.reset}`,
        `${pal.green}SOP     ▸${pal.reset} ${pal.text}${selUnit.studySop}${pal.reset}`,
        `${pal.muted}${isEn ? 'Press [Tab] next unit · [i] return to Live Causality.' : 'Bấm [Tab] đổi binh chủng · [i] quay lại Ánh Xạ Nhân Quả.'}${pal.reset}`,
      ];
      return renderBox(isEn ? '4. UNIT STUDY CARD ([i] ACTIVE)' : '4. PHÂN TÍCH BINH CHỦNG ([i] ĐANG MỞ)', body, boxW, boxH, pal, { borderColor: pal.accent, titleColor: pal.accent });
    }
    const body = [];
    for (const l of lessons) {
      const c = pal[l.sev] || pal.accent;
      body.push(`${c}${pal.bold}[${l.event}]${pal.reset} ⇄ ${pal.amber}${l.principle}${pal.reset}`);
      body.push(`  ${pal.text}▸ ${l.learn}${pal.reset} ${pal.green}(${l.sop})${pal.reset}`);
    }
    if (body.length === 0) body.push(`${pal.muted}No telemetry events loaded.${pal.reset}`);
    return renderBox(isEn ? '4. BINH PHÁP ⇄ QUANT CAUSALITY (LIVE LEARNING)' : '4. ÁNH XẠ NHÂN QUẢ BINH PHÁP ⇄ QUANT (HỌC LIVE)', body, boxW, boxH, pal);
  };

  if (isWide) {
    const topH = Math.max(7, Math.floor(remH * 0.52));
    const botH = Math.max(7, remH - topH);
    const [w1, w2] = splitWidths(width, [0.38, 0.62]);
    const [w3, w4] = splitWidths(width, [0.42, 0.58]);
    lines.push(...joinHorizontal([buildScoutsBox(w1, topH), buildArmiesBox(w2, topH)]));
    lines.push(...joinHorizontal([buildLawBox(w3, botH), buildLearningBox(w4, botH)]));
  } else {
    const hArmy = Math.max(6, Math.floor(remH * 0.36));
    const hLearn = Math.max(6, Math.floor(remH * 0.36));
    const hLaw = Math.max(5, remH - hArmy - hLearn);
    lines.push(...buildArmiesBox(width, hArmy));
    lines.push(...buildLearningBox(width, hLearn));
    lines.push(...buildLawBox(width, hLaw));
  }

  lines.push(
    `${pal.accent}${fitLine(t(norm, 'sopBar'), width)}${pal.reset}`,
    `${pal.muted}${fitLine(t(norm, 'ctrlBar'), width)}${pal.reset}`,
  );
  return finalizeBentoRows(lines, width, targetRows);
}
