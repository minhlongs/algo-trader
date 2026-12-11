/**
 * poly-quant-mentor-tui.ts — Bloomberg-Style Realtime Terminal UI Renderer (< 198 LOC).
 *
 * Pure ANSI-256 + Unicode box-drawing renderer with responsive word-wrapping, CLV heatmap bars,
 * OOS progress gauge, and flicker-free live pulse. Zero external dependencies, zero `: any`.
 */

import { computeWarPosture } from './poly-binh-phap-engine';
import { evaluateHarvestCandidates } from './poly-harvest-and-shadow-weapons';
import {
  decodeSignalGlossaries,
  formatCompactQuantMentorLines,
  type QuantMentorInput,
} from './poly-quant-mentor-explainer';

export interface BloombergTuiOpts {
  columns?: number;
  color?: boolean;
  tickIndex?: number;
  now?: Date;
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const visLen = (s: string): number => s.replace(ANSI_RE, '').length;
const finiteOr = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fb);

function palette(enabled: boolean) {
  if (!enabled) {
    const id = (s: string) => s;
    return { amber: id, hdr: id, green: id, red: id, cyan: id, dim: id, bold: id };
  }
  const e = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
  return {
    amber: e('38;5;214'),
    hdr: e('48;5;214;38;5;16;1'),
    green: e('38;5;82'),
    red: e('38;5;196'),
    cyan: e('38;5;51'),
    dim: e('38;5;242'),
    bold: e('1'),
  };
}

function padR(s: string, width: number): string {
  const diff = width - visLen(s);
  return diff > 0 ? s + ' '.repeat(diff) : s;
}

function truncVis(s: string, maxW: number): string {
  if (visLen(s) <= maxW) return s;
  const plain = s.replace(ANSI_RE, '');
  return maxW > 1 ? plain.slice(0, maxW - 1) + '…' : plain.slice(0, maxW);
}

function wrapWords(text: string, maxW: number): string[] {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w.length > maxW ? w.slice(0, maxW) : w;
    } else if (cur.length + 1 + w.length <= maxW) {
      cur += ` ${w}`;
    } else {
      lines.push(cur);
      cur = w.length > maxW ? w.slice(0, maxW) : w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function barGauge(ratio: number, width: number, fillFn: (s: string) => string, dimFn: (s: string) => string): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * width);
  return fillFn('█'.repeat(filled)) + dimFn('░'.repeat(Math.max(0, width - filled)));
}

function shortTradeId(id: string): string {
  const parts = String(id || '').split('-');
  return (parts[parts.length - 1] || id).slice(0, 7);
}

/**
 * Render full Bloomberg-style Quant Mentor Terminal screen adapted to terminal width.
 */
