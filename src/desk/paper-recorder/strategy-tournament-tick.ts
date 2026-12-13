/**
 * PolyKit v2 — Tournament tick orchestration: MTM/CLV marking & exit alerts.
 *
 * Cohesive companion to `strategy-tournament.ts`: isolates the 10-minute
 * MTM/CLV mark-to-book cycle (CLOB book fetching, VWAP computation, TP/SL
 * detection, capital rotation) from the bandit math and early-exit logic so
 * each module stays focused and testable.
 */

import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { computeOrderbookVwap } from './poly-desk-inspector';
import { defaultClobBookFetcher, defaultClobMarketFetcher } from './poly-desk-inspector-fetchers';
import { resolveOpenPaperTrades } from './resolution-tracker';
import type { SqlitePaperStore } from './sqlite-paper-store';
import type { ExitAlert, TournamentOptions, TournamentTickReport } from './strategy-tournament-types';
import { evaluateStrategyTournament } from './strategy-tournament-bandit';
import { ensureTournamentStrategies } from './strategy-tournament-seeding';

export const CALIBRATION_HOLD_STRATEGY = 'calibration-hold';
export const CALIBRATION_HOLD_MAX_USD = 15;

export function isCalibrationHoldPosition(t: { strategy?: string | null; size_usd?: number | null }): boolean {
  return (
    String(t.strategy || '').trim().toLowerCase() === CALIBRATION_HOLD_STRATEGY &&
    Number(t.size_usd ?? 0) > 0 &&
    Number(t.size_usd ?? 0) <= CALIBRATION_HOLD_MAX_USD
  );
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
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
      if (
        store.closeEarly(t.id, {
          exitPrice: liqPrice,
          pnl: mtmPnl,
          reason: 'auto-tp-95c',
          closedAt: now,
          // PM-LIVE-V5TIE: `clvBps` above was computed from this same `mid` and
          // handed to updateTradeMtm, but that write is gated to status='open'
          // and this close flips the row — pass the mid so the closed row keeps
          // the realized closing line instead of freezing the pre-close tick.
          mid,
        })
      ) {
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