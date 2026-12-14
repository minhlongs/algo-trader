/**
 * poly-hud-data.mjs — Read-only data & safe control IPC helpers for Solo High Quant Cockpit.
 *
 * Strictly read-only on SQLite (`DatabaseSync({ open: true, readOnly: true })`), reads only
 * the trailing 8 KB of `quant-daemon.log`, and polls local Metal `:8090`/`:8091` asynchronously
 * with an 800ms timeout so keyboard input never blocks. Never logs or prints API secrets.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TAIL_BYTES = 8192;
const STALE_HB_MS = 90_000;
const EVENT_RE = /\[(QWEN:CAL|MAKER:FILL|BOT:ENTRY|SETTLE|EXIT|STREAM:HEARTBEAT)\]/;
const QWEN_RE = /\[QWEN:CAL\]/;

export const cleanText = (v, fb = '') => String(v ?? fb).replace(/[\x00-\x1f\x7f]/g, '').trim() || fb;

export function readJsonQuiet(filePath) {
  try {
    return filePath && fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
  } catch {
    return null;
  }
}

export function readFirstLineQuiet(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    return cleanText(fs.readFileSync(filePath, 'utf8').split('\n')[0]);
  } catch {
    return '';
  }
}

function toFiniteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readDaemonState(stateDir, nowMs = Date.now()) {
  const dir = stateDir || '';
  const pidPath = path.join(dir, 'quant-daemon.pid');
  const hbPath = path.join(dir, 'quant-daemon.json');
  const pausePath = path.join(dir, 'quant-daemon.pause');
  let pid = null;
  try {
    if (fs.existsSync(pidPath)) {
      const parsed = Number(fs.readFileSync(pidPath, 'utf8').trim());
      if (Number.isInteger(parsed) && parsed > 1) pid = parsed;
    }
  } catch { /* ignore */ }
  const alive = pid !== null && isPidAlive(pid);
  const heartbeat = readJsonQuiet(hbPath);
  const paused = Boolean(dir && fs.existsSync(pausePath)) || heartbeat?.paused === true;
  const hbMs = Number(heartbeat?.updatedAtMs || 0);
  const hbAgeSec = hbMs > 0 ? Math.max(0, Math.round((nowMs - hbMs) / 1000)) : null;
  const stale = Boolean(alive && hbMs > 0 && nowMs - hbMs > STALE_HB_MS);
  const hasDaemon = alive || Boolean(heartbeat);
  return { hasDaemon, alive, paused, stale, pid, hbAgeSec, heartbeat };
}

