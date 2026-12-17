/**
 * qk-tui-bento.mjs — Zero-Dep 2D Bento Grid Engine (btop/qterm Visual Grammar).
 *
 * Provides adaptive TrueColor 24-bit / 256-color / NO_COLOR palettes, rounded `╭─╮`
 * panels with embedded titles, NFC-safe horizontal composition, aligned columnar
 * tables, Unicode Braille sparklines (0x2800..0x28FF), and semantic gradient bars.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { C, displayWidth, fitLine, truncateAnsi } from './qk-tui-primitives.mjs';

const __bentoDir = path.dirname(fileURLToPath(import.meta.url));
let _runtimeBadgeCache = { key: '', atMs: 0, text: '' };

export function readRuntimeWatermark(env = process.env) {
  const home = env.HOME || os.homedir();
  const stateDir = env.QUANTKIT_STATE_DIR || path.join(home, '.local', 'share', 'quantkit');
  const cfgPath = env.QUANTKIT_FLEET_AGENT_CONFIG || path.join(stateDir, 'fleet-agent.json');
  const key = `${stateDir}|${cfgPath}`;
  const now = Date.now();
  if (_runtimeBadgeCache.key === key && _runtimeBadgeCache.atMs && now - _runtimeBadgeCache.atMs < 10_000) {
    return _runtimeBadgeCache.text;
  }
  let nodeId = '';
  let version = '';
  try {
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof cfg?.nodeId === 'string' && cfg.nodeId.trim()) nodeId = cfg.nodeId.trim();
    }
  } catch { /* ignore */ }
  for (const vf of [path.join(stateDir, 'current', 'VERSION'), path.resolve(__bentoDir, '..', '..', 'VERSION')]) {
    try {
      if (fs.existsSync(vf)) {
        const v = fs.readFileSync(vf, 'utf8').trim();
        if (v) { version = v; break; }
      }
    } catch { /* ignore */ }
  }
  const parts = [];
  if (nodeId) parts.push(nodeId);
  if (version) parts.push(`v${version}`);
  const text = parts.join(' · ');
  _runtimeBadgeCache = { key, atMs: now, text };
  return text;
}

export function getPalette(env = process.env) {
  if (env.NO_COLOR) {
    return { reset: '', bold: '', border: '', title: '', muted: '', text: '', green: '', red: '', amber: '', accent: '', hdrBg: '' };
  }
  const ct = String(env.COLORTERM || '').toLowerCase();
  const isTrueColor = ct.includes('truecolor') || ct.includes('24bit');
  if (isTrueColor) {
    return {
      reset: C.reset,
      bold: C.bold,
      border: '\x1b[38;2;59;66;82m',
      title: '\x1b[38;2;125;207;255m',
      muted: '\x1b[38;2;108;118;137m',
      text: '\x1b[38;2;229;233;240m',
      green: '\x1b[38;2;63;185;80m',
      red: '\x1b[38;2;248;81;73m',
      amber: '\x1b[38;2;210;153;34m',
      accent: '\x1b[38;2;88;166;255m',
      hdrBg: '\x1b[48;2;30;36;48m',
    };
  }
  // macOS Terminal.app 256-color fallback
  return {
    reset: C.reset,
    bold: C.bold,
    border: '\x1b[38;5;240m',
    title: '\x1b[38;5;117m',
    muted: '\x1b[38;5;245m',
    text: '\x1b[38;5;255m',
    green: '\x1b[38;5;77m',
    red: '\x1b[38;5;203m',
    amber: '\x1b[38;5;214m',
    accent: '\x1b[38;5;75m',
    hdrBg: '\x1b[48;5;236m',
  };
}

export function splitWidths(totalWidth, ratios, gap = 0) {
  const safeTotal = Math.max(8, Math.floor(Number(totalWidth) || 8));
  if (!Array.isArray(ratios) || ratios.length === 0) return [safeTotal];
  const n = ratios.length;
  const usable = Math.max(n * 8, safeTotal - gap * (n - 1));
  const sum = ratios.reduce((a, b) => a + (Number(b) || 0), 0) || 1;
  const out = ratios.map((r) => Math.max(8, Math.floor((usable * (Number(r) || 0)) / sum)));
  let diff = usable - out.reduce((a, b) => a + b, 0);
  let i = 0;
  while (diff !== 0 && i < 100) {
    const idx = i % n;
    if (diff > 0) { out[idx] += 1; diff -= 1; }
    else if (out[idx] > 8) { out[idx] -= 1; diff += 1; }
    i += 1;
  }
  return out;
}

