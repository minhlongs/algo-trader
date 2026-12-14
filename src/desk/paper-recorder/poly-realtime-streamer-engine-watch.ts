/**
 * Zero-LLM watch-window layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds `runWatchWindow`: an
 * event-blocking WebSocket sensor session that executes Bot 1/Bot 2, live
 * MTM/CLV and auto-tp-95c exits without any LLM HTTP call, then returns a
 * compact briefing when a catalyst or alert warrants Qwen 4 reasoning.
 * Bodies verbatim from poly-realtime-streamer-engine.ts; candidate ranking
 * helpers live in poly-realtime-streamer-engine-watch-rank.ts.
 */
import { ensureTournamentStrategies, evaluateStrategyTournament } from './strategy-tournament';
import { inspectMarketLive, type InspectMarketOptions } from './poly-desk-inspector';
import { fetchMarketNewsHeadlines, type GammaBinaryMarket, type NewsHeadline } from './qwen-batch-runner';
import { resolveOpenPaperTrades } from './resolution-tracker';
import { resolveStarvationMode } from './poly-realtime-streamer-starvation';
import type {
  WatchAdverseAlert,
  WatchBotExecution,
  WatchCandidateBrief,
  WatchSensorOptions,
  WatchSensorReport,
  WatchTriggerEvent,
} from './poly-realtime-streamer-watch-types';
import {
  compareTrackedCatalyst,
  isMarketActionableCandidate,
  pickWatchCandidates,
  rankWatchMarkets,
  scoreTrackedCatalyst,
} from './poly-realtime-streamer-engine-watch-rank';
import { StreamerMaintenance } from './poly-realtime-streamer-engine-maintenance';

export class StreamerWatch extends StreamerMaintenance {
  /**
   * Run a zero-LLM event-blocking real-time WebSocket watch window.
   * Executes Bot 1 (`ws-fair-sniper`), Bot 2 (`barrier-vol-quant`), live MTM/CLV,
   * and `auto-tp-95c` exits immediately on incoming ticks without making any LLM HTTP call,
   * then returns a compact briefing when a market catalyst or alert warrants Qwen 4 reasoning.
   */
  async runWatchWindow(opts: WatchSensorOptions = {}): Promise<WatchSensorReport> {
    const startMs = Date.now();
    const now = opts.now ?? startMs;
    const timeoutMs = Math.max(500, (opts.timeoutSec ?? 45) * 1000);
    const warmupMs = opts.noWs ? 0 : Math.min(timeoutMs, opts.warmupMs ?? 3500);
    const topK = Math.max(1, Math.min(5, opts.topK ?? 2));
    const enableNews = opts.enableNews ?? true;
    // PM-LIVE-LINTER (wave 90): when the caller pins a handoff file for this
    // watch window, the engine (and its universe refresh / calibration gates)
    // must read the SAME file for starvation detection.
    if (opts.handoffPath) this.handoffPath = opts.handoffPath;
    const priorHandoff = this.readHandoff(now);
    const activeSkipMap = priorHandoff.skipMarkets;
    // PM-LIVE-LINTER (wave 90): starvation streak from the same handoff gates
    // the relaxed daily-resolving calibration volume inside this watch window.
    const starvation = resolveStarvationMode(priorHandoff.consecutiveZeroTradeTurns);
    const isActionable = (
      tm: Parameters<typeof isMarketActionableCandidate>[0],
      curNow: number,
      saturated: Set<string>,
      hasPrunedArm: boolean,
    ): boolean =>
      isMarketActionableCandidate(
        tm,
        curNow,
        saturated,
        hasPrunedArm,
        activeSkipMap,
        this.fairValues,
        (cid) => this.store.hasOpenTradeForMarket(cid),
      );

    ensureTournamentStrategies(this.store, now);
    this.loadCachesFromStore(now);

    const executions: WatchBotExecution[] = [];
    const adverseByTrade = new Map<string, WatchAdverseAlert>();
    const shockedConditions = new Set<string>();
    let resolvedTrigger: WatchTriggerEvent = 'WATCH_TIMEOUT';
    let resolvedReason = `watch window elapsed (${Math.round(timeoutMs / 1000)}s)`;
    const triggeredConditionIds: string[] = [];

    const [resOutcome] = await Promise.all([
      resolveOpenPaperTrades(this.store, { now, fetcher: opts.resolutionFetcher }),
      opts.noWs ? Promise.resolve() : this.refreshSigmaAndSpots(),
      this.refreshMarketUniverse(now),
    ]);
    this.loadCachesFromStore(now);

    if (!opts.noWs) {
      this.connectPolymarketWs();
      this.connectBinanceWs();
    }

    const pushCond = (cid?: string) => {
      if (cid && !triggeredConditionIds.includes(cid)) {
        triggeredConditionIds.push(cid);
      }
    };

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (trigger: WatchTriggerEvent, reason: string) => {
        if (done) return;
        done = true;
        resolvedTrigger = trigger;
        resolvedReason = reason;
        clearTimeout(timeoutTimer);
        clearTimeout(warmupTimer);
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        resolve();
      };
      const onSig = () => finish('WATCH_TIMEOUT', 'signal received');

      this.onWatchEvent = (ev) => {
        if (ev.execution) {
          executions.push(ev.execution);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= Math.min(1200, warmupMs)) {
            finish('BOT_EXECUTION', ev.reason);
          }
          return;
        }
        if (ev.adverse) {
          const isShadowOrCalib =
            ev.adverse.mode === 'shadow' ||
            String(ev.adverse.strategy || '').trim().toLowerCase() === 'calibration-hold';
          if (!isShadowOrCalib) {
            adverseByTrade.set(ev.adverse.tradeId, ev.adverse);
            pushCond(ev.conditionId);
            if (Date.now() - startMs >= warmupMs) {
              finish('ADVERSE_OPEN_POSITION', ev.reason);
            }
          }
          return;
        }
        if (ev.trigger === 'WS_PRICE_SHOCK') {
          if (ev.conditionId) shockedConditions.add(ev.conditionId);
          pushCond(ev.conditionId);
          if (Date.now() - startMs >= warmupMs) {
            finish('WS_PRICE_SHOCK', ev.reason);
          }
        }
      };

