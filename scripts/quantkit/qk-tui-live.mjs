/**
 * qk-tui-live.mjs — 1-Second Live Engine: mtime/size JSON Cache (last-good fallback),
 * Last-Change Rate Delta Tracker (daemon-restart safe), and Top Nasdaq Ticker Tape.
 */

import fs from 'node:fs';
import { boxRow, C } from './qk-tui-primitives.mjs';

const jsonCache = new Map();
const jsonlCountCache = new Map();
const jsonlTailCache = new Map();
const hfSummaryCache = new Map();

export function readJsonCached(filePath) {
  if (!filePath) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    jsonCache.delete(filePath);
    return null;
  }
  const prev = jsonCache.get(filePath);
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
    return prev.data;
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    jsonCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    return data;
  } catch {
    // Mid-write partial JSON: hold last-good value so the live board never flashes 0
    return prev ? prev.data : null;
  }
}

export function countJsonlClosedRoundTripsCached(filePath) {
  if (!filePath) return 0;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    jsonlCountCache.delete(filePath);
    return 0;
  }
  const prev = jsonlCountCache.get(filePath);
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
    return prev.count;
  }
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    let count = 0;
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        const ev = String(row.event || row.event_type || row.action || row.status || '').toUpperCase();
        const rawPnl = row.net_pnl_usd ?? row.pnl_usd;
        const hasFinitePnl =
          rawPnl !== null &&
          rawPnl !== undefined &&
          rawPnl !== '' &&
          typeof rawPnl !== 'boolean' &&
          Number.isFinite(Number(rawPnl));
        if (row.is_round_trip === true || ev.includes('CLOSE') || ev.includes('EXIT') || (ev !== 'OPEN' && hasFinitePnl)) {
          count += 1;
        }
      } catch {
        // skip malformed line
      }
    }
    jsonlCountCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, count });
    return count;
  } catch {
    return prev ? prev.count : 0;
  }
}

export function readJsonlTailCached(filePath, limit = 10) {
  if (!filePath) return [];
  const cap = Math.max(1, Number(limit) || 10);
  const cacheKey = `${filePath}::${cap}`;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    jsonlTailCache.delete(cacheKey);
    return [];
  }
  const prev = jsonlTailCache.get(cacheKey);
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
    return prev.rows;
  }
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    const rows = [];
    for (const line of lines.slice(-cap)) {
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
      } catch {
        // skip partial line
      }
    }
    jsonlTailCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
    return rows;
  } catch {
    return prev ? prev.rows : [];
  }
}

export function summarizeHfRecordsCached(filePath, tailLimit = 8) {
  const empty = { totalRecords: 0, closedRoundTrips: 0, emergencyUnwinds: 0, deltaAlerts: 0, cumNetPnlUsd: 0, maxResidual: 0, tail: [], equitySeries: [] };
  if (!filePath) return empty;
  const cap = Math.max(1, Number(tailLimit) || 8);
  const cacheKey = `${filePath}::${cap}`;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    hfSummaryCache.delete(cacheKey);
    return empty;
  }
  const prev = hfSummaryCache.get(cacheKey);
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
    return prev.summary;
  }
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    let totalRecords = 0;
    let closedRoundTrips = 0;
    let emergencyUnwinds = 0;
    let deltaAlerts = 0;
    let cumNetPnlUsd = 0;
    let maxResidual = 0;
    const tail = [];
    const equitySeries = [];
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        totalRecords += 1;
        const ev = String(row.action || row.event || row.event_type || row.status || '').toUpperCase();
        if (row.is_round_trip === true || ev.includes('CLOSE') || ev.includes('EXIT')) closedRoundTrips += 1;
        if (row.emergency_unwind === true) emergencyUnwinds += 1;
        if (row.delta_alert === true) deltaAlerts += 1;
        const rawPnl = row.net_pnl_usd ?? row.pnl_usd;
        if (rawPnl !== null && rawPnl !== undefined && rawPnl !== '' && typeof rawPnl !== 'boolean' && Number.isFinite(Number(rawPnl))) {
          cumNetPnlUsd += Number(rawPnl);
        }
        const rawEq = row.equity_usd;
        if (rawEq !== null && rawEq !== undefined && rawEq !== '' && typeof rawEq !== 'boolean' && Number.isFinite(Number(rawEq))) {
          if (equitySeries.length >= 40) equitySeries.shift();
          equitySeries.push(Number(rawEq));
        }
        const resid = Math.abs(Number(row.double_entry_residual) || 0);
        if (resid > maxResidual) maxResidual = resid;
        if (tail.length >= cap) tail.shift();
        tail.push(row);
      } catch {
        // skip partial line
      }
    }
    const summary = {
      totalRecords,
      closedRoundTrips,
      emergencyUnwinds,
      deltaAlerts,
      cumNetPnlUsd: Number(cumNetPnlUsd.toFixed(4)),
      maxResidual,
      tail,
      equitySeries,
    };
    hfSummaryCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
    return summary;
  } catch {
    return prev ? prev.summary : empty;
  }
}

