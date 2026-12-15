/**
 * qk-tui-primitives.mjs — Shared ANSI styling, width-clamping, box drawing,
 * and Top Tab Bar primitives for Admin Canvas & 3 Dedicated Sub-Kit Canvases.
 */

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

export const C = {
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

export function clampCols(cols) {
  return Math.max(40, Math.min(160, Number(cols) || 120));
}

export function fitLine(text, width) {
  const singleLine = String(text || '').replace(/[\r\n\t]+/g, ' ');
  const plain = stripAnsi(singleLine);
  if (plain.length <= width) {
    return `${singleLine}${' '.repeat(width - plain.length)}`;
  }
  return width > 3 ? `${plain.slice(0, width - 3)}...` : plain.slice(0, Math.max(0, width));
}

export function boxRow(content, width, border = '|') {
  const inner = Math.max(1, width - 4);
  return `${border} ${fitLine(content, inner)} ${border}`;
}

export function hRule(width, ch = '-', edge = '+') {
  return `${edge}${ch.repeat(Math.max(0, width - 2))}${edge}`;
}

export function colorLevel(level, text) {
  if (level === 'CRITICAL') return `${C.bold}${C.red}${text}${C.reset}`;
  if (level === 'WARN') return `${C.bold}${C.yellow}${text}${C.reset}`;
  return `${C.bold}${C.green}${text}${C.reset}`;
}

export function renderSideBySide(leftLines, rightLines, width, selectedIdx = -1, leftIdx = -1, rightIdx = -1) {
  const half = Math.floor((width - 3) / 2);
  const rightW = width - 3 - half;
  const rows = Math.max(leftLines.length, rightLines.length);
  const out = [];
  for (let i = 0; i < rows; i++) {
    let l = leftLines[i] || '';
    let r = rightLines[i] || '';
    if (i === 0 && selectedIdx >= 0 && selectedIdx === leftIdx) l = `${C.bold}${C.cyan}> ${l}${C.reset}`;
    if (i === 0 && selectedIdx >= 0 && selectedIdx === rightIdx) r = `${C.bold}${C.cyan}> ${r}${C.reset}`;
    out.push(`| ${fitLine(l, half - 2)} | ${fitLine(r, rightW - 2)} |`);
  }
  return out;
}

export function renderTopTabBar(activeKit, badgeText, width) {
  const tabs = [
    { id: 'admin', label: '[0] ADMIN SUM' },
    { id: 'poly', label: '[p] POLYKIT' },
    { id: 'hyperforest', label: '[h] HYPERFOREST' },
    { id: 'cashclaw', label: '[c] CASHCLAW' },
  ];
  const bar = tabs
    .map((tab) =>
      tab.id === activeKit
        ? `${C.bold}${C.cyan}*${tab.label}*${C.reset}`
        : `${C.dim}${tab.label}${C.reset}`,
    )
    .join(' | ');
  return boxRow(`${bar}   ${badgeText}`, width);
}
