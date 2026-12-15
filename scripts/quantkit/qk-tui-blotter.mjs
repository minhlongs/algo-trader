/**
 * qk-tui-blotter.mjs — Shared High-Quant Order Blotter Renderer (<= 150 LOC).
 *
 * Unifies 1Hz wall-clock synced OPEN pulse (`● OPEN` <-> `○ OPEN`, zero ANSI \x1b[5m)
 * and 3-state CLOSED outcome semantics (WIN green ▲ / LOSS red ▼ / FLAT gray ·)
 * across Admin Tactical, War Room, Summary, and all 3 sub-kits.
 */

import { fmtSignedUsd } from './qk-tui-bento.mjs';

const EPS = 0.0001;

export function classifyClosedOutcome(pnlUsd) {
  const n = Number(pnlUsd);
  if (!Number.isFinite(n)) return 'FLAT';
  return n > EPS ? 'WIN' : n < -EPS ? 'LOSS' : 'FLAT';
}

export function renderOpenDot(pulseOn, pal, isLive = false) {
  const p = pal || { accent: '', amber: '', muted: '', bold: '', reset: '' };
  return pulseOn ? `${isLive ? p.amber : p.accent}${p.bold}●${p.reset}` : `${p.muted}○${p.reset}`;
}

export function renderOpenBadge(pulseOn, pal, isLive = false) {
  const p = pal || { accent: '', amber: '', muted: '', bold: '', reset: '' };
  const word = isLive ? 'LIVE' : 'OPEN';
  return pulseOn ? `${isLive ? p.amber : p.accent}${p.bold}● ${word}${p.reset}` : `${p.muted}○ ${word}${p.reset}`;
}

export function renderClosedBadge(pnlUsd, pal) {
  const p = pal || { green: '', red: '', muted: '', bold: '', reset: '' };
  const kind = classifyClosedOutcome(pnlUsd);
  if (kind === 'WIN') return `${p.green}${p.bold}[WIN] ${p.reset}`;
  if (kind === 'LOSS') return `${p.red}${p.bold}[LOSS]${p.reset}`;
  return `${p.muted}[FLAT]${p.reset}`;
}

export function formatClosedPnl(pnlUsd, pal, digits = 2) {
  const p = pal || { green: '', red: '', muted: '', reset: '' };
  const safe = Number.isFinite(Number(pnlUsd)) ? Number(pnlUsd) : 0;
  const kind = classifyClosedOutcome(safe);
  if (kind === 'WIN') return `${p.green}▲ ${fmtSignedUsd(safe, digits)}${p.reset}`;
  if (kind === 'LOSS') return `${p.red}▼ ${fmtSignedUsd(safe, digits)}${p.reset}`;
  return `${p.muted}· $${(0).toFixed(digits)}${p.reset}`;
}

export function formatOpenMtm(mtmUsd, pal, digits = 2) {
  const p = pal || { green: '', red: '', muted: '', reset: '' };
  const n = Number(mtmUsd);
  if (!Number.isFinite(n) || Math.abs(n) <= EPS) return `${p.muted}$${(0).toFixed(digits)}${p.reset}`;
  return `${n > 0 ? p.green : p.red}${fmtSignedUsd(n, digits)}${p.reset}`;
}

