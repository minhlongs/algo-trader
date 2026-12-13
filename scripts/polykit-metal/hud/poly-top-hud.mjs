#!/usr/bin/env node
/**
 * poly-top-hud.mjs — Zero-lag Top Dock HUD for PolyKit Metal ("tmux-like without tmux").
 *
 * Pure ANSI alternate-screen dashboard (< 195 LOC, 0 external deps, 0 LLM tokens, read-only SQLite).
 * Designed to sit in a ~10-row top window/split above `polykit-metal ui`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ANSI = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m',
};

const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const clean = (v, fb = '') => String(v ?? fb).replace(/[\x00-\x1f\x7f]/g, '').trim() || fb;

function fitWidth(str, width) {
  const plain = stripAnsi(str);
  if (plain.length <= width) return str + ' '.repeat(Math.max(0, width - plain.length));
  return `${plain.slice(0, Math.max(1, width - 1))}~`;
}

function fmtUsd(val, signed = false) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '$0.00';
  const sign = signed ? (n > 0 ? '+' : n < 0 ? '-' : '') : n < 0 ? '-' : '';
  const col = !signed ? '' : n > 0 ? ANSI.green : n < 0 ? ANSI.red : ANSI.dim;
  return `${col}${sign}$${Math.abs(n).toFixed(2)}${col ? ANSI.reset : ''}`;
}

function readJsonQuiet(filePath) {
  try { return filePath && fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null; }
  catch { return null; }
}

function readOpenPositions(dbPath, limit = 3) {
  const empty = { dbOk: false, positions: [], openCount: 0, totalOpenMtm: 0, totalClosedPnl: 0 };
  if (!dbPath || !fs.existsSync(dbPath)) return empty;
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500;');
    const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name));
    if (!cols.has('status')) return empty;
    const activeSql = cols.has('mode') ? " AND COALESCE(mode, 'active') = 'active'" : '';
    const mtmCol = cols.has('mtm_pnl') ? 'COALESCE(SUM(mtm_pnl), 0)' : '0';
    const cntRow = db
      .prepare(`SELECT COUNT(*) AS cnt, ${mtmCol} AS total_mtm FROM paper_trades_v3 WHERE status = 'open'${activeSql}`)
      .get();
    const closedRow = db.prepare(`SELECT COALESCE(SUM(pnl), 0) AS total FROM paper_trades_v3 WHERE status = 'closed'${activeSql}`).get();
    const rows = db
      .prepare(
        `SELECT id, market_id, theme, side, size_usd, entry_price, mtm_price, mtm_pnl, strategy
         FROM paper_trades_v3
         WHERE status = 'open'${activeSql}
         ORDER BY ABS(COALESCE(mtm_pnl, 0)) DESC, created_at DESC
         LIMIT ?`,
      )
      .all(limit);
    return {
      dbOk: true,
      positions: rows,
      openCount: Number(cntRow?.cnt ?? rows.length),
      totalOpenMtm: Number(cntRow?.total_mtm ?? 0),
      totalClosedPnl: Number(closedRow?.total ?? 0),
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function renderTopHudFrame({ stateDir, repoRoot, dbPath, columns = 92 } = {}) {
  const width = Math.max(58, Math.min(132, Number(columns) || 92));
  const inner = width - 4;
  const hudState = readJsonQuiet(path.join(stateDir || '', 'hud-state.json')) || {};
  const handoff = readJsonQuiet(path.join(repoRoot || '', 'data', 'poly-next-input.json')) || {};
  let gwLine = 'KV --';
  try {
    const gwPath = path.join(stateDir || '', 'gw-hud.txt');
    if (fs.existsSync(gwPath)) gwLine = clean(fs.readFileSync(gwPath, 'utf8').split('\n')[0], 'KV --');
  } catch { /* ignore */ }

  const { dbOk, positions, openCount, totalOpenMtm, totalClosedPnl } = readOpenPositions(
    dbPath || path.join(repoRoot || '', 'data', 'paper-trades.db'),
    3,
  );
  const posture = clean(hudState.posture, 'CHINH_CHIEN').toUpperCase();
  const pCol = posture === 'AN_BINH' ? ANSI.red : posture === 'THU_QUAN' || posture === 'PHONG_NGU' ? ANSI.yellow : ANSI.green;
  const seq = Number(hudState.seq || handoff.sessionSeq || 0);
  const relay =
    Number.isFinite(Number(hudState.relayCount)) && Number.isFinite(Number(hudState.maxRelays))
      ? ` (R${hudState.relayCount}/${hudState.maxRelays})`
      : '';
  const lastMode = clean(hudState.lastMode || handoff.lastMode, 'watch');
  const nextMode = clean(hudState.nextMode || handoff.recommendedNextMode, lastMode);
  const status = clean(hudState.status, 'ACTIVE');
  const sCol = /HW|BRAKE|HALT|ERR/i.test(status) ? ANSI.red : /COOL|SLEEP/i.test(status) ? ANSI.yellow : ANSI.green;
  const maxPos = Number(hudState.maxPositions || 8);
  const posCount = dbOk ? openCount : Number(hudState.openPositions || 0);
  const liveOpenMtm = dbOk ? totalOpenMtm : Number(hudState.openMtm || 0);
  const equity = 1000 + totalClosedPnl + liveOpenMtm;
  const ambush = Number(hudState.ambushCount || 0);
  const brier =
    hudState.brierScore !== null && hudState.brierScore !== undefined && Number.isFinite(Number(hudState.brierScore))
      ? Number(hudState.brierScore).toFixed(3)
      : 'n/a';

  const topBar = `+${'='.repeat(width - 2)}+`;
  const midBar = `+${'-'.repeat(width - 2)}+`;
  const row = (txt) => `| ${fitWidth(txt, inner)} |`;
  const lines = [
    topBar,
    row(
      `${ANSI.bold}POLYKIT DESK${ANSI.reset} ${ANSI.bold}${pCol}[${posture}]${ANSI.reset}  ` +
        `Seq #${seq}${relay}  ${ANSI.dim}Mode:${ANSI.reset} ${lastMode}->${nextMode}  ${sCol}${status}${ANSI.reset}`,
    ),
    midBar,
    row(
      `Eq ${ANSI.bold}${fmtUsd(equity)}${ANSI.reset} | Daily ${fmtUsd(hudState.dailyPnl, true)} | ` +
        `MTM ${fmtUsd(liveOpenMtm, true)} | Pos ${posCount}/${maxPos} | Ambush ${ANSI.cyan}${ambush}${ANSI.reset} | Brier ${brier}`,
    ),
    midBar,
    row(`${ANSI.dim}TOP OPEN POSITIONS                 SIDE   SIZE    ENTRY   MARK     MTM${ANSI.reset}`),
  ];

  if (positions.length === 0) {
    lines.push(row(`${ANSI.dim}(no active open positions in paper-trades.db)${ANSI.reset}`));
  } else {
    for (let i = 0; i < positions.length; i += 1) {
      const p = positions[i];
      const label = clean(p.theme || p.strategy || p.market_id || p.id, 'pos').slice(0, 29).padEnd(29, ' ');
      const side = clean(p.side, 'YES').toUpperCase().padEnd(4, ' ');
      const size = `$${Number(p.size_usd || 0).toFixed(0)}`.padStart(5, ' ');
      const ep = Number(p.entry_price || 0).toFixed(3).padStart(6, ' ');
      const mk = Number(p.mtm_price ?? p.entry_price ?? 0).toFixed(3).padStart(6, ' ');
      lines.push(row(`${i + 1}. ${label}  ${side}  ${size}  ${ep}  ${mk}  ${fmtUsd(p.mtm_pnl, true)}`));
    }
  }

  const ts = new Date().toTimeString().slice(0, 8);
  lines.push(midBar);
  lines.push(row(`${ANSI.cyan}METAL:${ANSI.reset} ${gwLine} | ${ANSI.dim}Updated ${ts} (5s refresh, Ctrl+C exit)${ANSI.reset}`));
  lines.push(topBar);
  return `${lines.join('\n')}\n`;
}

