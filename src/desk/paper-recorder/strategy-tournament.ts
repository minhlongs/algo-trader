/**
 * PolyKit v2 — Evolutionary Multi-Strategy Bandit Tournament & Fast MTM/CLV Pruner.
 *
 * Implements the Western prediction-market desk loop:
 *   1. Seed 5 distinct Strategy Archetypes (Arms) in `poly_strategies`.
 *   2. Mark open positions (active + shadow) against live CLOB `bestBid`/`mid`
 *      orderbooks every cycle to compute Mark-to-Market (`mtm_pnl`) and Closing
 *      Line Value (`clv_bps`) in hours instead of waiting weeks for resolution.
 *   3. Detect early Take-Profit / Stop-Loss alerts & execute live-bid early exits.
 *   4. Recompute Beta-posterior bandit capital weights (`0.50x..1.35x` Quarter-Kelly),
 *      automatically PRUNE bleeding arms into `$0` shadow-only mode, and RE-PROMOTE
 *      mutated arms that prove `>=3` positive-CLV shadow trades (`autoresearch` ratchet).
 */

import * as fs from 'fs';
import * as path from 'path';

export const CALIBRATION_HOLD_STRATEGY = 'calibration-hold';
export const CALIBRATION_HOLD_MAX_USD = 15;

/**
 * Hold-to-resolution calibration sleeve (`<=24h` expiry, `<=$15` stake):
 * skips early MTM stop-loss & rotation so trades settle cleanly to 0/1 for ALPHA-07 Brier calibration.
 */
export function isCalibrationHoldPosition(t: { strategy?: string | null; size_usd?: number | null }): boolean {
  return (
    String(t.strategy || '').trim().toLowerCase() === CALIBRATION_HOLD_STRATEGY &&
    Number(t.size_usd ?? 0) > 0 &&
    Number(t.size_usd ?? 0) <= CALIBRATION_HOLD_MAX_USD
  );
}
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { isBarrierOwnedTrade } from './poly-barrier-vol-anchor';
import { detectInvertedExitAnomaly } from './poly-side-price-parity';
import {
  computeBestBid,
  computeOrderbookVwap,
  type ClobMarketMeta,
  type RawBookLevel,
} from './poly-desk-inspector';
import {
  resolveOpenPaperTrades,
  type MarketResolutionFetcher,
  type ResolutionReport,
} from './resolution-tracker';
import type { PaperTradeRow, SqlitePaperStore, StrategyArmRow } from './sqlite-paper-store';

export const DEFAULT_STRATEGY_ARMS: Array<{ name: string; ruleDirective: string }> = [
  {
    name: 'catalyst-news-lag',
    ruleDirective:
      'Breaking primary-source catalyst (<24h) not yet reflected in CLOB effPrice; require >=6% net edge and verified factual event.',
  },
  {
    name: 'barrier-vol-quant',
    ruleDirective:
      'First-passage barrier touch probability from 1m/1h realized volatility (Binance/Coinbase klines) diverging >=6% from CLOB effPrice.',
  },
  {
    name: 'endgame-bond',
    ruleDirective:
      'High-probability (0.80..0.94) contract expiring <=7d with LOW UMA risk and structural resolution lock.',
  },
  {
    name: 'overreaction-fade',
    ruleDirective:
      'Mean-reversion fade of >=12% 24h retail panic spike where primary sources show procedural bottleneck or exaggerated headline.',
  },
  {
    name: 'macro-consensus-arb',
    ruleDirective:
      'Institutional consensus (Reuters economist poll, central-bank calendar, legislative whip count) diverging >=7% from retail Polymarket odds.',
  },
  {
    name: 'negrisk-structural-arb',
    ruleDirective:
      'NegRisk overround fade (sumYes>=1.045 -> BUY NO hype leg) or intra-event strike/calendar monotonicity inversion (>=5% net edge, <=60d).',
  },
  {
    name: 'smart-money-flow',
    ruleDirective:
      'Top-leaderboard binary Yes/No consensus (>=$2.5k net, age<=72h) inside [-350, +250] bps alpha-decay window verified by L2 OBI/tape flow.',
  },
  {
    name: 'cross-venue-price-transfer',
    ruleDirective:
      'Non-candle L2 microprice transfer & structural parity from Kalshi/Deribit/CEX into Polymarket with fail-closed resolution equivalence, basis buffer, and 0%-fee Maker-first toxicity control.',
  },
  {
    name: 'calibration-hold',
    ruleDirective:
      'Hold-to-resolution calibration sleeve (<=$15 stake, <=72h expiry, LOW UMA, --prob required): skips early TP/SL/rotation to accumulate genuine 0/1 binary resolutions for ALPHA-07 Brier calibration.',
  },
];