export function formatOrderAge(tsMs, nowMs = Date.now()) {
  const t = Number(tsMs);
  if (!Number.isFinite(t) || t <= 0) return '-';
  const sec = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

export function buildBlotterRows({
  openRows = [], closedRows = [], totalOpenCount = null, totalOpenMtmUsd = null,
  filter = 'all', maxRows = 10, pulseOn = true, flashIds = null,
  nowMs = Date.now(), pal = {}, isLive = false, digits = 2,
} = {}) {
  const p = pal || { green: '', red: '', accent: '', amber: '', muted: '', text: '', hdrBg: '', bold: '', reset: '' };
  const openList = (Array.isArray(openRows) ? openRows : []).filter((r) => r && typeof r === 'object');
  const closedList = (Array.isArray(closedRows) ? closedRows : []).filter((r) => r && typeof r === 'object');
  const openTotal = Number.isFinite(Number(totalOpenCount)) ? Number(totalOpenCount) : openList.length;
  const cap = Math.max(2, Number(maxRows) || 10);
  const f = filter === 'open' || filter === 'closed' ? filter : 'all';

  let wins = 0;
  let losses = 0;
  for (const r of closedList) {
    const k = classifyClosedOutcome(r.pnlUsd);
    if (k === 'WIN') wins += 1;
    else if (k === 'LOSS') losses += 1;
  }
  const wrPct = wins + losses > 0 ? ((wins / (wins + losses)) * 100).toFixed(1) : 'n/a';
  const out = [];
  const wantOpen = f === 'all' || f === 'open';
  const wantClosed = f === 'all' || f === 'closed';

  let openBudget = wantOpen ? cap : 0;
  if (f === 'all' && openList.length > 0 && closedList.length > 0) {
    openBudget = Math.max(1, Math.min(openList.length, Math.floor(cap * 0.6)));
  }
  const hasOverflow = wantOpen && openTotal > openBudget && openBudget > 0;
  const showOpenCount = hasOverflow ? Math.max(1, openBudget - 1) : Math.min(openList.length, openBudget);

  for (const r of openList.slice(0, showOpenCount)) {
    const flashed = Boolean(flashIds && r.id && flashIds.has(String(r.id)));
    const bg = flashed && p.hdrBg ? p.hdrBg : '';
    const sideStr = String(r.side || 'OPEN').toUpperCase();
    const sideCol = sideStr === 'YES' || sideStr === 'LONG' || sideStr === 'BUY' ? p.green : p.red;
    out.push({
      stat: `${bg}${renderOpenBadge(pulseOn, p, isLive)}`,
      mkt: `${bg}${String(r.market || r.symbol || 'mkt')}${bg ? p.reset : ''}`,
      side: `${sideCol}${sideStr}${p.reset}`,
      size: r.sizeLabel || (Number.isFinite(Number(r.sizeUsd)) ? `$${Number(r.sizeUsd).toFixed(1)}` : '-'),
      entry: Number.isFinite(Number(r.entryPrice)) ? Number(r.entryPrice).toFixed(3) : '-',
      pnl: `${formatOpenMtm(r.mtmUsd, p, digits)}${flashed ? ` ${p.amber}*${p.reset}` : ''}`,
      age: formatOrderAge(r.tsMs, nowMs),
    });
  }

  if (hasOverflow) {
    const hiddenCount = Math.max(1, openTotal - showOpenCount);
    const mtmSum = Number.isFinite(Number(totalOpenMtmUsd))
      ? Number(totalOpenMtmUsd)
      : openList.reduce((acc, r) => acc + (Number(r.mtmUsd) || 0), 0);
    out.push({
      stat: `${p.muted}──${p.reset}`, mkt: `${p.muted}+${hiddenCount} more OPEN · [o] filter · [z] zoom${p.reset}`,
      side: '', size: '', entry: `${p.muted}MTM${p.reset}`, pnl: formatOpenMtm(mtmSum, p, digits), age: '',
    });
  }

  const remaining = Math.max(0, cap - out.length);
  if (wantClosed && remaining > 0) {
    if (f === 'all' && out.length > 0 && remaining >= 2 && closedList.length > 0) {
      out.push({
        stat: `${p.muted}──${p.reset}`, mkt: `${p.muted}RECENT CLOSED (W:${wins} L:${losses} · WR ${wrPct}%)${p.reset}`,
        side: '', size: '', entry: '', pnl: '', age: '',
      });
    }
    for (const r of closedList.slice(0, Math.max(0, cap - out.length))) {
      const flashed = Boolean(flashIds && r.id && flashIds.has(String(r.id)));
      const bg = flashed && p.hdrBg ? p.hdrBg : '';
      out.push({
        stat: `${bg}${renderClosedBadge(r.pnlUsd, p)}`,
        mkt: `${bg}${String(r.market || r.symbol || 'mkt')}${bg ? p.reset : ''}`,
        side: `${p.muted}${String(r.side || 'CLOSE').toUpperCase()}${p.reset}`,
        size: r.sizeLabel || (Number.isFinite(Number(r.sizeUsd)) ? `$${Number(r.sizeUsd).toFixed(1)}` : '-'),
        entry: Number.isFinite(Number(r.entryPrice)) ? Number(r.entryPrice).toFixed(3) : '-',
        pnl: `${formatClosedPnl(r.pnlUsd, p, digits)}${flashed ? ` ${p.amber}*${p.reset}` : ''}`,
        age: formatOrderAge(r.tsMs, nowMs),
      });
    }
  }
  return { rows: out, openTotal, closedTotal: closedList.length, wins, losses, wrPct };
}
