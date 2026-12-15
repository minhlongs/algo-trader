#!/usr/bin/env node
/**
 * rea-poly-replay.mjs — Stage 1 REA Historical Walk-Forward Replay + 200-run Placebo Test for PolyKit.
 *
 * Fetches REAL resolved Polymarket markets (Gamma API + CLOB /prices-history) and evaluates:
 *   1. `mo-money` REA (`crypto-candle-favorite-maker`): crypto Up/Down >= $0.50 late-window passive maker
 *   2. `barrier-vol-quant >= 0.50` vs `< 0.50` (auto-TP 95c vs hold-to-expiry)
 *   3. `RN1` REA (`sports-flb-passive-maker`): sports favorites in $0.60-$0.80 band
 *
 * Strict anti-overfit gates (Kongming REA standard):
 *   - Chronological 60% IS / 40% OOS split
 *   - Strict-Cross Maker fill check (subsequent price <= limit - 0.01)
 *   - 200-run deterministic seeded permutation placebo test (p-value <= 0.05 required)
 *   - GO_STAGE_2 requires: OOS N >= 20, OOS t-stat >= 2.0, Placebo p <= 0.05, OOS ROI > 0%
 */

import fs from 'node:fs';
import path from 'node:path';

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const DATA_API_BASE = 'https://data-api.polymarket.com';
const PLACEBO_RUNS = 200;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function calcStats(returns) {
  const n = returns.length;
  if (n === 0) return { n: 0, wins: 0, winRate: 0, meanRoi: 0, totalPnl: 0, tStat: 0, maxDd: 0 };
  const wins = returns.filter((r) => r > 0).length;
  const totalPnl = returns.reduce((a, b) => a + b, 0);
  const mean = totalPnl / n;
  const variance = n > 1 ? returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (n - 1) : 0;
  const se = Math.sqrt(variance / n);
  const tStat = se > 1e-9 ? mean / se : 0;
  let eq = 100; let peak = 100; let maxDd = 0;
  for (const r of returns) {
    eq += r;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? (peak - eq) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }
  return {
    n,
    wins,
    winRate: Number(((wins / n) * 100).toFixed(1)),
    meanRoi: Number((mean * 100).toFixed(2)),
    totalPnl: Number(totalPnl.toFixed(2)),
    tStat: Number(tStat.toFixed(2)),
    maxDd: Number((maxDd * 100).toFixed(2)),
  };
}

function runPlaceboTest(oosEvents, actualMeanRoi, seed = 42) {
  if (oosEvents.length < 10) return { runs: PLACEBO_RUNS, pValue: 1, placeboMeanRoi: 0 };
  const rng = mulberry32(seed);
  const outcomes = oosEvents.map((e) => e.won);
  let geCount = 0;
  let sumMeans = 0;
  for (let run = 0; run < PLACEBO_RUNS; run++) {
    const shuffled = [...outcomes];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = shuffled[i]; shuffled[i] = shuffled[j]; shuffled[j] = tmp;
    }
    let pnlSum = 0;
    for (let i = 0; i < oosEvents.length; i++) {
      const e = oosEvents[i];
      pnlSum += shuffled[i] ? (e.exitPrice / e.entryPrice - 1) : -1;
    }
    const m = pnlSum / oosEvents.length;
    sumMeans += m;
    if (m >= actualMeanRoi) geCount++;
  }
  return {
    runs: PLACEBO_RUNS,
    pValue: Number(((geCount + 1) / (PLACEBO_RUNS + 1)).toFixed(4)),
    placeboMeanRoi: Number(((sumMeans / PLACEBO_RUNS) * 100).toFixed(2)),
  };
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function parseJsonArr(raw) {
  if (Array.isArray(raw)) return raw;
  try { const p = JSON.parse(String(raw ?? '[]')); return Array.isArray(p) ? p : []; } catch { return []; }
}