export function renderBox(title, bodyLines, width, height, pal = getPalette(), { borderColor, titleColor } = {}) {
  const w = Math.max(8, Math.floor(width));
  const h = Math.max(3, Math.floor(height));
  const innerW = Math.max(1, w - 4);
  const b = borderColor || pal.border;
  const r = pal.reset;
  const tc = titleColor || pal.title;
  const cleanTitle = title ? truncateAnsi(title, Math.max(1, w - 6)) : '';
  const titleSeg = cleanTitle ? `─ ${tc}${pal.bold}${cleanTitle}${r}${b} ` : '';
  const titleUsed = cleanTitle ? displayWidth(cleanTitle) + 3 : 0;
  const topFill = '─'.repeat(Math.max(0, w - 2 - titleUsed));
  const top = `${b}╭${titleSeg}${topFill}╮${r}`;
  const bot = `${b}╰${'─'.repeat(Math.max(0, w - 2))}╯${r}`;

  const bodySlots = h - 2;
  const lines = [top];
  for (let i = 0; i < bodySlots; i++) {
    const content = bodyLines[i] !== undefined ? bodyLines[i] : '';
    lines.push(`${b}│${r} ${fitLine(content, innerW)} ${b}│${r}`);
  }
  lines.push(bot);
  return lines;
}

export function joinHorizontal(boxes, gap = 0) {
  if (!boxes || boxes.length === 0) return [];
  const maxH = boxes.reduce((m, box) => Math.max(m, box.length), 0);
  const widths = boxes.map((box) => (box[0] ? displayWidth(box[0]) : 0));
  const sep = gap > 0 ? ' '.repeat(gap) : '';
  const out = [];
  for (let r = 0; r < maxH; r++) {
    const row = boxes.map((box, idx) => (box[r] !== undefined ? box[r] : ' '.repeat(widths[idx]))).join(sep);
    out.push(row);
  }
  return out;
}

function padCell(text, colW, align = 'left') {
  const cut = truncateAnsi(String(text ?? ''), colW);
  const pad = Math.max(0, colW - displayWidth(cut));
  return align === 'right' ? `${' '.repeat(pad)}${cut}` : `${cut}${' '.repeat(pad)}`;
}

export function renderTable(columns, rows, innerWidth, maxRows, pal = getPalette()) {
  const safeCols = columns.filter((c) => c.width > 0);
  const gapW = Math.max(0, safeCols.length - 1);
  const totalReq = safeCols.reduce((s, c) => s + c.width, 0) + gapW;
  const scale = totalReq > innerWidth && totalReq > 0 ? innerWidth / totalReq : 1;
  const colWidths = safeCols.map((c) => Math.max(2, Math.floor(c.width * scale)));
  const used = colWidths.reduce((s, w) => s + w, 0) + gapW;
  if (used < innerWidth && colWidths.length > 0) colWidths[colWidths.length - 1] += innerWidth - used;

  const hdrText = safeCols.map((c, i) => padCell(c.label, colWidths[i], c.align)).join(' ');
  const out = [`${pal.hdrBg}${pal.muted}${pal.bold}${fitLine(hdrText, innerWidth)}${pal.reset}`];
  const limit = Math.max(0, maxRows - 1);
  for (const row of rows.slice(0, limit)) {
    const line = safeCols.map((c, i) => padCell(row[c.key] ?? '', colWidths[i], c.align)).join(' ');
    out.push(fitLine(line, innerWidth));
  }
  return out;
}

// Braille dot bit masks: left col (0x01,0x02,0x04,0x40), right col (0x08,0x10,0x20,0x80), top->bottom
const LEFT_BITS = [0x01, 0x02, 0x04, 0x40];
const RIGHT_BITS = [0x08, 0x10, 0x20, 0x80];