      const checkPostWarmup = () => {
        if (executions.length > 0) {
          finish('BOT_EXECUTION', `${executions.length} WS bot execution(s)`);
          return;
        }
        if (adverseByTrade.size > 0) {
          const firstAdv = Array.from(adverseByTrade.values())[0];
          finish('ADVERSE_OPEN_POSITION', `open trade ${firstAdv.tradeId} clv=${firstAdv.clvBps}bps`);
          return;
        }
        if (shockedConditions.size > 0) {
          finish('WS_PRICE_SHOCK', `${shockedConditions.size} market WS move >= 3c`);
          return;
        }
        const curNow = opts.now ?? Date.now();
        const scorecardNow = this.store.scorecard(curNow, 2);
        const saturated = new Set(scorecardNow.saturatedThemes);
        const hasPruned = evaluateStrategyTournament(this.store, { now: curNow }).some(
          (s) => s.status === 'pruned',
        );
        // PM-LIVE-LINTER (wave 90): under an active starvation streak the
        // calibration-volume gate also relaxes for daily-resolving markets so
        // the uncalibrated-catalyst trigger can wake Qwen 4 on them. Wave 108:
        // the trigger pick honours the daily-resolving starvation priority.
        const uncalibrated = Array.from(this.marketsByCondition.values())
          .filter((tm) => {
            if (tm.barrierSpec || !this.passesCalibrationVolumeGate(tm, curNow, starvation)) return false;
            return isActionable(tm, curNow, saturated, hasPruned);
          })
          .sort((a, b) => compareTrackedCatalyst(a, b, curNow, starvation));

        if (uncalibrated.length > 0) {
          pushCond(uncalibrated[0].conditionId);
          finish(
            'UNCALIBRATED_OR_NEWS_CATALYST',
            `${uncalibrated.length} uncalibrated uncapped catalyst market(s) ready`,
          );
        }
      };

