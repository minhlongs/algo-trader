/**
 * Per-tick reaction layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds the live MTM/CLV +
 * instant take-profit path, the deep-adverse P0 re-audit, the PM-05 early
 * warning, Bot 1 fair-value WS sniper, Bot 2 crypto barrier bot and Bot 3
 * WS shock detector. Bodies verbatim from poly-realtime-streamer-engine.ts.
 */
import { calcTakerFee, classifyMarketCategory } from '../polymarket/polymarket-fee-calculator';
import { tryFastFillCandleAmbush } from './poly-binh-phap-ambush';
import { isEligibleBarrierTenor } from './poly-barrier-vol-anchor';
import {
  computeCryptoBarrierProbYes,
  resolveShortHorizonBarrierGuard,
  round2,
  round4,
} from './poly-realtime-streamer-quant';
import { EARLY_WARNING_CLV_BPS } from './poly-realtime-streamer-risk-guards';
import {
  UNCAPPED_REA_SHADOW_ARMS,
  evaluateCryptoCandleFavoriteSignal,
  evaluateSportsFlbSignal,
  isCryptoCandleMarketQuestion,
  isNegativeClvMakerArmEnabled,
  isQwenGpuExcludedMarketQuestion,
  isSportsFlbMarketQuestion,
  parseCryptoCandleDurationSec,
} from './poly-rea-fast-fail';
import type { TrackedMarket } from './poly-realtime-streamer-types';
import { StreamerExecution } from './poly-realtime-streamer-engine-execution';