export function renderBrailleSparkline(values, width, pal = getPalette(), colorKey = 'accent') {
  const cells = Math.max(4, Math.floor(width));
  const series = Array.isArray(values) ? values.filter((v) => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v))).map(Number) : [];
  if (series.length === 0) return `${pal.muted}${'⠀'.repeat(cells)}${pal.reset}`;
  const maxPts = cells * 2;
  const slice = series.slice(-maxPts);
  const min = Math.min(...slice);
  const max = Math.max(...slice);
  const span = max - min || 1;
  const padPts = maxPts - slice.length;
  let out = '';
  for (let c = 0; c < cells; c++) {
    const i0 = c * 2 - padPts;
    const i1 = i0 + 1;
    let mask = 0;
    if (i0 >= 0 && i0 < slice.length) {
      const lv = Math.max(0, Math.min(3, Math.round(((slice[i0] - min) / span) * 3)));
      for (let k = 3 - lv; k <= 3; k++) mask |= LEFT_BITS[k];
    }
    if (i1 >= 0 && i1 < slice.length) {
      const lv = Math.max(0, Math.min(3, Math.round(((slice[i1] - min) / span) * 3)));
      for (let k = 3 - lv; k <= 3; k++) mask |= RIGHT_BITS[k];
    }
    out += String.fromCodePoint(0x2800 + mask);
  }
  const col = pal[colorKey] || pal.accent;
  return `${col}${out}${pal.reset}`;
}

export function renderBar(value, max, width, pal = getPalette(), { warnRatio = null, critRatio = null } = {}) {
  const w = Math.max(4, Math.floor(width));
  const ratio = Math.max(0, Math.min(1, (Number(value) || 0) / Math.max(1e-9, Number(max) || 1)));
  const filled = Math.round(ratio * w);
  let col = pal.accent;
  if (critRatio !== null && ratio >= critRatio) col = pal.red;
  else if (warnRatio !== null && ratio >= warnRatio) col = pal.amber;
  else if (critRatio !== null || warnRatio !== null) col = pal.green;
  return `${col}${'█'.repeat(filled)}${pal.muted}${'░'.repeat(w - filled)}${pal.reset}`;
}

export function fmtSignedUsd(n, digits = 2) {
  const v = Number(n) || 0;
  return `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(digits)}`;
}

export function buildBentoHeader(activeTab, tagText, timeStr, pulse, busyText, width, pal, norm, entitledKits, viewTag = '[v: HIGH-QUANT]') {
  const allowed = new Set(Array.isArray(entitledKits) && entitledKits.length > 0 ? entitledKits : ['poly', 'hyperforest', 'cashclaw']);
  const compactHdr = width <= 125;
  const allTabs = [
    ...(allowed.size > 1 || activeTab === 'admin' ? [['admin', compactHdr ? '[0] ADM' : '[0] ADMIN']] : []),
    ...(allowed.has('poly') ? [['poly', compactHdr ? '[p] POLY' : '[p] POLYKIT']] : []),
    ...(allowed.has('hyperforest') ? [['hyperforest', compactHdr ? '[h] HF' : '[h] HYPERFOREST']] : []),
    ...(allowed.has('cashclaw') ? [['cashclaw', compactHdr ? '[c] CC' : '[c] CASHCLAW']] : []),
  ];
  const tabs = allTabs.map(([id, lbl]) => (id === activeTab ? `${pal.accent}${pal.bold}* ${lbl} *${pal.reset}` : `${pal.muted}${lbl}${pal.reset}`)).join(` ${pal.border}│${pal.reset} `);
  const effViewTag = compactHdr && viewTag === '[v: HIGH-QUANT]' ? '[v:HQ]' : viewTag;
  const right = `${tagText}${effViewTag ? ` ${pal.amber}${pal.bold}${effViewTag}${pal.reset}` : ''} ${pulse} ${pal.muted}(${timeStr} · ${norm.toUpperCase()})${pal.reset}${busyText ? ` ${pal.amber}${busyText}${pal.reset}` : ''}`;
  const wm = readRuntimeWatermark(process.env);
  const title = wm ? `QUANTKIT SOLO TERMINAL · ${wm}` : 'QUANTKIT SOLO TERMINAL';
  return renderBox(title, [`${tabs}${compactHdr ? '  ' : '   '}${right}`], width, 3, pal);
}

export function finalizeBentoRows(lines, width, rows) {
  const target = Math.floor(Number(rows));
  if (!Number.isFinite(target) || target < 10 || lines.length === target) return lines.join('\n');
  if (lines.length > target) {
    return [...lines.slice(0, 3), ...lines.slice(3, Math.max(3, target - 2)), ...lines.slice(-2)].join('\n');
  }
  const pad = Array.from({ length: target - lines.length }, () => fitLine('', width));
  return [...lines.slice(0, -2), ...pad, ...lines.slice(-2)].join('\n');
}
