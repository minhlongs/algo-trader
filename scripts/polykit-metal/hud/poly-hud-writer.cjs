'use strict';

/**
 * poly-hud-writer.cjs — Zero-lag Producer for PolyKit Metal TUI `statusLine` & OSC 0 Tab Title.
 *
 * Writes pre-rendered `<stateDir>/hud.ansi` (< 512 bytes) atomically so `/bin/sh` consumer
 * `poly-statusline.sh` renders in ~8-12ms with 0 SQLite locks, 0 network calls, and 0 LLM tokens.
 */

const fs = require('node:fs');
const path = require('node:path');

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function atomicWriteFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
}

function postureColor(mode) {
  const m = String(mode || 'CHINH_CHIEN').toUpperCase();
  if (m === 'AN_BINH') return ANSI.red;
  if (m === 'THU_QUAN' || m === 'PHONG_NGU') return ANSI.yellow;
  return ANSI.green;
}

function fmtSignedUsd(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '$0.00';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  const color = n > 0 ? ANSI.green : n < 0 ? ANSI.red : ANSI.dim;
  return `${color}${sign}$${Math.abs(n).toFixed(2)}${ANSI.reset}`;
}

function cleanText(val, fallback) {
  const s = String(val ?? fallback).replace(/[\x00-\x1f\x7f]/g, '').trim();
  return s || fallback;
}

function formatHudLines(state) {
  const posture = cleanText(state.posture, 'CHINH_CHIEN').toUpperCase();
  const pCol = postureColor(posture);
  const openPos = Number.isFinite(Number(state.openPositions)) ? Number(state.openPositions) : 0;
  const maxPos = Number.isFinite(Number(state.maxPositions)) ? Number(state.maxPositions) : 8;
  const ambush = Number.isFinite(Number(state.ambushCount)) ? Number(state.ambushCount) : 0;
  const brier =
    state.brierScore !== null && state.brierScore !== undefined && Number.isFinite(Number(state.brierScore))
      ? Number(state.brierScore).toFixed(3)
      : 'n/a';

  const line1 =
    `${ANSI.bold}${pCol}[${posture}]${ANSI.reset} ` +
    `Pos ${openPos}/${maxPos} | Daily ${fmtSignedUsd(state.dailyPnl)} | MTM ${fmtSignedUsd(state.openMtm)} | ` +
    `Ambush ${ANSI.cyan}${ambush}${ANSI.reset} | Brier ${brier}`;

  const lastMode = cleanText(state.lastMode, 'watch');
  const nextMode = cleanText(state.nextMode, lastMode);
  const modeFlow = lastMode === nextMode ? lastMode : `${lastMode} -> ${nextMode}`;
  const seq = Number.isFinite(Number(state.seq)) ? `#${Number(state.seq)}` : '#0';
  const relayPart =
    Number.isFinite(Number(state.relayCount)) && Number.isFinite(Number(state.maxRelays))
      ? ` (R${Number(state.relayCount)}/${Number(state.maxRelays)})`
      : '';
  const status = cleanText(state.status, 'ACTIVE');
  const sCol = /HW|BRAKE|HALT|ERR/i.test(status) ? ANSI.red : /COOL|SLEEP/i.test(status) ? ANSI.yellow : ANSI.green;

  const line2 =
    `${ANSI.dim}Mode:${ANSI.reset} ${modeFlow} | Seq ${seq}${relayPart} | ${sCol}${status}${ANSI.reset}`;

  return { line1, line2 };
}

function writeHudSnapshot(stateDir, patch = {}) {
  if (!stateDir) return null;
  try {
    const jsonPath = path.join(stateDir, 'hud-state.json');
    const ansiPath = path.join(stateDir, 'hud.ansi');
    let prev = {};
    try {
      if (fs.existsSync(jsonPath)) {
        prev = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      }
    } catch {
      prev = {};
    }
    const next = { ...prev, ...patch, updatedAtMs: Date.now() };
    const { line1, line2 } = formatHudLines(next);
    atomicWriteFile(jsonPath, `${JSON.stringify(next)}\n`, 0o600);
    atomicWriteFile(ansiPath, `${line1}\n${line2}\n`, 0o600);
    return { state: next, line1, line2 };
  } catch {
    return null;
  }
}

function emitTerminalTabTitle(state) {
  if (process.env.POLYKIT_HEADLESS === '1') return false;
  try {
    const posture = String(state?.posture || 'CHINH_CHIEN').toUpperCase();
    const openPos = Number.isFinite(Number(state?.openPositions)) ? Number(state.openPositions) : 0;
    const maxPos = Number.isFinite(Number(state?.maxPositions)) ? Number(state.maxPositions) : 8;
    const daily = Number(state?.dailyPnl ?? 0);
    const sign = daily > 0 ? '+' : daily < 0 ? '-' : '';
    const seq = Number.isFinite(Number(state?.seq)) ? `#${Number(state.seq)}` : '';
    const raw = `[${posture}] ${openPos}/${maxPos} ${sign}$${Math.abs(daily).toFixed(1)} ${seq}`.trim();
    const safe = raw.replace(/[\x00-\x1f\x7f]/g, '');
    const fd = fs.openSync('/dev/tty', 'w');
    try {
      fs.writeSync(fd, `\x1b]0;${safe}\x07`);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  writeHudSnapshot,
  formatHudLines,
  emitTerminalTabTitle,
  atomicWriteFile,
};