export function readCockpitDbSnapshot(dbPath, { posLimit = 6, ambushLimit = 4, nowMs = Date.now() } = {}) {
  const empty = {
    dbOk: false,
    positions: [],
    ambushes: [],
    openCount: 0,
    shadowOpenCount: 0,
    totalOpenMtm: 0,
    totalClosedPnl: 0,
    avgClvBps: null,
    activeBrier: null,
    activeResolvedN: 0,
    shadowBrier: null,
    shadowResolvedN: 0,
    restingAmbushCount: 0,
  };
  if (!dbPath || !fs.existsSync(dbPath)) return empty;
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500;');
    const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name));
    if (!cols.has('status')) return empty;
    const hasMode = cols.has('mode');
    const activeSql = hasMode ? " AND COALESCE(mode, 'active') = 'active'" : '';
    const shadowSql = hasMode ? " AND mode = 'shadow'" : ' AND 1=0';
    const mtmCol = cols.has('mtm_pnl') ? 'COALESCE(SUM(mtm_pnl), 0)' : '0';
    const pnlCol = cols.has('pnl') ? 'COALESCE(SUM(pnl), 0)' : '0';
    const cntRow = db
      .prepare(`SELECT COUNT(*) AS cnt, ${mtmCol} AS total_mtm FROM paper_trades_v3 WHERE status = 'open'${activeSql}`)
      .get();
    const shCntRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open'${shadowSql}`)
      .get();
    const closedRow = db
      .prepare(`SELECT ${pnlCol} AS total FROM paper_trades_v3 WHERE status = 'closed'${activeSql}`)
      .get();
    const clvRow = cols.has('clv_bps')
      ? db.prepare(`SELECT AVG(clv_bps) AS avg_clv FROM paper_trades_v3 WHERE status = 'closed' AND clv_bps IS NOT NULL${activeSql}`).get()
      : null;

    let activeBrier = null;
    let activeResolvedN = 0;
    let shadowBrier = null;
    let shadowResolvedN = 0;
    if (cols.has('est_prob') && cols.has('resolved_outcome')) {
      const ab = db.prepare(
        `SELECT COUNT(*) AS n, AVG((est_prob - resolved_outcome) * (est_prob - resolved_outcome)) AS brier
         FROM paper_trades_v3 WHERE resolved_outcome IN (0, 1) AND est_prob IS NOT NULL${activeSql}`,
      ).get();
      activeResolvedN = Number(ab?.n ?? 0);
      activeBrier = activeResolvedN > 0 && Number.isFinite(Number(ab?.brier)) ? Number(ab.brier) : null;
      const sb = db.prepare(
        `SELECT COUNT(*) AS n, AVG((est_prob - resolved_outcome) * (est_prob - resolved_outcome)) AS brier
         FROM paper_trades_v3 WHERE resolved_outcome IN (0, 1) AND est_prob IS NOT NULL${shadowSql}`,
      ).get();
      shadowResolvedN = Number(sb?.n ?? 0);
      shadowBrier = shadowResolvedN > 0 && Number.isFinite(Number(sb?.brier)) ? Number(sb.brier) : null;
    }

    const clvSel = cols.has('clv_bps') ? 'clv_bps' : 'NULL AS clv_bps';
    const mtmPxSel = cols.has('mtm_price') ? 'mtm_price' : 'NULL AS mtm_price';
    const mtmPnlSel = cols.has('mtm_pnl') ? 'mtm_pnl' : '0 AS mtm_pnl';
    const orderByMtm = cols.has('mtm_pnl') ? 'ABS(COALESCE(mtm_pnl, 0)) DESC, ' : '';
    const positions = db
      .prepare(
        `SELECT id, market_id, theme, side, size_usd, entry_price, ${mtmPxSel}, ${mtmPnlSel}, ${clvSel}, strategy
         FROM paper_trades_v3 WHERE status = 'open'${activeSql}
         ORDER BY ${orderByMtm}created_at DESC LIMIT ?`,
      )
      .all(posLimit);

    let ambushes = [];
    let restingAmbushCount = 0;
    const hasAmbushTbl = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='poly_maker_ambushes'")
      .get();
    if (hasAmbushTbl) {
      const aCnt = db
        .prepare("SELECT COUNT(*) AS cnt FROM poly_maker_ambushes WHERE status = 'resting' AND expires_at > ?")
        .get(nowMs);
      restingAmbushCount = Number(aCnt?.cnt ?? 0);
      ambushes = db
        .prepare(
          `SELECT id, question, side, size_usd, limit_price, est_prob_yes, strategy_arm, expires_at
           FROM poly_maker_ambushes WHERE status = 'resting' AND expires_at > ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(nowMs, ambushLimit);
    }

    return {
      dbOk: true,
      positions,
      ambushes,
      openCount: Number(cntRow?.cnt ?? positions.length),
      shadowOpenCount: Number(shCntRow?.cnt ?? 0),
      totalOpenMtm: Number(cntRow?.total_mtm ?? 0),
      totalClosedPnl: Number(closedRow?.total ?? 0),
      avgClvBps: clvRow?.avg_clv !== null && clvRow?.avg_clv !== undefined ? Math.round(Number(clvRow.avg_clv)) : null,
      activeBrier,
      activeResolvedN,
      shadowBrier,
      shadowResolvedN,
      restingAmbushCount,
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readTailEventLines(logPath, filter = 'EVENTS', maxLines = 5) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  let fd;
  try {
    const stat = fs.statSync(logPath);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const len = stat.size - start;
    if (len <= 0) return [];
    const buf = Buffer.alloc(len);
    fd = fs.openSync(logPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const rawLines = text.split('\n').map((l) => cleanText(l)).filter(Boolean);
    const filtered = rawLines.filter((l) => {
      if (filter === 'ALL') return true;
      if (filter === 'QWEN') return QWEN_RE.test(l);
      return EVENT_RE.test(l);
    });
    return filtered.slice(-maxLines).reverse();
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readApiKeySilent(dataHome) {
  try {
    const p = path.join(dataHome || path.join(os.homedir(), '.local', 'share', 'polykit-metal'), 'api-key.secret');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

export async function pollMetalTelemetryAsync({ stateDir, dataHome, gatewayPort = 8091, backendPort = 8090 } = {}) {
  const out = { kvHitPct: null, activeSlots: null, maxSlots: null, reqs: null, errs: null, tokPerSec: null, fallbackText: '' };
  out.fallbackText = readFirstLineQuiet(path.join(stateDir || '', 'gw-hud.txt'));

  const [gwRes, llamaRes] = await Promise.allSettled([
    fetch(`http://127.0.0.1:${gatewayPort}/gateway/metrics`, { signal: AbortSignal.timeout(800) }).then((r) => (r.ok ? r.json() : null)),
    (() => {
      const key = readApiKeySilent(dataHome);
      const headers = key ? { Authorization: `Bearer ${key}` } : {};
      return fetch(`http://127.0.0.1:${backendPort}/metrics`, { headers, signal: AbortSignal.timeout(800) }).then((r) => (r.ok ? r.text() : ''));
    })(),
  ]);

  if (gwRes.status === 'fulfilled' && gwRes.value && typeof gwRes.value === 'object') {
    const m = gwRes.value;
    out.kvHitPct = toFiniteOrNull(m.kvCacheHitPct);
    out.activeSlots = toFiniteOrNull(m.activeMessages);
    out.maxSlots = toFiniteOrNull(m.maxConcurrentMessages);
    out.reqs = toFiniteOrNull(m.messagesTotal);
    out.errs = toFiniteOrNull(m.errorsTotal);
  }
  if (llamaRes.status === 'fulfilled' && typeof llamaRes.value === 'string') {
    const m = llamaRes.value.match(/llamacpp:predicted_tokens_seconds\s+([0-9.]+)/);
    if (m && Number.isFinite(Number(m[1]))) out.tokPerSec = Number(m[1]);
  }
  return out;
}

export function toggleDaemonPause(stateDir) {
  if (!stateDir) return { paused: false };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const pausePath = path.join(stateDir, 'quant-daemon.pause');
  if (fs.existsSync(pausePath)) {
    fs.unlinkSync(pausePath);
    return { paused: false };
  }
  fs.writeFileSync(pausePath, `${new Date().toISOString()} paused-via-hud\n`, { mode: 0o600 });
  return { paused: true };
}

export function signalDaemonResolve(stateDir) {
  const { alive, pid } = readDaemonState(stateDir);
  if (!alive || !pid) return { signaled: false, pid: null };
  try {
    process.kill(pid, 'SIGUSR1');
    return { signaled: true, pid };
  } catch {
    return { signaled: false, pid };
  }
}