export function createLiveTracker({ holdMs = 15_000, staleMs = 30_000, historyLen = 60 } = {}) {
  const counters = new Map();
  let lastMtm = null;
  let lastMtmDelta = 0;
  let lastMtmChangedAt = 0;
  let tickSeq = 0;
  const maxHist = Math.max(10, Number(historyLen) || 60);
  const series = { mtm: [], wsRate: [], bnRate: [], hfRate: [] };
  const seenOrders = new Map();
  const flashUntil = new Map();
  let ordersBootstrapped = false;
  const pushSample = (arr, val) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return;
    if (arr.length >= maxHist) arr.shift();
    arr.push(n);
  };
  const trackOrders = (polyDetail, hfDetail, ccDetail, nowMs) => {
    const next = new Map();
    for (const t of (Array.isArray(polyDetail?.blotter?.openTrades) ? polyDetail.blotter.openTrades : [])) {
      if (t?.id) next.set(String(t.id), 'OPEN');
    }
    for (const t of (Array.isArray(polyDetail?.blotter?.recentClosed) ? polyDetail.blotter.recentClosed : [])) {
      if (t?.id) next.set(String(t.id), `CLOSED:${t.pnlUsd ?? 0}`);
    }
    for (const [k] of Object.entries(hfDetail?.openPairs && typeof hfDetail.openPairs === 'object' ? hfDetail.openPairs : {})) {
      next.set(`hf:${k}`, 'OPEN');
    }
    for (const r of (Array.isArray(hfDetail?.records?.tail) ? hfDetail.records.tail : [])) {
      const k = r?.id || r?.trade_id || `${r?.symbol || 'p'}:${r?.ts_ms || r?.ts || ''}`;
      if (k) next.set(`hfr:${k}`, `${r?.action || 'REC'}:${r?.net_pnl_usd ?? r?.pnl_usd ?? 0}`);
    }
    for (const p of (Array.isArray(ccDetail?.positions) ? ccDetail.positions : [])) {
      if (p?.id) next.set(`cc:${p.id}`, 'OPEN');
    }
    if (ordersBootstrapped) {
      for (const [k, sig] of next) {
        if (seenOrders.get(k) !== sig) flashUntil.set(k, nowMs + 3000);
      }
    }
    ordersBootstrapped = true;
    seenOrders.clear();
    for (const [k, sig] of next) seenOrders.set(k, sig);
    const activeFlash = new Set();
    for (const [k, exp] of flashUntil) {
      if (exp >= nowMs) activeFlash.add(k);
      else flashUntil.delete(k);
    }
    return activeFlash;
  };

  function updateCounter(key, value, nowMs) {
    const v = Number(value) || 0;
    const prev = counters.get(key);
    if (!prev) {
      counters.set(key, { lastVal: v, lastChangeAt: nowMs, ratePerSec: 0 });
      return { ratePerSec: 0, fresh: false, dim: false };
    }
    if (v > prev.lastVal) {
      const dtSec = Math.max(1, (nowMs - prev.lastChangeAt) / 1000);
      const rate = (v - prev.lastVal) / dtSec;
      counters.set(key, { lastVal: v, lastChangeAt: nowMs, ratePerSec: rate });
      return { ratePerSec: rate, fresh: true, dim: false };
    }
    if (v < prev.lastVal) {
      // Daemon restarted -> reset baseline cleanly, never show negative rate
      counters.set(key, { lastVal: v, lastChangeAt: nowMs, ratePerSec: 0 });
      return { ratePerSec: 0, fresh: false, dim: false };
    }
    const age = nowMs - prev.lastChangeAt;
    if (age <= holdMs && prev.ratePerSec > 0) return { ratePerSec: prev.ratePerSec, fresh: true, dim: false };
    if (age <= staleMs && prev.ratePerSec > 0) return { ratePerSec: prev.ratePerSec, fresh: false, dim: true };
    return { ratePerSec: 0, fresh: false, dim: false };
  }

  return {
    sample({ polyDetail, hfDetail, ccDetail, nowMs = Date.now() }) {
      tickSeq += 1;
      const ws = updateCounter('ws', polyDetail?.wsMessages, nowMs);
      const bn = updateCounter('bn', polyDetail?.binanceTicks, nowMs);
      const qwen = updateCounter('qwen', polyDetail?.qwenCalibrations, nowMs);
      const hfCyc = updateCounter('hfCyc', hfDetail?.cycles, nowMs);

      const curMtm = Number(ccDetail?.openMtmUsd) || 0;
      if (lastMtm !== null && Math.abs(curMtm - lastMtm) >= 0.005) {
        lastMtmDelta = Number((curMtm - lastMtm).toFixed(2));
        lastMtmChangedAt = nowMs;
      }
      lastMtm = curMtm;
      const mtmDeltaActive = nowMs - lastMtmChangedAt <= staleMs ? lastMtmDelta : 0;
      pushSample(series.mtm, curMtm);
      pushSample(series.wsRate, ws.ratePerSec);
      pushSample(series.bnRate, bn.ratePerSec);
      pushSample(series.hfRate, hfCyc.ratePerSec);

      const pulseOn = Math.floor(nowMs / 1000) % 2 === 0;
      const flashIds = trackOrders(polyDetail, hfDetail, ccDetail, nowMs);
      return {
        tickSeq,
        pulseOn,
        pulse: pulseOn ? `${C.green}● LIVE 1s${C.reset}` : `${C.dim}${C.green}○ LIVE 1s${C.reset}`,
        flashIds,
        ws,
        bn,
        qwen,
        hfCyc,
        mtmDelta: mtmDeltaActive,
        series: {
          mtm: series.mtm.slice(),
          wsRate: series.wsRate.slice(),
          bnRate: series.bnRate.slice(),
          hfRate: series.hfRate.slice(),
        },
      };
    },
  };
}