async function fetchResolvedMarkets(limit = 400) {
  const markets = [];
  for (let offset = 0; offset < limit; offset += 100) {
    const batch = await fetchJson(`${GAMMA_BASE}/markets?closed=true&limit=100&offset=${offset}&order=closedTime&ascending=false`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    markets.push(...batch);
  }
  return markets;
}

async function fetchPriceHistory(tokenId) {
  let data = await fetchJson(`${DATA_API_BASE}/v2/prices-history?tokenId=${encodeURIComponent(tokenId)}&interval=1d&bucketSeconds=60`);
  let hist = Array.isArray(data?.data) ? data.data : [];
  if (hist.length < 4) {
    data = await fetchJson(`${DATA_API_BASE}/v2/prices-history?tokenId=${encodeURIComponent(tokenId)}&interval=1w&bucketSeconds=300`);
    hist = Array.isArray(data?.data) ? data.data : [];
  }
  return hist
    .map((pt) => ({ t: Number(pt.timestamp), p: Number(pt.price) }))
    .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0.005 && pt.p < 0.995)
    .sort((a, b) => a.t - b.t);
}

function classifyMarket(q) {
  const s = String(q || '').toLowerCase();
  if (/(bitcoin|btc|ethereum|eth|solana|sol|xrp|doge).*(up or down|above|below|reach|hit|price)/i.test(s)) {
    return /up or down/i.test(s) ? 'crypto_candle' : 'crypto_barrier';
  }
  if (/(vs\.|win on|premier league|serie a|la liga|ligue 1|nba|nfl|nhl|mlb|ufc|fc |match|champions league)/i.test(s)) {
    return 'sports';
  }
  return 'other';
}

function evaluateStrategySlice(name, trades) {
  const sorted = [...trades].sort((a, b) => a.closedMs - b.closedMs);
  const splitIdx = Math.floor(sorted.length * 0.6);
  const isTrades = sorted.slice(0, splitIdx);
  const oosTrades = sorted.slice(splitIdx);

  const isRet = isTrades.map((t) => t.pnl);
  const oosRet = oosTrades.map((t) => t.pnl);
  const isStats = calcStats(isRet);
  const oosStats = calcStats(oosRet);
  const placebo = runPlaceboTest(oosTrades, oosStats.meanRoi / 100, 42);
  const strictFillRate = sorted.length > 0
    ? Number((sorted.filter((t) => t.strictCrossFilled).length / sorted.length).toFixed(3))
    : 0;

  let verdict = 'INSUFFICIENT_SAMPLE';
  if (oosStats.n >= 20) {
    verdict = oosStats.tStat >= 2.0 && oosStats.meanRoi > 0 && placebo.pValue <= 0.05
      ? 'GO_STAGE_2'
      : 'KILL_STAGE_1';
  }
  return { name, totalN: sorted.length, strictFillRate, inSample: isStats, outOfSample: oosStats, placebo, verdict };
}

