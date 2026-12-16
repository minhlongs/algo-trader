/**
 * qk-tui-freshness.mjs — LEAN-Inspired Data Freshness Observability Gate (`<= 70 LOC`).
 *
 * Classifies live feed freshness (DAEMON, BLOTTER, UMA-CACHE) from on-disk mtime/timestamps
 * into compact green/amber/red badges for QuantKit TUI without touching SQLite locks.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatCompactAge } from './qk-tui-command.mjs';

function safeMtimeMs(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) return fs.statSync(filePath).mtimeMs;
  } catch { /* ignore */ }
  return null;
}

export function classifyFeedFreshness(tsMs, nowMs = Date.now(), { warnMin = 2, staleMin = 15 } = {}) {
  const ts = Number(tsMs);
  if (!tsMs || !Number.isFinite(ts) || ts <= 0) {
    return { status: 'OFF', age: 'n/a', colorKey: 'muted' };
  }
  const mins = Math.max(0, (nowMs - ts) / 60_000);
  const age = formatCompactAge(ts, nowMs);
  if (mins < warnMin) return { status: 'OK', age, colorKey: 'green' };
  if (mins < staleMin) return { status: 'WARN', age, colorKey: 'amber' };
  return { status: 'STALE', age, colorKey: 'red' };
}

export function readPolyDataFreshness({ polyDetail = {}, env = process.env, nowMs = Date.now() } = {}) {
  const home = env.HOME || os.homedir();
  const polyDir = env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal', 'state');
  const daemonTs = polyDetail.daemonUpdatedAtMs ?? safeMtimeMs(path.join(polyDir, 'quant-daemon.json'));
  const blotterTs = polyDetail.blotter?.updatedAtMs ?? safeMtimeMs(path.join(polyDir, 'poly-blotter.json'));
  const umaTs =
    safeMtimeMs(path.join(polyDir, 'uma-cache-worker.json')) ??
    safeMtimeMs(path.join(polyDir, 'uma-semantic-cache.json')) ??
    safeMtimeMs(path.join(home, '.local', 'share', 'polykit-metal', 'uma-semantic-cache.db'));

  return {
    daemon: classifyFeedFreshness(daemonTs, nowMs, { warnMin: 2, staleMin: 10 }),
    blotter: classifyFeedFreshness(blotterTs, nowMs, { warnMin: 2, staleMin: 15 }),
    uma: classifyFeedFreshness(umaTs, nowMs, { warnMin: 30, staleMin: 120 }),
  };
}

export function formatFreshnessLine(freshness, pal) {
  const p = pal || { muted: '', green: '', amber: '', red: '', reset: '' };
  const fmt = (label, item) => {
    const col = p[item?.colorKey] || p.muted;
    return `${p.muted}${label}${p.reset} ${col}${item?.age ?? 'n/a'}[${item?.status ?? 'OFF'}]${p.reset}`;
  };
  return `${fmt('DMN', freshness.daemon)} · ${fmt('BLT', freshness.blotter)} · ${fmt('UMA', freshness.uma)}`;
}