export interface ExitAlert {
  tradeId: string;
  marketId: string;
  strategy: string;
  mode: 'active' | 'shadow';
  side: 'YES' | 'NO';
  entryPrice: number;
  liqPrice: number;
  mtmPnl: number;
  clvBps: number;
  signal: 'TAKE_PROFIT' | 'AUTO_EXITED_TP' | 'STOP_LOSS_WARNING' | 'CAPITAL_ROTATION';
  note: string;
}

export interface StrategyLeaderboardEntry {
  name: string;
  status: 'active' | 'pruned';
  kellyMultiplier: number;
  generation: number;
  alpha: number;
  beta: number;
  activeTrades: number;
  evaluatedTrades: number;
  shadowGenTrades: number;
  combinedPnl: number;
  shadowGenPnl: number;
  avgClvBps: number | null;
  shadowGenAvgClvBps: number | null;
  brierScore: number | null;
  brierSkill: number | null;
  pruneReason: string | null;
  ruleDirective: string;
  transition: 'PRUNED_NOW' | 'PROMOTED_NOW' | null;
}

export interface TournamentTickReport {
  timestamp: string;
  resolution: ResolutionReport;
  mtmMarked: number;
  autoExited: number;
  exitAlerts: ExitAlert[];
  leaderboard: StrategyLeaderboardEntry[];
}

export interface TournamentOptions {
  now?: number;
  autoExit?: boolean;
  pruneMinTrades?: number;
  pruneMaxLossUsd?: number;
  pruneMinClvBps?: number;
  promoteShadowTrades?: number;
  promoteMinClvBps?: number;
  resolutionFetcher?: MarketResolutionFetcher;
  clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
  clobBookFetcher?: (tokenId: string) => Promise<{ bids?: RawBookLevel[]; asks?: RawBookLevel[] } | null>;
}

const defaultClobMarketFetcher = async (conditionId: string): Promise<ClobMarketMeta | null> => {
  try {
    const resp = await fetch(`https://clob.polymarket.com/markets/${encodeURIComponent(conditionId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    return resp.ok ? ((await resp.json()) as ClobMarketMeta) : null;
  } catch {
    return null;
  }
};

const defaultClobBookFetcher = async (tokenId: string) => {
  try {
    const resp = await fetch(`https://clob.polymarket.com/book?token_id=${encodeURIComponent(tokenId)}`, {
      headers: { 'User-Agent': 'algo-trader/3.1' },
      signal: AbortSignal.timeout(8_000),
    });
    return resp.ok ? ((await resp.json()) as { bids?: RawBookLevel[]; asks?: RawBookLevel[] }) : null;
  } catch {
    return null;
  }
};

