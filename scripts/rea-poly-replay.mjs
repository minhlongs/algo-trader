#!/usr/bin/env node
/**
 * rea-poly-replay.mjs — Stage 1 REA Historical Walk-Forward Replay + 200-run Bernoulli Placebo Test for PolyKit.
 *
 * Fetches REAL resolved Polymarket markets (Gamma API + Data API v2 /v2/prices-history) and evaluates
 * BOTH Book A (Taker with 1% fee) and Book B (Strict-Cross Maker ONLY on fills where subsequent price <= limit - 0.01):
 *   1. `mo-money` REA (`crypto-candle-favorite-maker`): crypto Up/Down >= $0.50 late-window passive maker
 *   2. `barrier-vol-quant >= 0.50` hold-to-expiry vs zero-look-ahead `auto-tp-95c` (post-fill only)
 *   3. `CONTROL < 0.50` longshot (expected KILL)
 *   4. `RN1` REA (`sports-flb-passive-maker`): sports favorites in $0.60-$0.80 band
 *
 * Strict anti-overfit gates (Kongming REA standard):
 *   - Chronological 60% IS / 40% OOS split
 *   - Strict-Cross Maker fills ONLY when subsequent price <= limit - 0.01 (never prices unfilled maker bids)
 *   - Zero look-ahead in `auto-tp-95c` (checks >= 0.95 strictly AFTER the fill bar index)
 *   - 200-run Monte Carlo Bernoulli(entryPrice_i) null placebo (eliminates Jensen's inequality bias; null mean ~0%)
 *   - GO_STAGE_2 requires: OOS N >= 20, OOS t-stat >= 2.0, Placebo p <= 0.05, OOS ROI > 0%
 */

import fs from 'node:fs';
import path from 'node:path';

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const DATA_API_BASE = 'https://data-api.polymarket.com';
const PLACEBO_RUNS = 200;
const TAKER_FEE_RATE = 0.01;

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

/**
 * True null-hypothesis Monte Carlo placebo for binary prediction markets:
 * simulates independent Bernoulli(entryPrice_i) outcomes so null expected ROI = 0%
 * (eliminates Jensen's inequality distortion from shuffling outcomes across heterogeneous entry prices).
 */
