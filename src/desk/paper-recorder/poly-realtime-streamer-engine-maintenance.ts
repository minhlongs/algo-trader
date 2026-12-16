/**
 * Periodic maintenance layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds the maintenance cycle
 * (MTM flush, CLOB resolution settle, open-trade cache sync, tournament
 * re-evaluation) and the pruned-arm auto-mutation that asks the local LLM to
 * tighten a failing strategy arm's rule. Bodies verbatim from
 * poly-realtime-streamer-engine.ts.
 */
import { logger } from '../../shared/utils/logger';
import { clobClient } from '../polymarket/clob-client';
import { GammaClientImpl } from '../polymarket/strategy-runner-types';
import { fetchBarrierExternalVolSnapshot, mergeBarrierExternalVol } from './poly-barrier-external-vol';
import { sweepAndFillMakerAmbushes } from './poly-binh-phap-ambush';
import {
  buildDaemonAmbushProbes,
  createNegRiskBundleFillTracker,
  pruneDaemonMaps,
  runDaemonAnchorScanners,
  type NegRiskBundleShadowDeps,
} from './poly-quant-daemon-anchor-scanners';
import { backfillClosedTradeResolutions, resolveOpenPaperTrades } from './resolution-tracker';
import { evaluateStrategyTournament, evolveStrategyArm, type StrategyLeaderboardEntry } from './strategy-tournament';
import { StreamerBrain } from './poly-realtime-streamer-engine-brain';

/**
 * M2 (review of wave 189): preserve the stack and survive non-Error throws
 * (a rejected promise carrying a string is plausible from an injected
 * marketFetcher). `(err as Error).message` alone yields `undefined` for those
 * and drops the stack needed to diagnose a persistent DB failure.
 */
const errCtx = (err: unknown): { err: string; stack?: string } =>
  err instanceof Error ? { err: err.message, stack: err.stack } : { err: String(err) };

export class StreamerMaintenance extends StreamerBrain {
  /**
   * D-M1 fix (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN): every phase
   * of the maintenance cycle runs inside its OWN fail-soft boundary.
   *
   * periodicMaintenance is invoked as `void this.periodicMaintenance()` from
   * the 60s interval (poly-realtime-streamer-engine-lifecycle.ts), so ANY
   * rejection becomes an unhandled promise rejection — and Node >=15 default
   * mode (--unhandled-rejections=throw) CRASHES the whole streamer process.
   * The unguarded throw paths are real: resolveOpenPaperTrades calls raw
   * store.list/markResolved (SQLite lock/corruption), evaluateStrategyTournament
   * calls raw store.list/ensureTournamentStrategies, and refreshMarketUniverse
   * awaits an injectable marketFetcher that may reject. Pre-fix, ONE transient
   * error both killed the engine AND silently skipped every downstream phase
   * (stale open-trade cache, unevaluated tournament, un-mutated bleeding arms)
   * — a fail-open cycle. Each phase now logs and the cycle continues, mirroring
   * the Promise.allSettled fail-soft precedent in start() (lifecycle I4-I5).
   */
  private maintenanceInFlight = false;
  private readonly negriskBundleFillTracker = createNegRiskBundleFillTracker();
  private negriskBundleShadowDeps: NegRiskBundleShadowDeps | null = null;

  private getNegRiskBundleShadowDeps(): NegRiskBundleShadowDeps {
    if (!this.negriskBundleShadowDeps) {
      const gamma = new GammaClientImpl();
      this.negriskBundleShadowDeps = {
        eventsLoader: () => gamma.getEvents(50),
        clob: clobClient,
        fillTracker: this.negriskBundleFillTracker,
      };
    }
    return this.negriskBundleShadowDeps;
  }

  /** Trigger one immediate fail-soft maintenance pass (resolve, ambush sweep, MTM flush, heartbeat). */
  async triggerMaintenanceNow(): Promise<void> {
    if (this.maintenanceInFlight) return;
    this.maintenanceInFlight = true;
    try {
      await this.periodicMaintenance();
    } finally {
      this.maintenanceInFlight = false;
    }
  }