      const timeoutTimer = setTimeout(() => {
        finish('WATCH_TIMEOUT', `watch window elapsed (${Math.round(timeoutMs / 1000)}s)`);
      }, timeoutMs);
      const warmupTimer = setTimeout(checkPostWarmup, warmupMs);
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
    });

    this.onWatchEvent = undefined;
    await this.flushPendingOps();
    this.flushMtmSnapshot();
    this.stop();

    const finishNow = opts.now ?? Date.now();
    const scorecard = this.store.scorecard(finishNow, 2);
    const leaderboard = evaluateStrategyTournament(this.store, { now: finishNow });

    // Surface any adverse ACTIVE non-calibration-hold open position sitting in store.
    // Exclude shadow trades and calibration-hold (locked to 0/1 settlement by P3_CALIBRATION_HOLD_LOCK)
    // so watch does not emit noisy ALERT! lines that trigger blocked close-early calls.
    for (const trade of this.openTrades.values()) {
      const isShadow = trade.mode === 'shadow';
      const isCalibHold = String(trade.strategy || '').trim().toLowerCase() === 'calibration-hold';
      if (isShadow || isCalibHold) continue;
      if ((trade.clv_bps ?? 0) <= -1000 && !adverseByTrade.has(trade.id)) {
        const tm = this.marketsByCondition.get(trade.market_id);
        adverseByTrade.set(trade.id, {
          tradeId: trade.id,
          conditionId: trade.market_id,
          mode: 'active',
          strategy: trade.strategy,
          side: trade.side,
          entryPrice: trade.entry_price,
          liqPrice: trade.mtm_price,
          mtmPnl: trade.mtm_pnl,
          clvBps: trade.clv_bps,
          question: tm?.question ?? trade.market_id,
        });
      }
    }

    const saturatedSet = new Set(scorecard.saturatedThemes);
    const hasPrunedArm = leaderboard.some((s) => s.status === 'pruned');
    const triggeredSet = new Set(triggeredConditionIds);
    const poolMarkets = Array.from(this.marketsByCondition.values()).filter((tm) => {
      if (triggeredSet.has(tm.conditionId)) return true;
      return isActionable(tm, finishNow, saturatedSet, hasPrunedArm);
    });
    const candidatePool =
      poolMarkets.length > 0
        ? poolMarkets
        : Array.from(this.marketsByCondition.values()).filter(
            (tm) => !this.store.hasOpenTradeForMarket(tm.conditionId),
          );

    // PM-LIVE-LINTER (wave 108): starvation-aware daily-resolving priority (no-op when off).
    const rankedMarkets = rankWatchMarkets(
      candidatePool,
      triggeredConditionIds,
      saturatedSet,
      this.fairValues,
      starvation,
      finishNow,
    );
    const selected = pickWatchCandidates(rankedMarkets, triggeredSet, saturatedSet, hasPrunedArm, topK);
    const inspectMarket = opts.inspectFn ?? ((cid: string, iOpts?: InspectMarketOptions) => inspectMarketLive(cid, iOpts));
    const fetchNews =
      opts.newsFetcher ??
      ((gm: GammaBinaryMarket, t: number) => fetchMarketNewsHeadlines(gm, t));

    const focusResults = await Promise.allSettled(
      selected.map(async (tm): Promise<WatchCandidateBrief> => {
        const midApprox = tm.lastMid ?? 0.5;
        const gm: GammaBinaryMarket = {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          yesPrice: midApprox,
          noPrice: 1 - midApprox,
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          endDateIso: tm.endDateIso,
          bestBid: tm.yesBestBid,
          bestAsk: tm.yesBestAsk,
          yesTokenId: tm.yesTokenId,
          noTokenId: tm.noTokenId,
        };
        const [insp, headlines] = await Promise.all([
          inspectMarket(tm.conditionId, { sizeUsd: 35, now: finishNow }),
          enableNews ? fetchNews(gm, finishNow) : Promise.resolve([] as NewsHeadline[]),
        ]);
        const fv = this.fairValues.get(tm.conditionId.trim().toLowerCase());
        const reasonTag = shockedConditions.has(tm.conditionId)
          ? 'ws-shock'
          : !fv
            ? 'uncalibrated'
            : fv.expires_at <= finishNow + 180_000
              ? 'ttl-expiring'
              : 'refresh';
        return {
          conditionId: tm.conditionId,
          question: insp.question || tm.question,
          theme: insp.theme || tm.theme,
          triggerReason: reasonTag,
          catalystScore: Number(scoreTrackedCatalyst(tm).toFixed(2)),
          endDateIso: insp.endDateIso ?? tm.endDateIso,
          hoursToExpiry: insp.hoursToExpiry,
          wsYesBid: tm.yesBestBid,
          wsYesAsk: tm.yesBestAsk,
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          fairProbYes: fv?.fair_prob_yes ?? null,
          fairTtlMin: fv ? Math.max(0, Math.round((fv.expires_at - finishNow) / 60_000)) : null,
          umaRiskLevel: insp.uma.riskLevel,
          umaFlags: insp.uma.flags.map((f) => f.code),
          yes: insp.yes,
          no: insp.no,
          headlines: headlines.slice(0, 3),
          rulesSnippet: (insp.description || tm.description).replace(/\s+/g, ' ').trim().slice(0, 420),
        };
      }),
    );

    const focusMarkets: WatchCandidateBrief[] = [];
    for (const r of focusResults) {
      if (r.status === 'fulfilled') focusMarkets.push(r.value);
    }

    return {
      timestamp: new Date(finishNow).toISOString(),
      trigger: resolvedTrigger,
      triggerReason: resolvedReason,
      elapsedMs: Math.max(0, Date.now() - startMs),
      wsMessages: this.wsMessagesCount,
      binanceTicks: this.binanceTicksCount,
      trackedMarkets: this.marketsByCondition.size,
      spotPrices: { ...this.spotPrices },
      resolution: resOutcome,
      scorecard,
      leaderboard,
      executions,
      adverseAlerts: Array.from(adverseByTrade.values()),
      focusMarkets,
    };
  }
}