export function ensureTournamentStrategies(store: SqlitePaperStore, nowMs = Date.now()): StrategyArmRow[] {
  store.seedStrategies(DEFAULT_STRATEGY_ARMS, nowMs);
  return store.listStrategies();
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Recompute Bandit leaderboard & execute fast prune / shadow promotion transitions. */
export function evaluateStrategyTournament(
  store: SqlitePaperStore,
  opts: Pick<
    TournamentOptions,
    'now' | 'pruneMinTrades' | 'pruneMaxLossUsd' | 'pruneMinClvBps' | 'promoteShadowTrades' | 'promoteMinClvBps'
  > = {},
): StrategyLeaderboardEntry[] {
  const now = opts.now ?? Date.now();
  const pruneMinTrades = opts.pruneMinTrades ?? 4;
  const pruneMaxLossUsd = opts.pruneMaxLossUsd ?? 35;
  const pruneMinClvBps = opts.pruneMinClvBps ?? -350;
  const promoteShadowTrades = opts.promoteShadowTrades ?? 3;
  const promoteMinClvBps = opts.promoteMinClvBps ?? 250;

  const arms = ensureTournamentStrategies(store, now);
  const allTrades = store.list({ mode: 'all', limit: 5_000 });

  const out: StrategyLeaderboardEntry[] = [];
  for (const arm of arms) {
    const armTrades = allTrades.filter((t) => t.strategy.toLowerCase() === arm.name.toLowerCase());
    const allActiveRows = armTrades.filter((t) => (t.mode ?? 'active') === 'active');
    const activeRows =
      arm.generation >= 2
        ? allActiveRows.filter((t) => t.created_at >= arm.updated_at)
        : allActiveRows;
    const shadowGenRows = armTrades.filter(
      (t) => t.mode === 'shadow' && t.created_at >= arm.updated_at,
    );

    const evaluatedActive = activeRows.filter(
      (t) => t.status === 'closed' || t.clv_bps !== null || t.mtm_pnl !== null,
    );

    let combinedPnl = 0;
    const clvs: number[] = [];
    let posCount = 0;
    let negCount = 0;
    let armBrierSum = 0;
    let mktBrierSum = 0;
    let brierN = 0;

    for (const t of evaluatedActive) {
      const tradePnl = t.status === 'closed' ? (t.pnl ?? 0) : (t.mtm_pnl ?? 0);
      combinedPnl += tradePnl;
      if (typeof t.clv_bps === 'number' && Number.isFinite(t.clv_bps)) {
        clvs.push(t.clv_bps);
      }
      if (tradePnl > 0.25 || (t.status === 'open' && (t.clv_bps ?? 0) >= 150)) posCount++;
      else if (tradePnl < -0.25 || (t.status === 'open' && (t.clv_bps ?? 0) <= -150)) negCount++;

      if (
        t.status === 'closed' &&
        (t.resolved_outcome === 'YES' || t.resolved_outcome === 'NO') &&
        typeof t.est_prob === 'number' &&
        t.est_prob > 0 &&
        t.est_prob < 1
      ) {
        const y = t.resolved_outcome === 'YES' ? 1 : 0;
        const mktYes = t.side === 'YES' ? t.entry_price : 1 - t.entry_price;
        armBrierSum += (t.est_prob - y) ** 2;
        mktBrierSum += (mktYes - y) ** 2;
        brierN++;
      }
    }

    const avgClvBps =
      clvs.length > 0 ? Math.round(clvs.reduce((a, b) => a + b, 0) / clvs.length) : null;
    const brierScore = brierN > 0 ? round4(armBrierSum / brierN) : null;
    const brierSkill =
      brierN >= 3 && mktBrierSum > 1e-6 ? round4(1 - armBrierSum / mktBrierSum) : null;

    // Evaluate post-mutation shadow trades for potential resurrection
    const evalShadow = shadowGenRows.filter(
      (t) => t.status === 'closed' || t.clv_bps !== null || t.mtm_pnl !== null,
    );
    const shadowClvs = evalShadow
      .map((t) => t.clv_bps)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const shadowGenAvgClvBps =
      shadowClvs.length > 0
        ? Math.round(shadowClvs.reduce((a, b) => a + b, 0) / shadowClvs.length)
        : null;
    const shadowGenPnl = round2(
      evalShadow.reduce((acc, t) => acc + (t.status === 'closed' ? (t.pnl ?? 0) : (t.mtm_pnl ?? 0)), 0),
    );

    const alpha = round2(2 + posCount);
    const beta = round2(2 + negCount);
    const posteriorWin = alpha / (alpha + beta);
    const baseMult = round2(Math.min(1.35, Math.max(0.5, 0.5 + 1.4 * (posteriorWin - 0.35))));
    const repeatOffender = arm.generation >= 3;
    const probationMult = repeatOffender ? 0.45 : 0.6;
    const computedMult =
      arm.generation >= 2 && evaluatedActive.length === 0
        ? probationMult
        : arm.generation >= 2 && evaluatedActive.length < pruneMinTrades
          ? Math.min(probationMult, baseMult)
          : baseMult;

    let status = arm.status;
    let kellyMultiplier = status === 'active' ? computedMult : 0;
    let pruneReason = arm.prune_reason;
    let transition: StrategyLeaderboardEntry['transition'] = null;
    let updatedTimestamp: number | undefined;

    if (status === 'active' && evaluatedActive.length >= pruneMinTrades) {
      const reasons: string[] = [];
      if (combinedPnl <= -Math.abs(pruneMaxLossUsd)) {
        reasons.push(`combinedPnL $${combinedPnl.toFixed(2)} <= -$${pruneMaxLossUsd}`);
      }
      if (avgClvBps !== null && avgClvBps <= pruneMinClvBps) {
        reasons.push(`avgCLV ${avgClvBps}bps <= ${pruneMinClvBps}bps`);
      }
      if (brierSkill !== null && brierSkill < -0.05) {
        reasons.push(`brierSkill ${brierSkill.toFixed(3)} < -0.05`);
      }
      if (reasons.length > 0) {
        status = 'pruned';
        kellyMultiplier = 0;
        pruneReason = reasons.join('; ');
        transition = 'PRUNED_NOW';
        updatedTimestamp = now;
      }
    } else if (status === 'pruned' && arm.generation >= 2) {
      const reqShadowTrades = repeatOffender ? Math.max(promoteShadowTrades, 5) : promoteShadowTrades;
      const reqShadowClvBps = repeatOffender ? Math.max(promoteMinClvBps, 350) : promoteMinClvBps;
      if (
        evalShadow.length >= reqShadowTrades &&
        shadowClvs.length >= reqShadowTrades &&
        shadowGenAvgClvBps !== null &&
        shadowGenAvgClvBps >= reqShadowClvBps &&
        shadowGenPnl > 0
      ) {
        status = 'active';
        kellyMultiplier = probationMult;
        pruneReason = null;
        transition = 'PROMOTED_NOW';
        updatedTimestamp = now;
      }
    }

    store.updateStrategyBandit(arm.name, {
      status,
      kellyMultiplier,
      alpha,
      beta,
      pruneReason,
      updatedAt: updatedTimestamp,
    });

    out.push({
      name: arm.name,
      status,
      kellyMultiplier,
      generation: arm.generation,
      alpha,
      beta,
      activeTrades: activeRows.length,
      evaluatedTrades: evaluatedActive.length,
      shadowGenTrades: evalShadow.length,
      combinedPnl: round2(combinedPnl),
      shadowGenPnl,
      avgClvBps,
      shadowGenAvgClvBps,
      brierScore,
      brierSkill,
      pruneReason,
      ruleDirective: arm.rule_directive,
      transition,
    });
  }

  return out.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return b.kellyMultiplier - a.kellyMultiplier || b.combinedPnl - a.combinedPnl;
  });
}