  protected async periodicMaintenance(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    try {
      this.flushMtmSnapshot();
    } catch (err) {
      logger.warn('[MAINT:ERR] MTM flush failed (cycle continues)', errCtx(err));
    }
    try {
      const res = await resolveOpenPaperTrades(this.store, { now });
      if (res.resolved > 0) {
        this.hydrateRecentClosedBlotter();
        logger.info(`[SETTLE] Resolved ${res.resolved} open position(s) via CLOB API`);
      }
    } catch (err) {
      logger.warn('[MAINT:ERR] CLOB resolve pass failed (cycle continues)', errCtx(err));
    }
    pruneDaemonMaps(this.externalFairByCondition, this.barrierBrainCooldown, now);
    if (this.makerOnly) {
      if (!this.isPaused() && now - this.lastExternalVolFetchAt >= 5 * 60_000) {
        this.lastExternalVolFetchAt = now;
        try {
          const fetchedVol = await fetchBarrierExternalVolSnapshot({ nowMs: now });
          this.barrierExternalVol = mergeBarrierExternalVol(this.barrierExternalVol, fetchedVol);
        } catch (err) {
          logger.warn('[MAINT:ERR] Barrier external vol refresh failed (continues)', errCtx(err));
        }
      }
      try {
        const probes = buildDaemonAmbushProbes(
          this.marketsByCondition,
          this.externalFairByCondition,
          { nowMs: now, batchBooksFetcher: this.batchBooksFetcher },
        );
        const filled = await sweepAndFillMakerAmbushes(this.store, {
          nowMs: now,
          quoteProbe: probes.quoteProbe,
          maintenanceProbe: probes.maintenanceProbe,
        });
        probes.resetWatermarks();
        if (filled.length > 0) {
          logger.info(`[MAKER:FILL] Filled ${filled.length} resting 0%-fee Maker Ambush(es)`);
        }
      } catch (err) {
        logger.warn('[MAINT:ERR] Maker ambush sweep failed (cycle continues)', errCtx(err));
      }
      try {
        await backfillClosedTradeResolutions(this.store);
      } catch (err) {
        logger.warn('[MAINT:ERR] Resolution backfill failed (cycle continues)', errCtx(err));
      }
      const anchorIntervalMs = this.weatherSameDayActive ? 2 * 60_000 : 5 * 60_000;
      if (!this.isPaused() && now - this.lastAnchorScanAt >= anchorIntervalMs) {
        this.lastAnchorScanAt = now;
        try {
          const summary = await runDaemonAnchorScanners(
            this.store,
            this.marketsByCondition,
            this.externalFairByCondition,
            (c, ts) => this.fireEntryFromBot(c, ts),
            {
              nowMs: now,
              shardIndex: this.shardIndex,
              shardTotal: this.shardTotal,
              deps: { negriskBundleShadow: this.getNegRiskBundleShadowDeps() },
            },
          );
          this.weatherSameDayActive = Boolean(summary.weatherHasSameDayLead0);
          const negriskBundleSubmitted = summary.negriskBundleSubmitted ?? 0;
          const total =
            summary.weatherSubmitted +
            summary.negriskSubmitted +
            negriskBundleSubmitted +
            summary.crossVenueSubmitted;
          if (total > 0) {
            logger.info(
              `[ANCHOR:SCAN] Submitted ${total} anchor candidate(s) (weather=${summary.weatherSubmitted} negrisk=${summary.negriskSubmitted} bundle=${negriskBundleSubmitted} xvenue=${summary.crossVenueSubmitted})`,
            );
          }
        } catch (err) {
          logger.warn('[MAINT:ERR] External anchor scanner pass failed (cycle continues)', errCtx(err));
        }
      }
    }
    try {
      this.syncOpenTradesCache();
    } catch (err) {
      logger.warn('[MAINT:ERR] open-trade cache sync failed (cycle continues)', errCtx(err));
    }
    try {
      const board = evaluateStrategyTournament(this.store, { now });
      await this.autoMutatePrunedArms(board, now);
    } catch (err) {
      logger.warn('[MAINT:ERR] tournament/auto-mutate failed (cycle continues)', errCtx(err));
    }
    try {
      await this.refreshSigmaAndSpots();
    } catch (err) {
      logger.warn('[MAINT:ERR] sigma/spot refresh failed (cycle continues)', errCtx(err));
    }
    try {
      await this.refreshMarketUniverse(now);
    } catch (err) {
      logger.warn('[MAINT:ERR] market universe refresh failed (cycle continues)', errCtx(err));
    }
    if (now - this.lastWalCheckpointAt >= 30 * 60_000) {
      this.lastWalCheckpointAt = now;
      this.store.checkpointWal('TRUNCATE');
    }
    this.writeHeartbeat(now);
  }

  private async autoMutatePrunedArms(board: StrategyLeaderboardEntry[], now: number): Promise<void> {
    for (const s of board) {
      const needsMutation =
        s.transition === 'PRUNED_NOW' ||
        (s.status === 'pruned' && s.generation === 1) ||
        (s.status === 'pruned' && s.shadowGenTrades >= 4 && (s.shadowGenAvgClvBps ?? 0) < 0);
      if (!needsMutation) continue;

      const sys = 'Tighten one numeric filter/threshold to fix the failing Polymarket strategy arm. Output JSON ONLY: {"hypothesis":"...","rule":"..."}';
      const usr = `Arm: ${s.name} gen=${s.generation}\nPrune reason: ${s.pruneReason ?? 'negative CLV'}\nCurrent rule: ${s.ruleDirective}`;
      try {
        const resp = await fetch(`${this.llmUrl}/chat/completions`, {
          method: 'POST',
          headers: this.llmHeaders(),
          body: JSON.stringify({
            model: this.llmModel,
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: usr },
            ],
            max_tokens: 350,
            temperature: 0.2,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!resp.ok) continue;
        const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const txt = (d.choices?.[0]?.message?.content ?? '').trim();
        const st = txt.indexOf('{');
        const en = txt.lastIndexOf('}');
        if (st === -1 || en <= st) continue;
        const parsed = JSON.parse(txt.slice(st, en + 1)) as { hypothesis?: string; rule?: string };
        if (
          typeof parsed.hypothesis === 'string' &&
          parsed.hypothesis.trim().length >= 10 &&
          typeof parsed.rule === 'string' &&
          parsed.rule.trim().length >= 15
        ) {
          const ev = evolveStrategyArm(this.store, {
            strategy: s.name,
            hypothesis: parsed.hypothesis,
            newRule: parsed.rule,
            now,
          });
          logger.info(`[EVOLVE] Mutated pruned arm ${ev.updated.name} -> gen=${ev.updated.generation}`);
        }
      } catch {
        // non-fatal; retry next maintenance cycle
      }
    }
  }
}