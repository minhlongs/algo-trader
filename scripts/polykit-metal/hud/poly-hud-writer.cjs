'use strict';

/**
 * poly-hud-writer.cjs — Zero-lag Producer for PolyKit Metal 1-Tab Quant Cockpit `statusLine` & OSC 0 Tab Title.
 * Writes pre-rendered `<stateDir>/hud.ansi` (header + up to 3 top open positions + footer) atomically.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ANSI = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m',
};

function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
}

function postureColor(mode) {
  const m = String(mode || 'CHINH_CHIEN').toUpperCase();
  return m === 'AN_BINH' ? ANSI.red : m === 'THU_QUAN' || m === 'PHONG_NGU' ? ANSI.yellow : ANSI.green;
}

function fmtSignedUsd(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '$0.00';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  const color = n > 0 ? ANSI.green : n < 0 ? ANSI.red : ANSI.dim;
  return `${color}${sign}$${Math.abs(n).toFixed(2)}${ANSI.reset}`;
}

function fmtEquity(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return `${ANSI.bold}${n >= 1000 ? ANSI.green : ANSI.yellow}$${n.toFixed(2)}${ANSI.reset}`;
}

function cleanText(val, fallback) {
  return String(val ?? fallback).replace(/[\x00-\x1f\x7f]/g, '').trim() || fallback;
}

function readHudPortfolioSnapshot(dbPath, limit = 3, nowMs = Date.now()) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500;');
    const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name));
    if (!cols.has('status')) return null;
    const activeSql = cols.has('mode') ? " AND COALESCE(mode, 'active') = 'active'" : '';
    const mtmCol = cols.has('mtm_pnl') ? 'COALESCE(SUM(mtm_pnl), 0)' : '0';
    const expCol = cols.has('size_usd') ? 'COALESCE(SUM(size_usd), 0)' : '0';
    const openRow = db
      .prepare(`SELECT COUNT(*) AS cnt, ${mtmCol} AS mtm, ${expCol} AS exp FROM paper_trades_v3 WHERE status = 'open'${activeSql}`)
      .get();
    const closedRow = db.prepare(`SELECT COALESCE(SUM(pnl), 0) AS total FROM paper_trades_v3 WHERE status = 'closed'${activeSql}`).get();
    const d = new Date(nowMs);
    const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const dailyRow = cols.has('closed_at')
      ? db.prepare(`SELECT COALESCE(SUM(pnl), 0) AS daily FROM paper_trades_v3 WHERE status = 'closed' AND closed_at >= ?${activeSql}`).get(utcDayStart)
      : { daily: 0 };
    const rows = cols.has('mtm_pnl')
      ? db
          .prepare(
            `SELECT id, market_id, theme, side, size_usd, entry_price, mtm_price, mtm_pnl, strategy
             FROM paper_trades_v3 WHERE status = 'open'${activeSql}
             ORDER BY ABS(COALESCE(mtm_pnl, 0)) DESC, created_at DESC LIMIT ?`,
          )
          .all(limit)
      : [];
    const openCount = Number(openRow?.cnt ?? rows.length);
    const openMtm = Number(openRow?.mtm ?? 0);
    const openExposure = Number(openRow?.exp ?? 0);
    const totalClosedPnl = Number(closedRow?.total ?? 0);
    return {
      openPositions: openCount,
      openExposure,
      openMtm,
      dailyPnl: Number(dailyRow?.daily ?? 0),
      equity: 1000 + totalClosedPnl + openMtm,
      topPositions: rows.map((r) => ({
        label: cleanText(r.theme || r.strategy || r.market_id || r.id, 'pos'),
        side: cleanText(r.side, 'YES').toUpperCase(),
        sizeUsd: Number(r.size_usd || 0),
        entryPrice: Number(r.entry_price || 0),
        markPrice: Number(r.mtm_price ?? r.entry_price ?? 0),
        mtmPnl: Number(r.mtm_pnl || 0),
      })),
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function formatPositionLine(pos, idx) {
  const label = cleanText(pos?.label || pos?.theme || pos?.market_id, 'pos').slice(0, 24).padEnd(24, ' ');
  const side = cleanText(pos?.side, 'YES').toUpperCase().slice(0, 4).padEnd(4, ' ');
  const sizeNum = Number(pos?.sizeUsd ?? pos?.size_usd ?? 0);
  const size = `$${(Number.isFinite(sizeNum) ? sizeNum : 0).toFixed(0)}`.padStart(4, ' ');
  const epNum = Number(pos?.entryPrice ?? pos?.entry_price ?? 0);
  const mkNum = Number(pos?.markPrice ?? pos?.mtm_price ?? epNum);
  const ep = (Number.isFinite(epNum) ? epNum : 0).toFixed(3);
  const mk = (Number.isFinite(mkNum) ? mkNum : 0).toFixed(3);
  return `${ANSI.dim}  ${idx + 1}.${ANSI.reset} ${label} ${ANSI.cyan}${side}${ANSI.reset} ${size}  ${ep}->${mk}  ${fmtSignedUsd(pos?.mtmPnl ?? pos?.mtm_pnl ?? 0)}`;
}

function formatHudLines(state) {
  const posture = cleanText(state.posture, 'CHINH_CHIEN').toUpperCase();
  const openPos = Number.isFinite(Number(state.openPositions)) ? Number(state.openPositions) : 0;
  const maxPos = Number.isFinite(Number(state.maxPositions)) ? Number(state.maxPositions) : 8;
  const ambush = Number.isFinite(Number(state.ambushCount)) ? Number(state.ambushCount) : 0;
  const brier =
    state.brierScore !== null && state.brierScore !== undefined && Number.isFinite(Number(state.brierScore))
      ? Number(state.brierScore).toFixed(3)
      : 'n/a';
  const eqText = fmtEquity(state.equity);
  const eqSeg = eqText ? `Eq ${eqText} | ` : '';
  const rawTop = Array.isArray(state.topPositions) ? state.topPositions.slice(0, 3) : [];
  const positionLines = rawTop.map((pos, idx) => formatPositionLine(pos, idx));
  const expNum = Number(state.openExposure);
  const hidden = rawTop.length > 0 && openPos > rawTop.length ? openPos - rawTop.length : 0;
  const posMeta = [];
  if (Number.isFinite(expNum) && expNum > 0) posMeta.push(`$${Math.round(expNum)}`);
  if (hidden > 0) posMeta.push(`+${hidden}`);
  const posExtra = posMeta.length > 0 ? ` (${posMeta.join(', ')})` : '';

  const line1 =
    `${ANSI.bold}${postureColor(posture)}[${posture}]${ANSI.reset} ` +
    `${eqSeg}Pos ${openPos}/${maxPos}${posExtra} | Daily ${fmtSignedUsd(state.dailyPnl)} | MTM ${fmtSignedUsd(state.openMtm)} | ` +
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

  const line2 = `${ANSI.dim}Mode:${ANSI.reset} ${modeFlow} | Seq ${seq}${relayPart} | ${sCol}${status}${ANSI.reset}`;
  return { line1, positionLines, line2, lines: [line1, ...positionLines, line2] };
}

function writeHudSnapshot(stateDir, patch = {}) {
  if (!stateDir) return null;
  try {
    const jsonPath = path.join(stateDir, 'hud-state.json');
    const ansiPath = path.join(stateDir, 'hud.ansi');
    let prev = {};
    try { if (fs.existsSync(jsonPath)) prev = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch { prev = {}; }
    const next = { ...prev, ...patch, updatedAtMs: Date.now() };
    const { line1, positionLines, line2, lines } = formatHudLines(next);
    atomicWriteFile(jsonPath, `${JSON.stringify(next)}\n`, 0o600);
    atomicWriteFile(ansiPath, `${lines.join('\n')}\n`, 0o600);
    return { state: next, line1, positionLines, line2, lines };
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
    const safe = `[${posture}] ${openPos}/${maxPos} ${sign}$${Math.abs(daily).toFixed(1)} ${seq}`
      .trim().replace(/[\x00-\x1f\x7f]/g, '');
    const fd = fs.openSync('/dev/tty', 'w');
    try { fs.writeSync(fd, `\x1b]0;${safe}\x07`); } finally { fs.closeSync(fd); }
    return true;
  } catch {
    return false;
  }
}

module.exports = { writeHudSnapshot, formatHudLines, emitTerminalTabTitle, atomicWriteFile, readHudPortfolioSnapshot };