export function renderBloombergQuantTerminal(
  input: QuantMentorInput,
  opts: BloombergTuiOpts = {},
): string {
  const cols = Math.max(66, Math.min(116, Math.floor(finiteOr(opts.columns, 84))));
  const inner = cols - 2;
  const c = palette(opts.color ?? true);
  const sc = input.scorecard;
  const ho = input.handoff ?? {};
  const dailyPnl = finiteOr(sc.dailyRealizedPnl, -50);
  const closed = Math.max(0, Math.round(finiteOr(sc.closed, 0)));
  const openCount = Math.max(0, Math.round(finiteOr(sc.open, 0)));
  const brier = sc.brierScore !== null && Number.isFinite(sc.brierScore) ? sc.brierScore : null;
  const openMtm = input.openTrades.reduce((a, t) => a + finiteOr(t.mtm_pnl, 0), 0);
  const posture = computeWarPosture({ dailyRealizedPnl: dailyPnl, openMtmPnl: openMtm, brierScore: brier });
  const harvests = evaluateHarvestCandidates(input.openTrades);
  const harvestMap = new Map(harvests.map((h) => [h.tradeId, h]));
  const streak = Math.max(0, Math.round(finiteOr(ho.consecutiveZeroTradeTurns, 0)));
  const pulse = (opts.tickIndex ?? 0) % 2 === 0 ? c.cyan('● LIVE') : c.dim('○ LIVE');
  const hhmmss = (opts.now ?? new Date()).toTimeString().slice(0, 8);

  const hRule = (l: string, r: string) => c.dim(`${l}${'─'.repeat(inner)}${r}`);
  const boxRow = (content: string) => `${c.dim('│')} ${padR(truncVis(content, inner - 2), inner - 2)} ${c.dim('│')}`;

  const postureBadge =
    posture.mode === 'AN_BINH'
      ? c.red(`[${posture.mode}]`)
      : posture.mode === 'PHONG_NGU'
        ? c.amber(`[${posture.mode}]`)
        : c.green(`[${posture.mode}]`);

  const titleLeft = `${c.hdr(' POLYKIT <GO> ')} ${c.amber('QUANT MENTOR TERMINAL')} ${postureBadge}`;
  const titleRight = `${c.dim(`SEQ #${ho.sessionSeq ?? '?'}`)} ${pulse} ${c.dim(hhmmss)}`;
  const headerGap = Math.max(1, inner - 2 - visLen(titleLeft) - visLen(titleRight));

  const pnlStr = dailyPnl >= 0 ? c.green(`+$${dailyPnl.toFixed(2)}`) : c.red(`-$${Math.abs(dailyPnl).toFixed(2)}`);
  const mtmStr = openMtm >= 0 ? c.green(`+$${openMtm.toFixed(2)}`) : c.red(`-$${Math.abs(openMtm).toFixed(2)}`);
  const oosBar = barGauge(closed / 30, 10, c.cyan, c.dim);
  const streakStr = streak >= 5 ? c.amber(`${streak} [SHADOW]`) : c.green(`${streak} [OK]`);
  const brierStr = brier !== null ? c.cyan(brier.toFixed(3)) : c.dim('n/a');

  const kpiLine1 = `${c.dim('DAILY PNL:')} ${padR(pnlStr, 10)} ${c.dim('OPEN MTM:')} ${padR(mtmStr, 9)} ${c.dim('OPEN:')} ${openCount}/20`;
  const kpiLine2 = `${c.dim('OOS SAMPLE:')} ${closed}/30 [${oosBar}]   ${c.dim('STREAK:')} ${padR(streakStr, 13)} ${c.dim('BRIER:')} ${brierStr}`;

  const out: string[] = [
    hRule('┌', '┐'),
    boxRow(`${titleLeft}${' '.repeat(headerGap)}${titleRight}`),
    hRule('├', '┤'),
    boxRow(kpiLine1),
    boxRow(kpiLine2),
    hRule('├', '┤'),
    boxRow(c.amber(`OPEN POSITIONS & CLV HEATMAP (${input.openTrades.length})  —  CLV > 0: Vao re hon thi truong`)),
  ];

  if (input.openTrades.length === 0) {
    out.push(boxRow(c.dim('  (Chua co vi the mo nao trong so paper-trades.db)')));
  } else {
    out.push(boxRow(c.dim('ID      SIDE  ENTRY    MTM($)     CLV(bps)   HEATMAP      STATUS')));
    const sorted = [...input.openTrades].sort((a, b) => finiteOr(b.clv_bps, -9999) - finiteOr(a.clv_bps, -9999));
    for (const t of sorted.slice(0, 8)) {
      const id = padR(shortTradeId(t.id), 7);
      const side = padR(String(t.side || '?').toUpperCase(), 4);
      const entry = padR(Number.isFinite(t.entry_price) ? t.entry_price.toFixed(3) : 'n/a', 7);
      const mtm = finiteOr(t.mtm_pnl, 0);
      const mtmCol = padR(mtm >= 0 ? c.green(`+$${mtm.toFixed(2)}`) : c.red(`-$${Math.abs(mtm).toFixed(2)}`), 10);
      const clv = t.clv_bps != null && Number.isFinite(t.clv_bps) ? t.clv_bps : null;
      const clvCol = padR(
        clv === null ? c.dim('n/a') : clv >= 0 ? c.green(`+${clv}bps`) : c.red(`${clv}bps`),
        10,
      );
      const heat =
        clv === null
          ? c.dim('░░░░░░░░░░')
          : barGauge(Math.abs(clv) / 600, 10, clv >= 0 ? c.green : c.red, c.dim);
      const h = harvestMap.get(t.id);
      const status = h
        ? c.hdr(' HARVEST ')
        : clv !== null && clv >= 50
          ? c.green('HOLD (+CLV)')
          : clv !== null && clv <= -50
            ? c.red('WATCH (-CLV)')
            : c.dim('NEUTRAL');
      out.push(boxRow(`${c.bold(id)} ${side}  ${entry}  ${mtmCol} ${clvCol} ${heat}   ${status}`));
    }
  }

  out.push(hRule('├', '┤'), boxRow(c.amber('5 QUANT PILLARS (HOC TRUC TIEP TU PHIEN LIVE)')));
  for (const pillar of formatCompactQuantMentorLines(input).slice(1)) {
    const wrapped = wrapWords(pillar, inner - 5);
    wrapped.forEach((line, idx) => out.push(boxRow(idx === 0 ? line : `   ${c.dim(line)}`)));
  }

  if (ho.lastSummary) {
    out.push(hRule('├', '┤'), boxRow(c.amber(`LIVE QWEN-POLY FEED (${ho.lastMode ?? 'watch'})`)));
    for (const line of wrapWords(ho.lastSummary, inner - 4)) out.push(boxRow(`▸ ${line}`));
    if (ho.firstSafeStep) {
      for (const line of wrapWords(`Next: ${ho.firstSafeStep}`, inner - 4)) out.push(boxRow(c.cyan(`  ${line}`)));
    }
  }

  const gloss = decodeSignalGlossaries(`${posture.mode} ${ho.lastSummary || ''}`);
  if (gloss.length > 0) {
    out.push(hRule('├', '┤'), boxRow(c.amber('GLOSSARY (GIAI MA MA CANH BAO DANG BAT)')));
    for (const g of gloss.slice(0, 3)) {
      const wrapped = wrapWords(`${g.code}: ${g.meaning}`, inner - 4);
      wrapped.forEach((line, idx) => out.push(boxRow(idx === 0 ? `${c.red('•')} ${line}` : `  ${c.dim(line)}`)));
    }
  }

  out.push(hRule('└', '┘'), c.dim('  Ctrl+C de thoat  |  paper-ledger mentor --watch --interval 3  |  100% Read-Only Paper Mode'));
  return out.join('\n') + '\n';
}
