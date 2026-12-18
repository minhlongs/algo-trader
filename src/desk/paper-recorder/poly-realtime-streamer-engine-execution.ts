/**
 * Bot execution layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds the serialized
 * per-conditionId fill dispatcher (`fireEntryFromBot`) and the verified
 * early-exit path (`executeVerifiedEarlyExit`) used by every bot trigger
 * source. Bodies verbatim from poly-realtime-streamer-engine.ts.
 */
import { attemptLiveOrderbookEntry } from './poly-realtime-streamer-entry-gate';
import { attemptMakerOnlyDaemonEntry } from './poly-quant-daemon-maker-router';
import { fetchBatchClobBooks } from './poly-realtime-streamer-ws';
import { computeBestBid } from './poly-desk-inspector';
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { UNCAPPED_REA_SHADOW_ARMS } from './poly-rea-fast-fail';
import { round2, round4 } from './poly-realtime-streamer-quant';
import type { EntryCandidate, EntryOutcome, TrackedMarket } from './poly-realtime-streamer-types';
import type { PaperTradeRow } from './sqlite-paper-store';
import { StreamerUniverse } from './poly-realtime-streamer-engine-universe';

/** Price band below bestBid ($0.02) used to measure real L2 bid depth before executing ws-take-profit. */
export const WS_TAKE_PROFIT_BID_DEPTH_BAND = 0.02;

/**
 * Sum displayed L2 bid notional (USD) within `band` of `bestBid`.
 * Guards `ws-take-profit` against phantom thin-book top-of-book prints.
 */
export function computeBidDepthWithinBandUsd(
  bids: ReadonlyArray<{ price: string | number; size: string | number }>,
  bestBid: number,
  band: number = WS_TAKE_PROFIT_BID_DEPTH_BAND,
): number {
  if (!Number.isFinite(bestBid) || bestBid <= 0) return 0;
  const floor = Math.max(0, bestBid - Math.max(0, band));
  let totalUsd = 0;
  for (const lv of bids) {
    const p = typeof lv.price === 'number' ? lv.price : parseFloat(lv.price);
    const s = typeof lv.size === 'number' ? lv.size : parseFloat(lv.size);
    if (Number.isFinite(p) && p >= floor - 1e-9 && p <= bestBid + 1e-9 && Number.isFinite(s) && s > 0) {
      totalUsd += p * s;
    }
  }
  return totalUsd;
}

export class StreamerExecution extends StreamerUniverse {
  /** Serialized per-conditionId fill dispatcher so rapid WS ticks never race. */
  async fireEntryFromBot(candidate: EntryCandidate, now = Date.now()): Promise<EntryOutcome> {
    if (this.isPaused()) {
      return { entered: false, reason: 'daemon paused via pause-file' };
    }
    if (this.inFlightEntries.has(candidate.conditionId)) {
      return { entered: false, reason: 'entry already in flight' };
    }
    this.inFlightEntries.add(candidate.conditionId);
    try {
      const outcome = this.makerOnly
        ? await attemptMakerOnlyDaemonEntry(this.store, candidate, {
            now,
            minEdge: this.minEdge,
            minConfidence: this.minConfidence,
            bankrollUsd: this.bankrollUsd,
            activeAnchorArms: this.activeAnchorArms,
            cooldownMap: this.cooldownMap,
            batchBooksFetcher: this.batchBooksFetcher,
            devilReviewer: this.devilReviewer,
            llmUrl: this.llmUrl,
            llmApiKey: this.llmApiKey,
            llmModel: this.llmModel,
          })
        : await attemptLiveOrderbookEntry(this.store, candidate, {
            now,
            minEdge: this.minEdge,
            minConfidence: this.minConfidence,
            bankrollUsd: this.bankrollUsd,
            maxOpenPositions: this.maxOpenPositions,
            cooldownMap: this.cooldownMap,
            batchBooksFetcher: this.batchBooksFetcher,
          });
      if (outcome.entered) {
        if (candidate.triggerSource === 'ws-fair-sniper') this.sniperEntriesCount++;
        if (candidate.triggerSource === 'ws-barrier-quant') this.barrierEntriesCount++;
        const recorded = this.store.get(outcome.tradeId);
        if (recorded) this.openTrades.set(recorded.id, recorded);
        this.logInfo(
          `[BOT:ENTRY] ${outcome.tradeId} (${outcome.mode}/${candidate.strategyArm} via ${candidate.triggerSource}) ${outcome.side} $${outcome.sizeUsd.toFixed(2)} @${outcome.effPrice.toFixed(4)} netEdge=+${(outcome.netEdge * 100).toFixed(2)}% slip=${outcome.slippageBps}bps | ${candidate.question.slice(0, 65)}`,
        );
        this.onWatchEvent?.({
          trigger: 'BOT_EXECUTION',
          reason: `${candidate.triggerSource} entered ${outcome.side} $${outcome.sizeUsd.toFixed(2)} @${outcome.effPrice.toFixed(4)}`,
          conditionId: candidate.conditionId,
          execution: {
            kind: 'ENTRY',
            tradeId: outcome.tradeId,
            mode: outcome.mode,
            strategy: candidate.strategyArm,
            side: outcome.side,
            price: outcome.effPrice,
            amountUsd: outcome.sizeUsd,
            question: candidate.question,
            trigger: candidate.triggerSource,
          },
        });
      } else if (
        UNCAPPED_REA_SHADOW_ARMS.has(candidate.strategyArm.trim().toLowerCase()) &&
        outcome.reason !== 'existing_ambush_unchanged'
      ) {
        const vetoKey = `${candidate.strategyArm}:${candidate.conditionId}`;
        const lastLog = this.reaVetoLogCooldown.get(vetoKey) ?? 0;
        if (now - lastLog >= 15 * 60_000) {
          if (this.reaVetoLogCooldown.size > 256) {
            for (const [k, ts] of this.reaVetoLogCooldown.entries()) {
              if (now - ts >= 15 * 60_000) this.reaVetoLogCooldown.delete(k);
            }
          }
          this.reaVetoLogCooldown.set(vetoKey, now);
          this.logInfo(
            `[REA:VETO] ${candidate.strategyArm} ${candidate.conditionId.slice(0, 12)} reason=${outcome.reason} | ${candidate.question.slice(0, 58)}`,
          );
        }
      }
      return outcome;
    } finally {
      this.inFlightEntries.delete(candidate.conditionId);
    }
  }