/** Run full 10-minute MTM/CLV mark-to-book + optional >=95c TP harvest + Bandit prune/reweight. */
export async function runTournamentTick(
  store: SqlitePaperStore,
  opts: TournamentOptions = {},
): Promise<TournamentTickReport> {
  const now = opts.now ?? Date.now();
  ensureTournamentStrategies(store, now);

  const resolution = await resolveOpenPaperTrades(store, {
    fetcher: opts.resolutionFetcher,
    now,
  });

  const openTrades = store.list({ status: 'open', mode: 'all', limit: 500 });
  const saturatedThemes = new Set(
    store.scorecard(now).saturatedThemes.map((s) => s.toLowerCase()),
  );
  const fetchMarket = opts.clobMarketFetcher ?? defaultClobMarketFetcher;
  const fetchBook = opts.clobBookFetcher ?? defaultClobBookFetcher;

  const uniqueMarkets = Array.from(new Set(openTrades.map((t) => t.market_id)));
  const bookCache = new Map<
    string,
    {
      question: string;
      yesBid: number | null;
      yesAsk: number | null;
      noBid: number | null;
      noAsk: number | null;
    }
  >();

  await Promise.allSettled(
    uniqueMarkets.map(async (cid) => {
      const meta = await fetchMarket(cid);
      if (!meta || !meta.tokens) return;
      const yesTok = meta.tokens.find((t) => t.outcome.trim().toLowerCase() === 'yes');
      const noTok = meta.tokens.find((t) => t.outcome.trim().toLowerCase() === 'no');
      if (!yesTok || !noTok) return;
      const [yBook, nBook] = await Promise.all([
        fetchBook(yesTok.token_id),
        fetchBook(noTok.token_id),
      ]);
      const yVwap = computeOrderbookVwap(yBook?.asks ?? [], 25, { rawBids: yBook?.bids ?? [] });
      const nVwap = computeOrderbookVwap(nBook?.asks ?? [], 25, { rawBids: nBook?.bids ?? [] });
      bookCache.set(cid, {
        question: meta.question ?? '',
        yesBid: yVwap.bestBid,
        yesAsk: yVwap.bestAsk,
        noBid: nVwap.bestBid,
        noAsk: nVwap.bestAsk,
      });
    }),
  );

  let mtmMarked = 0;
  let autoExited = 0;
  const exitAlerts: ExitAlert[] = [];

  for (const t of openTrades) {
    const snap = bookCache.get(t.market_id);
    if (!snap) continue;

    const rawBid = t.side === 'YES' ? snap.yesBid : snap.noBid;
    const rawAsk = t.side === 'YES' ? snap.yesAsk : snap.noAsk;
    if (rawBid === null && rawAsk === null) continue;

    const mid =
      rawBid !== null && rawAsk !== null
        ? (rawBid + rawAsk) / 2
        : (rawBid ?? rawAsk!);
    const cat = classifyMarketCategory(`${snap.question} ${t.theme ?? ''}`);
    const exitBidBase = rawBid ?? Math.max(0.01, mid - 0.02);
    const feeRate = calcTakerFee(cat, exitBidBase);
    const liqPrice = round4(Math.max(0.001, exitBidBase * (1 - feeRate)));

    if (!(t.entry_price > 0) || !(t.size_usd > 0)) continue;
    const shares = t.size_usd / t.entry_price;
    const mtmPnl = round2(shares * liqPrice - t.size_usd);
    const clvBps = Math.round((mid - t.entry_price) * 10_000);

    store.updateTradeMtm(t.id, { mtmPrice: liqPrice, mtmPnl, clvBps, updatedAt: now });
    mtmMarked++;

    const maxPossibleProfit = shares - t.size_usd;
    const capturedRatio = maxPossibleProfit > 0 ? mtmPnl / maxPossibleProfit : 0;
    const mode = (t.mode ?? 'active') as 'active' | 'shadow';

    if (opts.autoExit && !isCalibrationHoldPosition(t) && rawBid !== null && liqPrice >= 0.95) {
      if (store.closeEarly(t.id, { exitPrice: liqPrice, pnl: mtmPnl, reason: 'auto-tp-95c', closedAt: now })) {
        autoExited++;
        exitAlerts.push({
          tradeId: t.id,
          marketId: t.market_id,
          strategy: t.strategy,
          mode,
          side: t.side,
          entryPrice: t.entry_price,
          liqPrice,
          mtmPnl,
          clvBps,
          signal: 'AUTO_EXITED_TP',
          note: 'Auto-harvested >=95c bid to recycle capital',
        });
        continue;
      }
    }

    if (!isCalibrationHoldPosition(t) && (liqPrice >= 0.93 || (capturedRatio >= 0.72 && mtmPnl >= 8))) {
      exitAlerts.push({
        tradeId: t.id,
        marketId: t.market_id,
        strategy: t.strategy,
        mode,
        side: t.side,
        entryPrice: t.entry_price,
        liqPrice,
        mtmPnl,
        clvBps,
        signal: 'TAKE_PROFIT',
        note: `Captured ${Math.round(capturedRatio * 100)}% of max upside (liq=${liqPrice.toFixed(3)})`,
      });
    } else if (clvBps <= -1200 && !isCalibrationHoldPosition(t)) {
      exitAlerts.push({
        tradeId: t.id,
        marketId: t.market_id,
        strategy: t.strategy,
        mode,
        side: t.side,
        entryPrice: t.entry_price,
        liqPrice,
        mtmPnl,
        clvBps,
        signal: 'STOP_LOSS_WARNING',
        note: `Adverse move ${clvBps}bps — re-verify primary news or close-early`,
      });
    } else if (!isCalibrationHoldPosition(t)) {
      // PM-02 fix: relative drawdown stop-loss for low-price contracts where absolute CLV is insufficient
      const drawdownPct = mtmPnl / t.size_usd;
      if (drawdownPct <= -0.25) {
        exitAlerts.push({
          tradeId: t.id,
          marketId: t.market_id,
          strategy: t.strategy,
          mode,
          side: t.side,
          entryPrice: t.entry_price,
          liqPrice,
          mtmPnl,
          clvBps,
          signal: 'STOP_LOSS_WARNING',
          note: `Relative drawdown ${(drawdownPct * 100).toFixed(1)}% — capital protection stop-loss triggered (entry=${t.entry_price.toFixed(3)})`,
        });
      }
    }

    if (mode === 'active' && !isCalibrationHoldPosition(t)) {
      const heldHours = Math.max(0, (now - t.created_at) / 3_600_000);
      const isThemeCapped = Boolean(t.theme && saturatedThemes.has(t.theme.toLowerCase()));
      // PM-02 fix: detect stale untagged legacy positions that lock capital indefinitely
      const isUntagged = !t.theme || t.theme === 'untagged' || t.est_prob == null;
      if (
        (heldHours >= 12 && capturedRatio >= 0.55 && mtmPnl >= 3) ||
        (heldHours >= 18 && Math.abs(clvBps) <= 100 && isThemeCapped) ||
        (heldHours >= 12 && isUntagged)
      ) {
        exitAlerts.push({
          tradeId: t.id,
          marketId: t.market_id,
          strategy: t.strategy,
          mode,
          side: t.side,
          entryPrice: t.entry_price,
          liqPrice,
          mtmPnl,
          clvBps,
          signal: 'CAPITAL_ROTATION',
          note: `Held ${heldHours.toFixed(1)}h (clv=${clvBps}bps${isThemeCapped ? ', theme capped' : ''}${isUntagged ? ', untagged legacy' : ''}) — consider close-early --reason capital-rotation if a higher-velocity setup is waiting`,
        });
      }
    }
  }

  const leaderboard = evaluateStrategyTournament(store, opts);

  return {
    timestamp: new Date(now).toISOString(),
    resolution,
    mtmMarked,
    autoExited,
    exitAlerts,
    leaderboard,
  };
}

