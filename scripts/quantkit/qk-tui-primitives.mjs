/**
 * qk-tui-primitives.mjs — Zero-Dep Unicode NFC Display-Width Engine, ANSI-Preserving
 * Truncation, Nasdaq Double-Line Box-Drawing, and Entitlement-Filtered Top Tab Bar.
 */

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const ANSI_TOKEN_RE = /(\x1b\[[0-9;]*[a-zA-Z])/g;
const ZERO_WIDTH_RE = /\p{M}|\p{Cf}/u;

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

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function charWidth(ch) {
  if (!ch || ZERO_WIDTH_RE.test(ch)) return 0;
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function displayWidth(str) {
  const plain = stripAnsi(str).normalize('NFC');
  let w = 0;
  for (const ch of plain) w += charWidth(ch);
  return w;
}

export function truncateAnsi(str, maxWidth) {
  const norm = String(str || '').normalize('NFC').replace(/[\r\n\t]+/g, ' ');
  if (maxWidth <= 0) return '';
  if (displayWidth(norm) <= maxWidth) return norm;
  const limit = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  const parts = norm.split(ANSI_TOKEN_RE);
  let out = '';
  let used = 0;
  let hasAnsi = false;
  let done = false;
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('\x1b[')) {
      if (!done) {
        out += part;
        hasAnsi = true;
      }
      continue;
    }
    if (done) continue;
    for (const ch of part) {
      const cw = charWidth(ch);
      if (used + cw > limit) {
        done = true;
        break;
      }
      out += ch;
      used += cw;
    }
  }
  if (maxWidth > 1) out += '…';
  if (hasAnsi) out += C.reset;
  return out;
}

export function clampCols(cols) {
  return Math.max(40, Math.min(400, Number(cols) || 120));
}

export function renderViewModeBadge(viewMode = 'non-quant') {
  return viewMode === 'quant'
    ? `${C.bold}${C.yellow}[VIEW [v]: HIGH-QUANT LIVE]${C.reset}`
    : `${C.dim}[VIEW [v]: NON-QUANT]${C.reset}`;
}

export function fitFrameToRows(lines, width, rows) {
  const targetRows = Math.floor(Number(rows));
  if (!Number.isFinite(targetRows) || targetRows < 10) return lines;
  if (lines.length === targetRows) return lines;
  const footerKeep = Math.min(4, Math.floor(targetRows / 3));
  const headerKeep = Math.min(4, targetRows - footerKeep);
  if (lines.length > targetRows) {
    const bodyBudget = Math.max(0, targetRows - headerKeep - footerKeep);
    const head = lines.slice(0, headerKeep);
    const body = lines.slice(headerKeep, headerKeep + bodyBudget);
    const foot = lines.slice(lines.length - footerKeep);
    return [...head, ...body, ...foot];
  }
  const padCount = targetRows - lines.length;
  const insertAt = Math.max(headerKeep, lines.length - footerKeep);
  const filler = Array.from({ length: padCount }, () => boxRow('', width));
  return [...lines.slice(0, insertAt), ...filler, ...lines.slice(insertAt)];
}

export function fitLine(text, width) {
  const singleLine = String(text || '').normalize('NFC').replace(/[\r\n\t]+/g, ' ');
  const curW = displayWidth(singleLine);
  if (curW <= width) {
    return `${singleLine}${' '.repeat(width - curW)}`;
  }
  const truncated = truncateAnsi(singleLine, width);
  const pad = Math.max(0, width - displayWidth(truncated));
  return `${truncated}${' '.repeat(pad)}`;
}

export function boxRow(content, width, border = '║') {
  const inner = Math.max(1, width - 4);
  return `${border} ${fitLine(content, inner)} ${border}`;
}

export function hRule(width, ch = '═', leftEdge = '╠', rightEdge = leftEdge === '╔' ? '╗' : leftEdge === '╚' ? '╝' : leftEdge === '╠' ? '╣' : leftEdge) {
  return `${leftEdge}${ch.repeat(Math.max(0, width - 2))}${rightEdge}`;
}

export function topRule(width) { return hRule(width, '═', '╔', '╗'); }
export function midRule(width) { return hRule(width, '═', '╠', '╣'); }
export function botRule(width) { return hRule(width, '═', '╚', '╝'); }

export function splitRule(width, leftEdge = '╠', mid = '╬', rightEdge = '╣') {
  const half = Math.floor((width - 3) / 2);
  const rightW = width - 3 - half;
  return `${leftEdge}${'═'.repeat(Math.max(0, half))}${mid}${'═'.repeat(Math.max(0, rightW))}${rightEdge}`;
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
    if (i === 0 && selectedIdx >= 0 && selectedIdx === leftIdx) l = `${C.bold}${C.cyan}▸ ${l}${C.reset}`;
    if (i === 0 && selectedIdx >= 0 && selectedIdx === rightIdx) r = `${C.bold}${C.cyan}▸ ${r}${C.reset}`;
    out.push(`║ ${fitLine(l, half - 2)} │ ${fitLine(r, rightW - 2)} ║`);
  }
  return out;
}

export function renderTopTabBar(activeKit, badgeText, width, { lang = 'bi', entitledKits = ['poly', 'hyperforest', 'cashclaw'] } = {}) {
  const allowed = new Set(Array.isArray(entitledKits) && entitledKits.length > 0 ? entitledKits : ['poly', 'hyperforest', 'cashclaw']);
  const adminLabel = lang === 'en' ? '[0] ADMIN' : lang === 'vi' ? '[0] TỔNG QUAN' : '[0] BẢNG TỔNG';
  const allTabs = [
    ...(allowed.size > 1 || activeKit === 'admin' ? [{ id: 'admin', label: adminLabel }] : []),
    ...(allowed.has('poly') ? [{ id: 'poly', label: '[p] POLYKIT' }] : []),
    ...(allowed.has('hyperforest') ? [{ id: 'hyperforest', label: '[h] HYPERFOREST' }] : []),
    ...(allowed.has('cashclaw') ? [{ id: 'cashclaw', label: '[c] CASHCLAW' }] : []),
  ];
  const bar = allTabs
    .map((tab) =>
      tab.id === activeKit
        ? `${C.bold}${C.cyan}* ${tab.label} *${C.reset}`
        : `${C.dim}${tab.label}${C.reset}`,
    )
    .join(' │ ');
  return boxRow(`${bar}   ${badgeText}`, width);
}