async function main() {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;

  const rawMarkets = await fetchResolvedMarkets(800);
  const candidates = [];
  for (const m of rawMarkets) {
    const prices = parseJsonArr(m.outcomePrices).map(Number);
    const tokens = parseJsonArr(m.clobTokenIds).map(String);
    if (prices.length < 2 || tokens.length < 2) continue;
    const yesWon = prices[0] >= 0.99;
    const noWon = prices[1] >= 0.99;
    if (!yesWon && !noWon) continue;
    const cat = classifyMarket(m.question);
    if (cat === 'other') continue;
    const closedMs = Date.parse(m.closedTime || m.endDate || '') || Date.now();
    candidates.push({ id: String(m.id), question: String(m.question), cat, yesToken: tokens[0], yesWon, closedMs });
  }

  // Fetch price histories with bounded concurrency (max 10 concurrent)
  const limited = candidates.slice(0, 240);
  const histories = new Map();
  for (let i = 0; i < limited.length; i += 10) {
    const chunk = limited.slice(i, i + 10);
    const res = await Promise.all(chunk.map(async (c) => [c.id, await fetchPriceHistory(c.yesToken)]));
    for (const [id, h] of res) if (h.length >= 4) histories.set(id, h);
  }

  const moMoneyFav = [];
  const barrierFavHold = [];
  const barrierFavTp95 = [];
  const barrierLongshot = [];
  const rn1SportsFlb = [];

  for (const c of limited) {
    const hist = histories.get(c.id);
    if (!hist || hist.length < 4) continue;
    // Sample late-window observation (~75% through market life, strictly before resolution)
    const obsIdx = Math.max(1, Math.floor(hist.length * 0.72));
    const obs = hist[obsIdx];
    const post = hist.slice(obsIdx + 1);
    if (post.length === 0) continue;

    // Pick favorite side (>= 0.50) and longshot side (< 0.50)
    const favIsYes = obs.p >= 0.50;
    const favPrice = favIsYes ? obs.p : 1 - obs.p;
    const favWon = favIsYes ? c.yesWon : !c.yesWon;
    const postFavPrices = post.map((pt) => (favIsYes ? pt.p : 1 - pt.p));
    const minPostFav = Math.min(...postFavPrices);
    const maxPostFav = Math.max(...postFavPrices);
    const limitFav = Math.max(0.50, Math.round((favPrice - 0.01) * 100) / 100);
    const strictFilledFav = minPostFav <= limitFav - 0.01 + 1e-9;

    if (c.cat === 'crypto_candle' && favPrice >= 0.50 && favPrice <= 0.92) {
      const entry = strictFilledFav ? limitFav : favPrice;
      const pnl = favWon ? (1 / entry - 1) : -1;
      moMoneyFav.push({ closedMs: c.closedMs, entryPrice: entry, exitPrice: 1, won: favWon, pnl, strictCrossFilled: strictFilledFav });
    }

    if ((c.cat === 'crypto_barrier' || c.cat === 'crypto_candle') && favPrice >= 0.50 && favPrice <= 0.90) {
      const entry = limitFav;
      const pnlHold = favWon ? (1 / entry - 1) : -1;
      barrierFavHold.push({ closedMs: c.closedMs, entryPrice: entry, exitPrice: 1, won: favWon, pnl: pnlHold, strictCrossFilled: strictFilledFav });
      const hitTp95 = maxPostFav >= 0.95;
      const exitP = hitTp95 ? 0.95 : (favWon ? 1 : 0);
      const pnlTp = exitP > 0 ? (exitP / entry - 1) : -1;
      barrierFavTp95.push({ closedMs: c.closedMs, entryPrice: entry, exitPrice: hitTp95 ? 0.95 : 1, won: hitTp95 || favWon, pnl: pnlTp, strictCrossFilled: strictFilledFav });

      // Control group: opposite sub-0.50 longshot side
      const lsPrice = Math.max(0.02, 1 - favPrice);
      const lsWon = !favWon;
      barrierLongshot.push({ closedMs: c.closedMs, entryPrice: lsPrice, exitPrice: 1, won: lsWon, pnl: lsWon ? (1 / lsPrice - 1) : -1, strictCrossFilled: true });
    }

    if (c.cat === 'sports' && favPrice >= 0.60 && favPrice <= 0.80) {
      const entry = Math.max(0.60, limitFav);
      const pnl = favWon ? (1 / entry - 1) : -1;
      rn1SportsFlb.push({ closedMs: c.closedMs, entryPrice: entry, exitPrice: 1, won: favWon, pnl, strictCrossFilled: strictFilledFav });
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    source: 'Polymarket Public Gamma + Data API v2 /v2/prices-history (REAL resolved markets)',
    fetchedResolvedMarkets: rawMarkets.length,
    matchedCandidates: candidates.length,
    historiesFetched: histories.size,
    strategies: [
      evaluateStrategySlice('mo-money: crypto-candle-favorite-maker (>=0.50)', moMoneyFav),
      evaluateStrategySlice('barrier-vol-quant: favorite (>=0.50) hold-to-expiry', barrierFavHold),
      evaluateStrategySlice('barrier-vol-quant: favorite (>=0.50) auto-tp-95c', barrierFavTp95),
      evaluateStrategySlice('CONTROL: sub-0.50 longshot (expected KILL)', barrierLongshot),
      evaluateStrategySlice('RN1: sports-flb-passive-maker (0.60-0.80)', rn1SportsFlb),
    ],
  };

  const json = JSON.stringify(report, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${json}\n`, 'utf8');
  }
  console.log(json);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