export function formatRateBadge(metric, unit = '/s') {
  if (!metric || !metric.ratePerSec || metric.ratePerSec <= 0) return '';
  const rounded = metric.ratePerSec >= 10 ? Math.round(metric.ratePerSec) : Number(metric.ratePerSec.toFixed(1));
  const txt = `(+${rounded}${unit} ▲)`;
  return metric.dim ? `${C.dim}${txt}${C.reset}` : `${C.green}${txt}${C.reset}`;
}

export function formatMoneyDelta(delta) {
  if (!delta || Math.abs(delta) < 0.005) return '';
  return delta > 0
    ? `${C.green}(+$${delta.toFixed(2)} ▲)${C.reset}`
    : `${C.red}(-$${Math.abs(delta).toFixed(2)} ▼)${C.reset}`;
}

function fmtCompactNum(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

export function renderLiveTickerTape(state, { polyDetail, hfDetail, ccDetail, live } = {}, width) {
  const coins = Array.isArray(hfDetail?.coins) ? hfDetail.coins : [];
  const topCoins = coins.slice(0, width < 100 ? 2 : 3).map((c) => `${c.symbol} ${C.cyan}+${c.maxEdgeBps.toFixed(1)}${C.reset}`);
  const allOk = coins.length > 0 && coins.every((c) => c.binance && c.bybit && c.hyperliquid);
  const hfSeg = topCoins.length > 0
    ? `${topCoins.join(' ')}bps ${allOk ? `${C.green}[BN·BY·HL]${C.reset}` : `${C.yellow}[CHK]${C.reset}`}`
    : 'HF idle';
  const wsBadge = formatRateBadge(live?.ws);
  const polySeg = `POLY ${polyDetail?.trackedMarkets ?? 0}m·${polyDetail?.openTrades ?? 0}o WS ${fmtCompactNum(polyDetail?.wsMessages)}${wsBadge ? ` ${wsBadge}` : ''}`;
  const mtm = Number(ccDetail?.openMtmUsd ?? 0);
  const mtmColor = mtm >= 0 ? C.green : C.red;
  const mtmDelta = formatMoneyDelta(live?.mtmDelta);
  const ccSeg = `CC ${mtmColor}${mtm >= 0 ? '+' : '-'}$${Math.abs(mtm).toFixed(2)}${C.reset}${mtmDelta ? ` ${mtmDelta}` : ''}`;
  const online = (state.nodes || []).filter((n) => n.ageLevel !== 'CRITICAL').length;
  const total = Math.max(1, (state.nodes || []).length);
  const parts = [hfSeg, polySeg, ccSeg, `M1 ${online}/${total}`];
  return boxRow(`${C.bold}${C.cyan}LIVE TAPE ▸${C.reset} ${parts.join(' │ ')}`, width);
}