export class StreamerTick extends StreamerExecution {
  protected onMarketTick(tm: TrackedMarket, now: number): void {
    // 1. Live MTM/CLV & Instant Take-Profit Exit on Open Positions
    for (const trade of this.openTrades.values()) {
      if (trade.market_id !== tm.conditionId) continue;
      const rawBid = trade.side === 'YES' ? tm.yesBestBid : tm.noBestBid;
      const rawAsk = trade.side === 'YES' ? tm.yesBestAsk : tm.noBestAsk;
      if (rawBid === null) continue;

      const mid = rawAsk !== null ? (rawBid + rawAsk) / 2 : rawBid;
      const cat = classifyMarketCategory(`${tm.question} ${tm.theme}`);
      const feeRate = calcTakerFee(cat, rawBid);
      const liqPrice = round4(Math.max(0.001, rawBid * (1 - feeRate)));
      const shares = trade.size_usd / trade.entry_price;
      const mtmPnl = round2(shares * liqPrice - trade.size_usd);
      const clvBps = Math.round((mid - trade.entry_price) * 10_000);

      trade.mtm_price = liqPrice;
      trade.mtm_pnl = mtmPnl;
      // Freeze persisted clv_bps inside the pre-expiry convergence window (30s for short candles,
      // 5m for standard markets) so terminal 0.01/0.99 prints do not corrupt closing-line CLV.
      const endMs = tm.endDateIso ? Date.parse(tm.endDateIso) : NaN;
      const clvFreezeWindowMs = isCryptoCandleMarketQuestion(tm.question) ? 30_000 : 5 * 60_000;
      const insidePreExpiryFreeze = Number.isFinite(endMs) && endMs - now <= clvFreezeWindowMs;
      if (!insidePreExpiryFreeze || trade.clv_bps === null || trade.clv_bps === undefined) {
        trade.clv_bps = clvBps;
      }
      trade.mtm_updated_at = now;

      const maxProfit = shares - trade.size_usd;
      const capturedRatio = maxProfit > 0 ? mtmPnl / maxProfit : 0;
      const tradeStrat = String(trade.strategy || '').trim().toLowerCase();
      const isCalibrationHold = tradeStrat === 'calibration-hold';
      const isUncappedReaShadow = UNCAPPED_REA_SHADOW_ARMS.has(tradeStrat);
      const skipBrainReaudit = isCalibrationHold || isUncappedReaShadow;
      if (!isCalibrationHold && !isUncappedReaShadow && (liqPrice >= 0.95 || (capturedRatio >= 0.78 && mtmPnl >= 7.5))) {
        this.trackAsync(
          this.executeVerifiedEarlyExit(trade, tm, liqPrice >= 0.95 ? 'auto-tp-95c' : 'ws-take-profit', now),
        );
      } else if (clvBps <= -1000) {
        // Hard stop-reaudit: position deeply adverse, P0 brain re-audit
        // PM-LIVE-MUOCI: keep watch event for telemetry, but skip brain enqueue for
        // calibration-hold. They are designed to "hold to binary settle" per the
        // calibration selector, so triggering a brain re-audit that can fire
        // thesis-broken-reaudit exit defeats the hold-to-settle strategy.
        this.onWatchEvent?.({
          trigger: 'ADVERSE_OPEN_POSITION',
          reason: `open trade ${trade.id} clv=${clvBps}bps`,
          conditionId: tm.conditionId,
          adverse: {
            tradeId: trade.id,
            conditionId: tm.conditionId,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            entryPrice: trade.entry_price,
            liqPrice,
            mtmPnl,
            clvBps,
            question: tm.question,
          },
        });
        if (!skipBrainReaudit && !this.disableMtmStopLoss) {
          const lastAudit = this.reauditCooldown.get(trade.id) ?? 0;
          if (now - lastAudit > 10 * 60_000) {
            this.reauditCooldown.set(trade.id, now);
            this.enqueueBrainTask({
              conditionId: tm.conditionId,
              priority: 0,
              reason: `stop-reaudit clv=${clvBps}bps`,
              queuedAt: now,
              tradeId: trade.id,
            });
          }
        }
      } else if (clvBps <= EARLY_WARNING_CLV_BPS) {
        // PM-05 early-warning: position moderately adverse (e.g. -500 bps on
        // a 0.65 entry ≈ 9.5% relative decline). Enqueue a P1 brain re-audit so
        // the Qwen brain evaluates thesis integrity before losses deepen to the
        // hard -1000 bps threshold. Uses a separate cooldown key to avoid
        // blocking the hard-stop re-audit when CLV crosses -1000 later.
        // PM-LIVE-MUOCI: keep watch event for telemetry, but skip brain enqueue for
        // calibration-hold — hold-to-settle strategy must not be exited via brain
        // re-audit on moderate adverse moves.
        this.onWatchEvent?.({
          trigger: 'ADVERSE_OPEN_POSITION',
          reason: `early-warning trade ${trade.id} clv=${clvBps}bps`,
          conditionId: tm.conditionId,
          adverse: {
            tradeId: trade.id,
            conditionId: tm.conditionId,
            mode: trade.mode === 'shadow' ? 'shadow' : 'active',
            strategy: trade.strategy,
            side: trade.side,
            entryPrice: trade.entry_price,
            liqPrice,
            mtmPnl,
            clvBps,
            question: tm.question,
          },
        });
        if (!skipBrainReaudit && !this.disableMtmStopLoss) {
          const earlyKey = `${trade.id}:early`;
          const lastEarlyAudit = this.reauditCooldown.get(earlyKey) ?? 0;
          if (now - lastEarlyAudit > 10 * 60_000) {
            this.reauditCooldown.set(earlyKey, now);
            this.enqueueBrainTask({
              conditionId: tm.conditionId,
              priority: 1,
              reason: `early-warning-reaudit clv=${clvBps}bps`,
              queuedAt: now,
              tradeId: trade.id,
            });
          }
        }
      }
    }

    // 2. Bot 1: Qwen Fair-Value WS Sniper (<500ms react when WS ask crosses fair prob)
    const fv = this.fairValues.get(tm.conditionId.trim().toLowerCase());
    if (fv && fv.expires_at > now && fv.confidence >= this.minConfidence) {
      const yGap = tm.yesBestAsk !== null ? fv.fair_prob_yes - tm.yesBestAsk : -1;
      const nGap = tm.noBestAsk !== null ? 1 - fv.fair_prob_yes - tm.noBestAsk : -1;
      if (Math.max(yGap, nGap) >= this.minEdge + 0.003) {
        this.trackAsync(
          this.fireEntryFromBot(
            {
              conditionId: tm.conditionId,
              question: tm.question,
              description: tm.description,
              endDateIso: tm.endDateIso,
              yesTokenId: tm.yesTokenId,
              noTokenId: tm.noTokenId,
              pYes: fv.fair_prob_yes,
              confidence: fv.confidence,
              strategyArm: fv.strategy_arm,
              thesis: fv.thesis,
              triggerSource: 'ws-fair-sniper',
            },
            now,
          ),
        );
      }
    }

    // 3. Bot 2: Crypto Spot/Vol Barrier Bot
    if (tm.barrierSpec) {
      this.trackAsync(this.evaluateBarrierBot(tm, now));
    }

    // 3b. Bot 4: mo-money REA Crypto Candle Favorite Maker — paused by default
    // (enable explicitly via POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS=1 or POLYKIT_ENABLE_CRYPTO_CANDLE_BOT=true).
    if (
      isNegativeClvMakerArmEnabled('crypto-candle-favorite-maker') &&
      tm.endDateIso &&
      isCryptoCandleMarketQuestion(tm.question)
    ) {
      if (this.makerOnly) {
        try {
          if (tm.yesBestAsk !== null) {
            const filledY = tryFastFillCandleAmbush(this.store, tm.conditionId, 'YES', tm.yesBestAsk, now);
            if (filledY) {
              this.openTrades.set(filledY.id, filledY);
              this.logInfo(
                `[MAKER:FAST_FILL] ${filledY.id} (crypto-candle-favorite-maker) YES $${filledY.size_usd} @${filledY.entry_price.toFixed(4)} | ${tm.question.slice(0, 58)}`,
              );
            }
          }
          if (tm.noBestAsk !== null) {
            const filledN = tryFastFillCandleAmbush(this.store, tm.conditionId, 'NO', tm.noBestAsk, now);
            if (filledN) {
              this.openTrades.set(filledN.id, filledN);
              this.logInfo(
                `[MAKER:FAST_FILL] ${filledN.id} (crypto-candle-favorite-maker) NO $${filledN.size_usd} @${filledN.entry_price.toFixed(4)} | ${tm.question.slice(0, 58)}`,
              );
            }
          }
        } catch (err) {
          this.logInfo(
            `[MAKER:FAST_FILL_ERR] ${tm.conditionId.slice(0, 12)} ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      this.trackAsync(this.evaluateCryptoCandleBot(tm, now));
    }

    // 3c. Bot 5: RN1 REA Sports FLB Passive Maker — paused by default
    // (enable explicitly via POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS=1 or POLYKIT_ENABLE_SPORTS_FLB_BOT=true).
    if (
      isNegativeClvMakerArmEnabled('sports-flb-passive-maker') &&
      tm.endDateIso &&
      isSportsFlbMarketQuestion(tm.question)
    ) {
      this.trackAsync(this.evaluateSportsFlbBot(tm, now));
    }

    // 4. Bot 3: 5m WS Shock Detector -> P1 Qwen Calibration
    // Skip 0ms pure quant-math REA markets, sports props, AND crypto barrier markets (already handled by 0ms Student-t evaluateBarrierBot).
    if (!tm.barrierSpec && !isQwenGpuExcludedMarketQuestion(tm.question) && tm.midHistory.length >= 2 && tm.lastMid !== null) {
      const oldest = tm.midHistory[0];
      const delta = tm.lastMid - oldest.mid;
      const lastShock = this.shockCooldown.get(tm.conditionId) ?? 0;
      if (Math.abs(delta) >= 0.03 && now - lastShock > 3 * 60_000) {
        this.shockCooldown.set(tm.conditionId, now);
        const shockReason = `ws-price-shock ${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}c (${tm.question.slice(0, 48)})`;
        this.logInfo(
          `[WS:SHOCK] ${tm.conditionId.slice(0, 12)} mid ${(oldest.mid * 100).toFixed(1)}c -> ${(tm.lastMid * 100).toFixed(1)}c (${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}c in 5m) -> P1 Qwen`,
        );
        this.onWatchEvent?.({
          trigger: 'WS_PRICE_SHOCK',
          reason: shockReason,
          conditionId: tm.conditionId,
        });
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 1,
          reason: shockReason,
          queuedAt: now,
        });
      }
    }
  }

  protected async evaluateBarrierBot(tm: TrackedMarket, now: number): Promise<void> {
    if (!tm.barrierSpec) return;
    if (this.isBinanceSpotStale(now)) return;
    // Compute live remaining hours dynamically from endDateIso rather than stale parse-time hoursLeft.
    const parsedEndMs = tm.endDateIso ? Date.parse(tm.endDateIso) : NaN;
    const liveHoursLeft = Number.isFinite(parsedEndMs)
      ? (parsedEndMs - now) / 3_600_000
      : tm.barrierSpec.hoursLeft;
    if (!isEligibleBarrierTenor(liveHoursLeft).eligible) return;
    const spot = this.spotPrices[tm.barrierSpec.asset];
    const sig = this.sigma1m[tm.barrierSpec.asset];
    if (!(spot > 0) || !(sig > 0)) return;

    const liveSpec = { ...tm.barrierSpec, hoursLeft: liveHoursLeft };
    const extVol = this.barrierExternalVol[tm.barrierSpec.asset];
    const hlFresh = Boolean(extVol && extVol.hlUpdatedAtMs > 0 && now - extVol.hlUpdatedAtMs <= 15 * 60_000);
    const ivFresh = Boolean(extVol && extVol.ivUpdatedAtMs > 0 && now - extVol.ivUpdatedAtMs <= 15 * 60_000);
    const high24h = hlFresh ? extVol.high24h : null;
    const low24h = hlFresh ? extVol.low24h : null;
    const impliedVolAnnual = ivFresh ? extVol.impliedVolAnnual : null;
    const hasExternalVolAnchor = Boolean((high24h && low24h) || impliedVolAnnual);

    const refMid = tm.lastMid ?? 0.5;
    const isExtremeSettledPrice = refMid <= 0.06 || refMid >= 0.94;
    const barrierCooldownMs = isExtremeSettledPrice ? 4 * 60 * 60_000 : 15 * 60_000;

    const pYes = computeCryptoBarrierProbYes(liveSpec, spot, sig, {
      studentTDof: 5,
      high24h,
      low24h,
      impliedVolAnnual,
    });
    if (pYes === null) {
      const cdKey = `${tm.conditionId}:crossed`;
      const last = this.barrierBrainCooldown.get(cdKey);
      if (last === undefined || now - last >= barrierCooldownMs) {
        this.barrierBrainCooldown.set(cdKey, now);
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 2,
          reason: 'barrier-already-crossed-verify',
          queuedAt: now,
        });
      }
      return;
    }

    // Publish latest anchored Barrier fair value so resting ambushes get live CANCEL_ADVERSE protection.
    this.externalFairByCondition.set(tm.conditionId, {
      fairYes: pYes,
      updatedAt: now,
      source: 'barrier-vol-quant',
    });

    const rawDiv = Math.abs(pYes - refMid);
    if (rawDiv > 0.28) {
      const cdKey = `${tm.conditionId}:div`;
      const last = this.barrierBrainCooldown.get(cdKey);
      if (last === undefined || now - last >= barrierCooldownMs) {
        this.barrierBrainCooldown.set(cdKey, now);
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 2,
          reason: `barrier-anomaly-div=${(rawDiv * 100).toFixed(1)}%`,
          queuedAt: now,
        });
      }
      return;
    }

    const yEdge = tm.yesBestAsk !== null ? pYes - tm.yesBestAsk : -1;
    const nEdge = tm.noBestAsk !== null ? 1 - pYes - tm.noBestAsk : -1;

    // PM-LIVE-EEAM1 guard: long-horizon (>=48h) barriers get a 50% edge haircut because
    // zero-drift Brownian motion model probabilities become unreliable over longer timeframes
    // where sigma1m underestimates true jump risk accumulation. The `paper-1797033637125-eeam1`
    // trade had 12.4% raw edge; after 50% haircut = 6.2%, below the 6.5% standard threshold.
    // PM-LIVE-WVEOD: inclusive `>=` boundary + 0.05h tolerance — `paper-1797051698231-wveod`
    // displayed "48.0h left" (toFixed(1)) while its true hoursLeft was 47.97h, escaping the
    // strict `>` check and passing 8.1% raw edge uncut before a -518bps CLV stop-loss.
    // PM-LIVE-R9N34: the shared resolver now also flags the mid-horizon band (24h-47.95h),
    // which previously carried edgeMultiplier = 1. `paper-1797078251960-r9n34` (40.6h)
    // passed 9.0% raw edge uncut here and stopped at -784bps CLV (-$3.52).
    // Use the shared guard resolver so tick gating and entry-gate sizing can never
    // disagree on the horizon boundary again.
    const shGuard = resolveShortHorizonBarrierGuard(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes: 0.5,
        confidence: 0,
        strategyArm: 'barrier-vol-quant',
        thesis: '',
        triggerSource: 'ws-barrier-quant',
      },
      now,
    );
    const edgeMultiplier = shGuard.edgeMultiplier;

    if (Math.max(yEdge, nEdge) * edgeMultiplier < 0.065) return;

    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes,
        confidence: 0.74,
        strategyArm: 'barrier-vol-quant',
        thesis: `${tm.barrierSpec.asset} spot=$${spot} sigma1m=${(sig * 100).toFixed(3)}% barrier=${tm.barrierSpec.strike} ${tm.barrierSpec.direction} (${liveHoursLeft.toFixed(1)}h left); risk: volatility regime jump`,
        triggerSource: 'ws-barrier-quant',
        hasPrimarySourceOracle: hasExternalVolAnchor,
      },
      now,
    );
  }

  protected async evaluateCryptoCandleBot(tm: TrackedMarket, now: number): Promise<void> {
    if (!isNegativeClvMakerArmEnabled('crypto-candle-favorite-maker')) return;
    if (!tm.endDateIso) return;
    const endMs = Date.parse(tm.endDateIso);
    if (!Number.isFinite(endMs)) return;
    const remainingSec = (endMs - now) / 1000;
    const candleDurationSec = parseCryptoCandleDurationSec(tm.question);
    const yesBid = tm.yesBestBid;
    const yesAsk = tm.yesBestAsk;
    const noBid = tm.noBestBid;
    const noAsk = tm.noBestAsk;
    const yesMid = yesBid !== null && yesAsk !== null ? (yesBid + yesAsk) / 2 : null;
    if (yesMid === null || !Number.isFinite(yesMid)) return;

    const side: 'YES' | 'NO' = yesMid >= 0.50 ? 'YES' : 'NO';
    const bestBid = side === 'YES' ? yesBid : noBid;
    const bestAsk = side === 'YES' ? yesAsk : noAsk;
    if (bestBid === null || bestAsk === null) return;
    // Slight favorite-longshot bias fair prob bump (+3.5% capped at 0.98) for late-window passive maker test
    const favMid = side === 'YES' ? yesMid : 1 - yesMid;
    const fairProbSide = Math.min(0.98, favMid + 0.035);
    const sig = evaluateCryptoCandleFavoriteSignal({
      candleDurationSec,
      remainingSec,
      side,
      bestBid,
      bestAsk,
      fairProbSide,
      minEdge: 0.03,
    });
    if (!sig.enter) return;

    const pYes = side === 'YES' ? fairProbSide : 1 - fairProbSide;
    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes,
        confidence: 0.72,
        strategyArm: 'crypto-candle-favorite-maker',
        thesis: `[mo-money] ${candleDurationSec}s candle (${Math.round(remainingSec)}s left) ${side} fav passive limit=${sig.limitPrice.toFixed(2)} edge=${sig.edgeBps}bps`,
        triggerSource: 'ws-crypto-candle-maker',
        hasPrimarySourceOracle: false,
      },
      now,
    );
  }

  protected override onUniverseSynced(now: number): void {
    // Run an immediate 0ms sweep on opt-in Sports FLB and Crypto Candle markets with a live Gamma book
    // so Stage-2 shadow ambushes are placed without waiting passively for a WS price tick.
    const sportsEnabled = isNegativeClvMakerArmEnabled('sports-flb-passive-maker');
    const candleEnabled = isNegativeClvMakerArmEnabled('crypto-candle-favorite-maker');
    if (!sportsEnabled && !candleEnabled) return;
    for (const tm of this.marketsByCondition.values()) {
      if (!tm.endDateIso) continue;
      if (sportsEnabled && isSportsFlbMarketQuestion(tm.question)) {
        this.trackAsync(this.evaluateSportsFlbBot(tm, now));
      } else if (candleEnabled && isCryptoCandleMarketQuestion(tm.question)) {
        this.trackAsync(this.evaluateCryptoCandleBot(tm, now));
      }
    }
  }

  protected async evaluateSportsFlbBot(tm: TrackedMarket, now: number): Promise<void> {
    if (!isNegativeClvMakerArmEnabled('sports-flb-passive-maker')) return;
    if (!tm.endDateIso) return;
    const endMs = Date.parse(tm.endDateIso);
    if (!Number.isFinite(endMs)) return;
    const hoursToExpiry = (endMs - now) / 3_600_000;
    const yesBid = tm.yesBestBid;
    const yesAsk = tm.yesBestAsk;
    const noBid = tm.noBestBid;
    const noAsk = tm.noBestAsk;
    const yesMid = yesBid !== null && yesAsk !== null ? (yesBid + yesAsk) / 2 : null;
    if (yesMid === null || !Number.isFinite(yesMid)) return;

    const side: 'YES' | 'NO' = yesMid >= 0.50 ? 'YES' : 'NO';
    const bestBid = side === 'YES' ? yesBid : noBid;
    const bestAsk = side === 'YES' ? yesAsk : noAsk;
    if (bestBid === null || bestAsk === null) return;

    // Favorite-longshot bias (FLB) prior bump (+4.0% capped at 0.88) for pre-match $0.60-$0.80 favorites
    const favMid = side === 'YES' ? yesMid : 1 - yesMid;
    const fairProbSide = Math.min(0.88, favMid + 0.04);
    const sig = evaluateSportsFlbSignal({
      hoursToExpiry,
      side,
      bestBid,
      bestAsk,
      fairProbSide,
      minEdge: 0.03,
    });
    if (!sig.enter) return;

    const pYes = side === 'YES' ? fairProbSide : 1 - fairProbSide;
    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes,
        confidence: 0.74,
        strategyArm: 'sports-flb-passive-maker',
        thesis: `[RN1-FLB] pre-match (${hoursToExpiry.toFixed(1)}h left) ${side} fav passive limit=${sig.limitPrice.toFixed(2)} edge=${sig.edgeBps}bps`,
        triggerSource: 'ws-sports-flb-maker',
        hasPrimarySourceOracle: false,
      },
      now,
    );
  }
}