export const MIN_STOP_LOSS_HOLD_MS = 30 * 60_000;
export const EXTREME_SL_CLV_BPS = -1200;
export const EXTREME_SL_LOSS_RATIO = -0.25;

/** Close an open paper trade early at live CLOB bestBid net of dynamic taker fee. */
export async function closeTradeEarlyLive(
  store: SqlitePaperStore,
  tradeId: string,
  opts: {
    reason: string;
    now?: number;
    caller?: string;
    allowCalibrationHoldOverride?: boolean;
    clobMarketFetcher?: (conditionId: string) => Promise<ClobMarketMeta | null>;
    clobBookFetcher?: (tokenId: string) => Promise<{ bids?: RawBookLevel[]; asks?: RawBookLevel[] } | null>;
  },
): Promise<{ trade: PaperTradeRow; exitPrice: number; pnl: number }> {
  const row = store.get(tradeId);
  if (!row) throw new Error(`Trade "${tradeId}" not found`);
  if (row.status !== 'open') throw new Error(`Trade "${tradeId}" is already closed`);
  // Fail-fast ledger-integrity guard BEFORE any CLOB network fetch: corrupted rows
  // (entry_price/size_usd <= 0 or NaN) must not burn market/book round-trips.
  // Mirrors the guard ordering in runTournamentTick (skip-before-mark).
  if (!(row.entry_price > 0) || !(row.size_usd > 0)) {
    throw new Error(`Invalid stored ledger entry_price/size_usd for "${tradeId}"`);
  }
  if (
    (row.strategy ?? '').trim().toLowerCase() === 'calibration-hold' &&
    !opts.allowCalibrationHoldOverride
  ) {
    throw new Error(
      `Early close blocked for "${tradeId}": strategy "calibration-hold" trades must run to 0/1 settlement for Brier calibration`,
    );
  }

  const fetchMarket = opts.clobMarketFetcher ?? defaultClobMarketFetcher;
  const fetchBook = opts.clobBookFetcher ?? defaultClobBookFetcher;
  const meta = await fetchMarket(row.market_id);
  if (!meta || !meta.tokens) {
    throw new Error(`Unable to fetch CLOB market metadata for ${row.market_id}`);
  }
  const tok = meta.tokens.find((t) => t.outcome.trim().toLowerCase() === row.side.toLowerCase());
  if (!tok) {
    throw new Error(`Outcome token ${row.side} not found for ${row.market_id}`);
  }
  const book = await fetchBook(tok.token_id);
  const bestBid = computeBestBid(book?.bids ?? []);
  if (bestBid === null || bestBid <= 0) {
    throw new Error(`No live CLOB bid liquidity available to exit ${tradeId}`);
  }

  let bestAsk: number | null = null;
  for (const lvl of book?.asks ?? []) {
    const p = Number(lvl?.price);
    if (Number.isFinite(p) && p > 0 && (bestAsk === null || p < bestAsk)) {
      bestAsk = p;
    }
  }
  const mid = bestAsk !== null ? (bestBid + bestAsk) / 2 : bestBid;
  const clvBps = Math.round((mid - row.entry_price) * 10_000);

  const cat = classifyMarketCategory(`${meta.question ?? ''} ${row.theme ?? ''}`);
  const feeRate = calcTakerFee(cat, bestBid);
  const exitPrice = round4(Math.max(0.001, bestBid * (1 - feeRate)));
  const shares = row.size_usd / row.entry_price;
  const pnl = round2(shares * exitPrice - row.size_usd);
  const closedAt = opts.now ?? Date.now();
  const holdMs = closedAt - row.created_at;

  const invertedExit = detectInvertedExitAnomaly({
    entryPrice: row.entry_price,
    exitPrice,
    holdMs,
    clvBps,
  });
  if (invertedExit.isAnomaly) {
    throw new Error(
      `Inverted exit price anomaly blocked for "${tradeId}": ${invertedExit.reason}`,
    );
  }

  const reasonNorm = (opts.reason ?? '').trim().toLowerCase();
  if (reasonNorm === 'stop-loss') {
    const lossRatio = pnl / row.size_usd;
    const isExtremeAdverse =
      clvBps <= EXTREME_SL_CLV_BPS && lossRatio <= EXTREME_SL_LOSS_RATIO;
    if (
      isBarrierOwnedTrade(row) &&
      (opts.caller ?? '').trim().toLowerCase() === 'qwen-poly' &&
      !isExtremeAdverse
    ) {
      throw new Error(
        `Barrier-owned trade "${tradeId}" cannot be panic-closed via stop-loss by qwen-poly without extreme adverse override`,
      );
    }
    if (holdMs < MIN_STOP_LOSS_HOLD_MS) {
      if (!isExtremeAdverse) {
        const heldMin = (holdMs / 60_000).toFixed(1);
        throw new Error(
          `Stop-loss blocked for "${tradeId}": held ${heldMin}m < ${MIN_STOP_LOSS_HOLD_MS / 60_000}m minimum hold (clv=${clvBps}bps, lossRatio=${(lossRatio * 100).toFixed(1)}%). Extreme override requires clv <= ${EXTREME_SL_CLV_BPS}bps AND loss <= ${(EXTREME_SL_LOSS_RATIO * 100).toFixed(0)}%.`,
        );
      }
    }
  }

  const ok = store.closeEarly(tradeId, {
    exitPrice,
    pnl,
    reason: opts.reason.trim() || 'manual-early-exit',
    closedAt,
  });
  if (!ok) throw new Error(`Failed to close trade "${tradeId}"`);

  return { trade: store.get(tradeId)!, exitPrice, pnl };
}