function defaultStateDir() {
  if (process.env.POLYKIT_STATE_DIR) return process.env.POLYKIT_STATE_DIR;
  let user = 'op';
  try { user = (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_'); } catch { /* ignore */ }
  return path.join(os.tmpdir(), `polykit-metal-${user}`);
}

export function runTopHudCli(argv = process.argv.slice(2)) {
  const once = argv.includes('--once');
  const getArg = (flag, fb = '') => {
    const i = argv.lastIndexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fb;
  };
  const repoRoot = getArg('--repo', process.env.POLYKIT_REPO_ROOT || path.resolve(import.meta.dirname, '..', '..', '..'));
  const stateDir = getArg('--state-dir', defaultStateDir());
  const dbPath = getArg('--db', process.env.PAPER_TRADES_DB || path.join(repoRoot, 'data', 'paper-trades.db'));

  if (once) {
    process.stdout.write(renderTopHudFrame({ stateDir, repoRoot, dbPath, columns: process.stdout.columns || 92 }));
    return;
  }

  let restored = false;
  let timer = null;
  const cleanup = () => {
    if (timer) { clearInterval(timer); timer = null; }
    if (!restored) { restored = true; process.stdout.write('\x1b[?25h\x1b[?1049l'); }
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { cleanup(); process.exit(0); });
  }
  process.on('exit', cleanup);
  process.stdout.write('\x1b[?1049h\x1b[?25l');

  const draw = () => {
    const frame = renderTopHudFrame({ stateDir, repoRoot, dbPath, columns: process.stdout.columns || 92 });
    process.stdout.write(`\x1b[H\x1b[2J${frame}`);
  };
  draw();
  process.stdout.on('resize', draw);
  timer = setInterval(draw, 5_000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  runTopHudCli();
}