  protected async executeVerifiedEarlyExit(
    trade: PaperTradeRow,
    tm: TrackedMarket,
    reason: string,
    now: number,
  ): Promise<void> {
    if (this.inFlightExits.has(trade.id)) return;
    this.inFlightExits.add(trade.id);
    try {
      const tokenId = trade.side === 'YES' ? tm.yesTokenId : tm.noTokenId;
      const books = await (this.batchBooksFetcher ? this.batchBooksFetcher([tokenId]) : fetchBatchClobBooks([tokenId]));
      const book = books.get(tokenId);
      const bestBid = computeBestBid(book?.bids ?? []);
      if (bestBid === null || bestBid <= 0) return;

      const shares = trade.size_usd / trade.entry_price;
      if (reason === 'ws-take-profit' && Number.isFinite(shares) && shares > 0) {
        const bidDepthUsd = computeBidDepthWithinBandUsd(book?.bids ?? [], bestBid, WS_TAKE_PROFIT_BID_DEPTH_BAND);
        const requiredBidDepthUsd = Math.max(trade.size_usd, shares * bestBid);
        if (bidDepthUsd < requiredBidDepthUsd) {
          this.logInfo(
            `[BOT:EXIT_SKIP] ${trade.id} (${reason}) thin L2 bid depth $${bidDepthUsd.toFixed(2)} < required $${requiredBidDepthUsd.toFixed(2)} | ${tm.question.slice(0, 50)}`,
          );
          return;
        }
      }

      const cat = classifyMarketCategory(`${tm.question} ${tm.theme}`);
      const feeRate = calcTakerFee(cat, bestBid);
      const exitPrice = round4(Math.max(0.001, bestBid * (1 - feeRate)));
      const pnl = round2(shares * exitPrice - trade.size_usd);
      // PM-LIVE-V5TIE: this path closes the row directly, bypassing
      // closeTradeEarlyLive, so it must stamp the realized closing line itself.
      // Mid falls back to the bid when the book has no ask side; that biases CLV
      // adverse (bid <= mid), which errs toward flagging on the `clv <= -350`
      // finding gate rather than hiding a loss. Same fallback as
      // strategy-tournament-exit.ts.
      // D1 fix (EVERGREEN-INVARIANT): the `p < 1` upper bound mirrors the
      // sibling filters in computeBestBid (bids) and computeOrderbookVwap
      // (asks) — real CLOB ticks live in (0, 1). Without it a corrupt ask
      // (e.g. 1.5 from a malformed book) inflates `mid` above bestBid and,
      // when still < 1, stamps a FAVORABLE realized CLV that hides the loss —
      // the exact opposite of the documented PM-LIVE-V5TIE adverse-bias
      // intent. Corrupt asks are now dropped fail-closed: if none remain,
      // mid falls back to bestBid and the adverse bias is preserved.
      const validAsks = (book?.asks ?? [])
        .map((a) => Number(a.price))
        .filter((p) => Number.isFinite(p) && p > 0 && p < 1);
      const bestAsk = validAsks.length > 0 ? Math.min(...validAsks) : null;
      const mid = bestAsk !== null && bestAsk > 0 ? (bestBid + bestAsk) / 2 : bestBid;
      if (
        this.store.closeEarly(trade.id, {
          exitPrice,
          pnl,
          reason,
          closedAt: now,
          mid,
          exitTakerFee: Math.round(Math.max(0, feeRate) * 10_000) / 10_000,
        })
      ) {
        this.openTrades.delete(trade.id);
        this.recordClosedBlotterTrade(trade, pnl, now, tm.question);
        this.earlyExitsCount++;
        const sign = pnl >= 0 ? '+' : '';
        this.logInfo(
          `[BOT:EXIT] ${trade.id} (${reason}) netBid=${exitPrice.toFixed(4)} pnl=${sign}$${pnl.toFixed(2)} | ${tm.question.slice(0, 60)}`,
        );
        this.onWatchEvent?.({
          trigger: 'BOT_EXECUTION',
          reason: `${reason} exited ${trade.id} pnl=${sign}$${pnl.toFixed(2)}`,
          conditionId: tm.conditionId,
          execution: {
            kind: 'EXIT',
            tradeId: trade.id,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            price: exitPrice,
            amountUsd: trade.size_usd,
            pnl,
            question: tm.question,
            trigger: reason,
          },
        });
      }
    } finally {
      this.inFlightExits.delete(trade.id);
    }
  }
}