/** Mutate a strategy arm's rule directive and append Karpathy autoresearch lineage TSV. */
export function evolveStrategyArm(
  store: SqlitePaperStore,
  params: {
    strategy: string;
    newRule: string;
    hypothesis: string;
    tsvPath?: string;
    now?: number;
  },
): { updated: StrategyArmRow; tsvPath: string } {
  const now = params.now ?? Date.now();
  ensureTournamentStrategies(store, now);
  const norm = params.strategy.trim().toLowerCase();
  const cleanRule = params.newRule.replace(/[\t\r\n]+/g, ' ').trim();
  const cleanHyp = params.hypothesis.replace(/[\t\r\n]+/g, ' ').trim();
  if (cleanRule.length < 15) {
    throw new Error('--rule must be at least 15 characters describing an atomic filter/threshold');
  }
  if (cleanHyp.length < 10) {
    throw new Error('--hypothesis must be at least 10 characters explaining the failure diagnosed');
  }

  const beforeBoard = evaluateStrategyTournament(store, { now });
  const prev = beforeBoard.find((s) => s.name === norm);
  const updated = store.evolveStrategyRule(norm, cleanRule, now);

  const tsvPath =
    params.tsvPath ?? path.join(path.dirname(store.dbPath), 'strategy-evolution.tsv');
  fs.mkdirSync(path.dirname(tsvPath), { recursive: true });
  if (!fs.existsSync(tsvPath)) {
    fs.writeFileSync(
      tsvPath,
      'timestamp\tstrategy\tgeneration\tprev_status\tavg_clv_bps\tcombined_pnl\thypothesis\tnew_rule_directive\n',
      'utf8',
    );
  }
  const line = [
    new Date(now).toISOString(),
    norm,
    String(updated.generation),
    prev?.status ?? 'new',
    prev?.avgClvBps !== null && prev?.avgClvBps !== undefined ? String(prev.avgClvBps) : 'na',
    prev ? prev.combinedPnl.toFixed(2) : '0.00',
    cleanHyp,
    cleanRule,
  ].join('\t');
  fs.appendFileSync(tsvPath, `${line}\n`, 'utf8');

  return { updated, tsvPath };
}