function runBernoulliPlaceboTest(oosEvents, actualMeanRoi, seed = 42) {
  if (oosEvents.length < 10) return { runs: PLACEBO_RUNS, pValue: 1, placeboMeanRoi: 0 };
  const rng = mulberry32(seed);
  let geCount = 0;
  let sumMeans = 0;
  for (let run = 0; run < PLACEBO_RUNS; run++) {
    let pnlSum = 0;
    for (let i = 0; i < oosEvents.length; i++) {
      const e = oosEvents[i];
      const nullWon = rng() < e.entryPrice;
      pnlSum += nullWon ? (e.exitPrice / e.entryPrice - 1) : -1;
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

function evaluateStrategySlice(name, quotedTrades, makerOnly = true) {
  const sortedQuoted = [...quotedTrades].sort((a, b) => a.closedMs - b.closedMs);
  const executed = makerOnly ? sortedQuoted.filter((t) => t.strictCrossFilled) : sortedQuoted;
  const splitIdx = Math.floor(executed.length * 0.6);
  const isTrades = executed.slice(0, splitIdx);
  const oosTrades = executed.slice(splitIdx);

  const isStats = calcStats(isTrades.map((t) => t.pnl));
  const oosStats = calcStats(oosTrades.map((t) => t.pnl));
  const placebo = runBernoulliPlaceboTest(oosTrades, oosStats.meanRoi / 100, 42);
  const strictFillRate = sortedQuoted.length > 0
    ? Number((sortedQuoted.filter((t) => t.strictCrossFilled).length / sortedQuoted.length).toFixed(3))
    : 0;

  let verdict = 'INSUFFICIENT_SAMPLE';
  if (oosStats.n >= 20) {
    verdict = oosStats.tStat >= 2.0 && oosStats.meanRoi > 0 && placebo.pValue <= 0.05
      ? 'GO_STAGE_2'
      : 'KILL_STAGE_1';
  }
  return {
    name,
    quotedN: sortedQuoted.length,
    filledN: executed.length,
    strictFillRate,
    inSample: isStats,
    outOfSample: oosStats,
    placebo,
    verdict,
  };
}

async function main() {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;

  const rawMarkets = await fetchResolvedMarkets(1600);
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

  // Balance crypto + sports sampling so RN1 sports FLB reaches OOS N >= 30
  const cryptoCands = candidates.filter((c) => c.cat !== 'sports').slice(0, 140);
  const sportsCands = candidates.filter((c) => c.cat === 'sports').slice(0, 220);
  const limited = [...cryptoCands, ...sportsCands];
  const histories = new Map();
  for (let i = 0; i < limited.length; i += 10) {
    const chunk = limited.slice(i, i + 10);
    const res = await Promise.all(chunk.map(async (c) => [c.id, await fetchPriceHistory(c.yesToken)]));
    for (const [id, h] of res) if (h.length >= 4) histories.set(id, h);
  }

  const moMoneyMaker = [];
  const moMoneyTaker = [];
  const barrierFavHoldMaker = [];
  const barrierFavTp95Maker = [];
  const barrierLongshotTaker = [];
  const rn1SportsFlbMaker = [];

  for (const c of limited) {
    const hist = histories.get(c.id);
    if (!hist || hist.length < 4) continue;
    const obsIdx = Math.max(1, Math.floor(hist.length * 0.72));
    const obs = hist[obsIdx];
    const post = hist.slice(obsIdx + 1);
    if (post.length === 0) continue;

    const favIsYes = obs.p >= 0.50;
    const favPrice = favIsYes ? obs.p : 1 - obs.p;
    const favWon = favIsYes ? c.yesWon : !c.yesWon;
    const postFavPrices = post.map((pt) => (favIsYes ? pt.p : 1 - pt.p));
    const limitFav = Math.max(0.50, Math.round((favPrice - 0.01) * 100) / 100);
    // Strict-cross fill index: first bar AFTER quote where price <= limitFav - 0.01
    const fillIdx = postFavPrices.findIndex((p) => p <= limitFav - 0.01 + 1e-9);
    const strictFilledFav = fillIdx >= 0;
    // Zero look-ahead TP95: only inspect bars strictly AFTER fillIdx
    const postFillPrices = strictFilledFav ? postFavPrices.slice(fillIdx + 1) : [];
    const hitTp95AfterFill = postFillPrices.some((p) => p >= 0.95);

    if (c.cat === 'crypto_candle' && favPrice >= 0.50 && favPrice <= 0.92) {
      moMoneyMaker.push({
        closedMs: c.closedMs,
        entryPrice: limitFav,
        exitPrice: 1,
        won: favWon,
        pnl: favWon ? (1 / limitFav - 1) : -1,
        strictCrossFilled: strictFilledFav,
      });
      const takerEntry = Math.min(0.995, favPrice * (1 + TAKER_FEE_RATE));
      moMoneyTaker.push({
        closedMs: c.closedMs,
        entryPrice: takerEntry,
        exitPrice: 1,
        won: favWon,
        pnl: favWon ? (1 / takerEntry - 1) : -1,
        strictCrossFilled: true,
      });
    }

    if ((c.cat === 'crypto_barrier' || c.cat === 'crypto_candle') && favPrice >= 0.50 && favPrice <= 0.90) {
      barrierFavHoldMaker.push({
        closedMs: c.closedMs,
        entryPrice: limitFav,
        exitPrice: 1,
        won: favWon,
        pnl: favWon ? (1 / limitFav - 1) : -1,
        strictCrossFilled: strictFilledFav,
      });
      const exitP = hitTp95AfterFill ? 0.95 : (favWon ? 1 : 0);
      barrierFavTp95Maker.push({
        closedMs: c.closedMs,
        entryPrice: limitFav,
        exitPrice: hitTp95AfterFill ? 0.95 : 1,
        won: hitTp95AfterFill || favWon,
        pnl: exitP > 0 ? (exitP / limitFav - 1) : -1,
        strictCrossFilled: strictFilledFav,
      });

      const lsEntry = Math.min(0.995, Math.max(0.02, (1 - favPrice) * (1 + TAKER_FEE_RATE)));
      const lsWon = !favWon;
      barrierLongshotTaker.push({
        closedMs: c.closedMs,
        entryPrice: lsEntry,
        exitPrice: 1,
        won: lsWon,
        pnl: lsWon ? (1 / lsEntry - 1) : -1,
        strictCrossFilled: true,
      });
    }

    if (c.cat === 'sports' && favPrice >= 0.60 && favPrice <= 0.80) {
      const entry = Math.max(0.60, limitFav);
      const sportFillIdx = postFavPrices.findIndex((p) => p <= entry - 0.01 + 1e-9);
      rn1SportsFlbMaker.push({
        closedMs: c.closedMs,
        entryPrice: entry,
        exitPrice: 1,
        won: favWon,
        pnl: favWon ? (1 / entry - 1) : -1,
        strictCrossFilled: sportFillIdx >= 0,
      });
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    source: 'Polymarket Public Gamma + Data API v2 /v2/prices-history (REAL resolved markets; strict-cross maker & Bernoulli null placebo)',
    fetchedResolvedMarkets: rawMarkets.length,
    matchedCandidates: candidates.length,
    historiesFetched: histories.size,
    strategies: [
      evaluateStrategySlice('mo-money Book B (Strict-Cross Maker >=0.50)', moMoneyMaker, true),
      evaluateStrategySlice('mo-money Book A (Taker 1% fee >=0.50)', moMoneyTaker, false),
      evaluateStrategySlice('barrier-vol-quant Book B (Strict-Cross Maker >=0.50 hold)', barrierFavHoldMaker, true),
      evaluateStrategySlice('barrier-vol-quant Book B (Strict-Cross Maker >=0.50 post-fill TP95)', barrierFavTp95Maker, true),
      evaluateStrategySlice('CONTROL Book A (sub-0.50 longshot Taker — expected KILL)', barrierLongshotTaker, false),
      evaluateStrategySlice('RN1 Book B (sports-flb Strict-Cross Maker 0.60-0.80)', rn1SportsFlbMaker, true),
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
