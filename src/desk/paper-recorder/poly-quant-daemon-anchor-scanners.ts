/**
 * poly-quant-daemon-anchor-scanners.ts — Live External Anchor Scanners & Maker Ambush Probes.
 *
 * Bridges the 3 external-anchor alpha engines (`weather-metar`, `negrisk-structural-arb`,
 * `cross-venue-price-transfer`) into `StreamerMaintenance` and provides real live CLOB
 * `quoteProbe` + `maintenanceProbe` for `sweepAndFillMakerAmbushes` so resting 0%-fee
 * Maker Ambushes actually fill, reprice, or cancel on adverse moves.
 */

import { logger } from '../../shared/utils/logger';
import {
  makeAmbushMaintenanceProbe,
  makeSweepSnapshotCache,
} from './poly-binh-phap-ambush';
import type { MakerAmbushRow } from './poly-binh-phap-types';
import { evaluateScoutCrossVenueTransfer } from './poly-cross-venue-scout';
import { inspectMarketLive } from './poly-desk-inspector';
import { scanUmaResolutionTraps } from './poly-desk-inspector-types';
import { loadKalshiOpenMarkets, matchKalshiMarket, type KalshiMarketLite } from './poly-intel-kalshi';
import { lookupUmaSemanticCache } from './poly-uma-semantic-cache';
import { matchesMarketShard } from './poly-realtime-streamer-engine-universe';
import type { BatchBooksFetcher, EntryCandidate, EntryOutcome, TrackedMarket } from './poly-realtime-streamer-types';
import { fetchBatchClobBooks } from './poly-realtime-streamer-ws';
import { runWeatherMetarAlphaScan } from './poly-weather-oracle-scan';
import type { WeatherOracleScanReport } from './poly-weather-oracle-types';
import { runWesternAlphaScan } from './poly-western-alpha-scan';
import type { WesternAlphaReport } from './poly-western-alpha-types';
import type { SqlitePaperStore } from './sqlite-paper-store';
import type { ClobClient } from '../polymarket/clob-client';
import type { GammaEvent } from '../polymarket/gamma-client';
import type { FeeScheduleResolver } from '../polymarket/fee-schedule-resolver';
import {
  noImplications,
  priceEvent,
  type PricedEvent,
} from '../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-event-pricer';
import {
  DEFAULT_CONFIG as NEGRISK_BUNDLE_DEFAULT_CONFIG,
  STRATEGY_NAME as NEGRISK_BUNDLE_STRATEGY_NAME,
  type NegRiskBundleConfig,
} from '../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-types';

/** Freshness window for 5-minute external anchor quotes (weather, NegRisk, Kalshi). */
export const EXTERNAL_FAIR_MAX_AGE_MS = 10 * 60_000;
/** Strict minimum token-overlap score for Kalshi <-> Polymarket cross-venue matching. */
export const KALSHI_MIN_MATCH_SCORE = 0.78;
/** Must exceed the 4h extreme-price barrier cooldown in StreamerTick so 4h cooldowns are not evicted early. */
const BARRIER_COOLDOWN_MAX_AGE_MS = 4 * 60 * 60_000 + 5 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

/**
 * Resolve the station's local end-of-day (`23:59:59` local time) as a UTC ISO timestamp
 * using Open-Meteo `utcOffsetSeconds` (e.g. NYC -18000s -> `nextDayT04:59:59.000Z`).
 */
export function resolveWeatherLocalEndDateIso(targetDateIso: string, utcOffsetSeconds?: number): string {
  const utcEndMs = Date.parse(`${targetDateIso}T23:59:59Z`);
  if (!Number.isFinite(utcEndMs)) return `${targetDateIso}T23:59:59Z`;
  if (typeof utcOffsetSeconds !== 'number' || !Number.isFinite(utcOffsetSeconds)) {
    return `${targetDateIso}T23:59:59Z`;
  }
  return new Date(utcEndMs - utcOffsetSeconds * 1_000).toISOString();
}

export interface ExternalFairEntry {
  readonly fairYes: number;
  readonly updatedAt: number;
  readonly source: string;
}

/** Minimum multi-leg fill rate before emitting a structured NegRisk bundle alert. */
export const NEGRISK_BUNDLE_MIN_FILL_RATE = 0.3;
/** Minimum bundle attempts required before evaluating the `< 30%` fill-rate alert. */
export const NEGRISK_BUNDLE_ALERT_MIN_ATTEMPTS = 5;

export interface NegRiskBundleFillAlert {
  readonly code: 'NEGRISK_BUNDLE_LOW_FILL_RATE';
  readonly attempts: number;
  readonly fullCompletions: number;
  readonly fillRate: number;
  readonly threshold: number;
}

export interface NegRiskBundleFillTracker {
  attempts: number;
  fullCompletions: number;
  readonly alerts: NegRiskBundleFillAlert[];
  recordAttempt(fullyCompleted: boolean): NegRiskBundleFillAlert | null;
  getFillRate(): number;
}

/** Tracks shadow/paper NegRisk multi-leg bundle attempts vs full completions and emits `<30%` alerts. */
export function createNegRiskBundleFillTracker(): NegRiskBundleFillTracker {
  const alerts: NegRiskBundleFillAlert[] = [];
  const tracker: NegRiskBundleFillTracker = {
    attempts: 0,
    fullCompletions: 0,
    alerts,
    getFillRate(): number {
      return tracker.attempts > 0 ? tracker.fullCompletions / tracker.attempts : 1;
    },
    recordAttempt(fullyCompleted: boolean): NegRiskBundleFillAlert | null {
      tracker.attempts += 1;
      if (fullyCompleted) tracker.fullCompletions += 1;
      const fillRate = tracker.getFillRate();
      if (
        tracker.attempts >= NEGRISK_BUNDLE_ALERT_MIN_ATTEMPTS &&
        fillRate < NEGRISK_BUNDLE_MIN_FILL_RATE
      ) {
        const alert: NegRiskBundleFillAlert = {
          code: 'NEGRISK_BUNDLE_LOW_FILL_RATE',
          attempts: tracker.attempts,
          fullCompletions: tracker.fullCompletions,
          fillRate,
          threshold: NEGRISK_BUNDLE_MIN_FILL_RATE,
        };
        alerts.push(alert);
        logger.warn('[ANCHOR:NEGRISK_BUNDLE_ALERT] Multi-leg bundle fill rate below 30%', {
          code: alert.code,
          attempts: alert.attempts,
          fullCompletions: alert.fullCompletions,
          fillRatePct: Number((alert.fillRate * 100).toFixed(1)),
          thresholdPct: NEGRISK_BUNDLE_MIN_FILL_RATE * 100,
        });
        return alert;
      }
      return null;
    },
  };
  return tracker;
}

export interface NegRiskBundleShadowDeps {
  readonly eventsLoader: (nowMs: number) => Promise<GammaEvent[]>;
  readonly clob: ClobClient;
  readonly feeResolver?: FeeScheduleResolver;
  readonly config?: Partial<NegRiskBundleConfig>;
  readonly fillTracker?: NegRiskBundleFillTracker;
}

export interface AnchorScannerDeps {
  readonly weatherScanner?: (nowMs: number) => Promise<WeatherOracleScanReport>;
  readonly westernScanner?: (store: SqlitePaperStore, nowMs: number) => Promise<WesternAlphaReport>;
  readonly kalshiLoader?: (nowMs: number) => Promise<KalshiMarketLite[]>;
  readonly marketInspector?: typeof inspectMarketLive;
  readonly negriskBundleShadow?: NegRiskBundleShadowDeps;
}

export interface AnchorScanSummary {
  readonly weatherSubmitted: number;
  readonly negriskSubmitted: number;
  readonly negriskBundleSubmitted?: number;
  readonly negriskBundleFillRateAlert?: NegRiskBundleFillAlert | null;
  readonly crossVenueSubmitted: number;
  readonly weatherHasSameDayLead0?: boolean;
}

function isValidProb(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0.01 && v < 0.99;
}

function isValidBookPrice(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1;
}

function computeBestAskFromLevels(levels: Array<{ price: string | number }> = []): number | null {
  let best = Number.POSITIVE_INFINITY;
  for (const lv of levels) {
    const p = Number(lv.price);
    if (Number.isFinite(p) && p > 0 && p < 1 && p < best) best = p;
  }
  return Number.isFinite(best) ? best : null;
}

/** Returns fresh external fair probability if within the 10-minute anchor window, else null. */
export function getFreshExternalFair(
  externalFairByCondition: ReadonlyMap<string, ExternalFairEntry>,
  conditionId: string,
  nowMs: number,
): number | null {
  const ext = externalFairByCondition.get(conditionId);
  if (!ext || !isValidProb(ext.fairYes)) return null;
  if (!Number.isFinite(ext.updatedAt) || !Number.isFinite(nowMs)) return null;
  if (ext.updatedAt > nowMs + CLOCK_SKEW_TOLERANCE_MS) return null;
  if (nowMs - ext.updatedAt > EXTERNAL_FAIR_MAX_AGE_MS) return null;
  return ext.fairYes;
}

/** Evicts expired entries from 24/7 daemon caches so memory stays bounded. */
export function pruneDaemonMaps(
  externalFairByCondition: Map<string, ExternalFairEntry>,
  barrierBrainCooldown: Map<string, number>,
  nowMs: number,
): void {
  if (!Number.isFinite(nowMs)) return;
  for (const [k, v] of externalFairByCondition) {
    if (!Number.isFinite(v.updatedAt) || nowMs - v.updatedAt > EXTERNAL_FAIR_MAX_AGE_MS) {
      externalFairByCondition.delete(k);
    }
  }
  for (const [k, ts] of barrierBrainCooldown) {
    if (!Number.isFinite(ts) || nowMs - ts > BARRIER_COOLDOWN_MAX_AGE_MS) {
      barrierBrainCooldown.delete(k);
    }
  }
}

/**
 * Builds real live `quoteProbe` and `maintenanceProbe` for `sweepAndFillMakerAmbushes`.
 * Uses live WS `marketsByCondition` bestAsk first, falling back to CLOB batch book fetch.
 * Enforces the 10-minute anchor freshness window deterministically against `nowMs`.
 */
export function buildDaemonAmbushProbes(
  marketsByCondition: ReadonlyMap<string, TrackedMarket>,
  externalFairByCondition: ReadonlyMap<string, ExternalFairEntry>,
  opts: { nowMs?: number; batchBooksFetcher?: BatchBooksFetcher } = {},
) {
  const nowMs = opts.nowMs ?? Date.now();
  const fetchSnap = makeSweepSnapshotCache();
  const fetchBooks = opts.batchBooksFetcher ?? fetchBatchClobBooks;

  const quoteProbe = async (amb: MakerAmbushRow) => {
    const tm = marketsByCondition.get(amb.condition_id);
    const wsAsk = tm ? (amb.side === 'YES' ? tm.yesBestAsk : tm.noBestAsk) : null;
    const wsMinAskRaw = tm ? (amb.side === 'YES' ? tm.yesMinAsk : tm.noMinAsk) : null;
    const wsMinAskAt = tm ? (amb.side === 'YES' ? tm.yesMinAskAt : tm.noMinAskAt) : undefined;
    // Only honor intra-minute low watermark if it occurred AT OR AFTER ambush placement
    // so pre-placement dips never cause phantom strict-cross fills.
    const createdAt = typeof amb.created_at === 'number' && Number.isFinite(amb.created_at) ? amb.created_at : 0;
    const wsMinAsk =
      isValidBookPrice(wsMinAskRaw ?? null) && wsMinAskAt !== undefined && wsMinAskAt >= createdAt
        ? (wsMinAskRaw as number)
        : null;
    let bestAsk: number | null = isValidBookPrice(wsAsk) ? wsAsk : null;
    if (bestAsk === null) {
      try {
        const books = await fetchBooks([amb.token_id]);
        bestAsk = computeBestAskFromLevels(books.get(amb.token_id)?.asks);
      } catch {
        bestAsk = null;
      }
    }
    const lowestPrintSincePlacement =
      bestAsk !== null && wsMinAsk !== null
        ? Math.min(bestAsk, wsMinAsk)
        : (wsMinAsk ?? bestAsk);
    const freshFair = getFreshExternalFair(externalFairByCondition, amb.condition_id, nowMs);
    return {
      bestAsk,
      lowestPrintSincePlacement,
      ...(freshFair !== null ? { currentFairProbYes: freshFair, refQuoteAgeMs: 0 } : {}),
    };
  };

  /** Reset intra-minute low watermarks across all tracked markets AFTER the sweep completes. */
  const resetWatermarks = (): void => {
    for (const tm of marketsByCondition.values()) {
      tm.yesMinAsk = tm.yesBestAsk;
      tm.yesMinAskAt = nowMs;
      tm.noMinAsk = tm.noBestAsk;
      tm.noMinAskAt = nowMs;
    }
  };

  const maintenanceProbe = makeAmbushMaintenanceProbe(fetchSnap, (cid) =>
    getFreshExternalFair(externalFairByCondition, cid, nowMs),
  );

  return { quoteProbe, maintenanceProbe, resetWatermarks };
}

async function safeFireEntry(
  fireEntry: (c: EntryCandidate, now: number) => Promise<EntryOutcome>,
  candidate: EntryCandidate,
  now: number,
  tag: string,
): Promise<boolean> {
  try {
    const res = await fireEntry(candidate, now);
    return res.entered;
  } catch (err) {
    logger.warn(`[ANCHOR:${tag}] fireEntry failed (continues)`, {
      conditionId: candidate.conditionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Runs the 3 external-anchor scanners fail-soft and routes actionable signals into `fireEntry`.
 * Every submitted candidate carries `hasPrimarySourceOracle: true` so downstream calibration guards
 * distinguish real external anchors from unanchored LLM guesses.
 */
export async function runDaemonAnchorScanners(
  store: SqlitePaperStore,
  marketsByCondition: ReadonlyMap<string, TrackedMarket>,
  externalFairByCondition: Map<string, ExternalFairEntry>,
  fireEntry: (c: EntryCandidate, now: number) => Promise<EntryOutcome>,
  opts: { nowMs?: number; deps?: AnchorScannerDeps; shardIndex?: number; shardTotal?: number } = {},
): Promise<AnchorScanSummary> {
  const now = opts.nowMs ?? Date.now();
  const deps = opts.deps ?? {};
  const shardIndex = opts.shardIndex ?? 0;
  const shardTotal = opts.shardTotal ?? 1;
  let weatherSubmitted = 0;
  let negriskSubmitted = 0;
  let negriskBundleSubmitted = 0;
  let negriskBundleFillRateAlert: NegRiskBundleFillAlert | null = null;
  let crossVenueSubmitted = 0;
  let weatherHasSameDayLead0 = false;

  // 1. Weather / METAR + Open-Meteo Ensemble Oracle
  try {
    const report = await (deps.weatherScanner
      ? deps.weatherScanner(now)
      : runWeatherMetarAlphaScan({ nowMs: now, minEdgeBps: 500, maxSignals: 6 }));
    for (const sig of report.signals) {
      if (sig.leadDays === 0) weatherHasSameDayLead0 = true;
      if (!sig.yesTokenId || !sig.noTokenId || !isValidProb(sig.modelProbYes)) continue;
      if (shardTotal > 1 && !matchesMarketShard(sig.conditionId, shardIndex, shardTotal)) continue;
      externalFairByCondition.set(sig.conditionId, { fairYes: sig.modelProbYes, updatedAt: now, source: 'weather-metar' });
      const ok = await safeFireEntry(
        fireEntry,
        {
          conditionId: sig.conditionId,
          question: sig.question,
          description: `${sig.city} (${sig.icao}) ${sig.targetDateIso} ${sig.bucketLabel} | ${sig.edgeKind}`,
          endDateIso: resolveWeatherLocalEndDateIso(sig.targetDateIso, sig.utcOffsetSeconds),
          yesTokenId: sig.yesTokenId,
          noTokenId: sig.noTokenId,
          pYes: sig.modelProbYes,
          confidence: sig.edgeKind === 'DETERMINISTIC_METAR_FLOOR' ? 0.88 : 0.74,
          strategyArm: 'weather-metar',
          thesis: `METAR/Ensemble ${sig.icao} mean=${sig.ensembleMean.toFixed(1)}${sig.unit} (${sig.edgeKind}, edge=${sig.edgeBps}bps)`,
          triggerSource: 'anchor-weather-metar',
          hasPrimarySourceOracle: true,
        },
        now,
        'WEATHER',
      );
      if (ok) weatherSubmitted += 1;
    }
  } catch (err) {
    logger.warn('[ANCHOR:WEATHER] scan failed (continues)', { err: err instanceof Error ? err.message : String(err) });
  }

  // 2. NegRisk Structural Arb (Gamma multi-outcome overround / monotonicity)
  try {
    const report = await (deps.westernScanner
      ? deps.westernScanner(store, now)
      : runWesternAlphaScan(store, { deep: false, topK: 6, now }));
    const inspect = deps.marketInspector ?? inspectMarketLive;
    for (const sig of report.signals) {
      if (sig.strategyArm !== 'negrisk-structural-arb') continue;
      if (shardTotal > 1 && !matchesMarketShard(sig.conditionId, shardIndex, shardTotal)) continue;
      if (sig.alreadyOpen || sig.onCooldown || sig.themeCapped) continue;
      if (!Number.isFinite(sig.marketMidPrice) || !Number.isFinite(sig.estimatedEdge) || sig.estimatedEdge <= 0) continue;
      const tm = marketsByCondition.get(sig.conditionId);
      let yesTokenId = tm?.yesTokenId ?? '';
      let noTokenId = tm?.noTokenId ?? '';
      let description = tm?.description ?? sig.eventTitle;
      let endDateIso = tm?.endDateIso ?? null;
      if (!yesTokenId || !noTokenId) {
        const inspected = await inspect(sig.conditionId, { sizeUsd: 25, includeTape: false }).catch(() => null);
        if (!inspected?.yesTokenId || !inspected?.noTokenId) continue;
        yesTokenId = inspected.yesTokenId;
        noTokenId = inspected.noTokenId;
        description = inspected.description || description;
        endDateIso = inspected.endDateIso;
      }
      // Normalize marketMidPrice into YES probability space: when recommendedSide === 'NO',
      // NegRisk/Monotonicity scanners emit marketMidPrice = noMid, so yesMid = 1 - noMid.
      const yesMid = sig.recommendedSide === 'YES' ? sig.marketMidPrice : 1 - sig.marketMidPrice;
      const pYes = sig.recommendedSide === 'YES'
        ? Math.min(0.98, Math.max(0.02, yesMid + sig.estimatedEdge))
        : Math.min(0.98, Math.max(0.02, yesMid - sig.estimatedEdge));
      if (!isValidProb(pYes)) continue;
      externalFairByCondition.set(sig.conditionId, { fairYes: pYes, updatedAt: now, source: 'negrisk-structural-arb' });
      const ok = await safeFireEntry(
        fireEntry,
        {
          conditionId: sig.conditionId,
          question: sig.question,
          description,
          endDateIso,
          yesTokenId,
          noTokenId,
          pYes,
          confidence: 0.78,
          strategyArm: 'negrisk-structural-arb',
          thesis: sig.alphaSummary.slice(0, 220),
          triggerSource: 'anchor-negrisk',
          hasPrimarySourceOracle: false,
        },
        now,
        'NEGRISK',
      );
      if (ok) negriskSubmitted += 1;
    }
  } catch (err) {
    logger.warn('[ANCHOR:NEGRISK] scan failed (continues)', { err: err instanceof Error ? err.message : String(err) });
  }

  // 2b. Canonical NegRisk Bundle Pricer (Buy-All-YES + Buy-All-NO) in shadow/paper mode
  if (deps.negriskBundleShadow) {
    try {
      const shadowRes = await runNegRiskBundleShadowScan(
        deps.negriskBundleShadow,
        externalFairByCondition,
        fireEntry,
        now,
        { shardIndex: opts.shardIndex ?? 0, shardTotal: opts.shardTotal ?? 1 },
      );
      negriskBundleSubmitted = shadowRes.submitted;
      negriskBundleFillRateAlert = shadowRes.latestAlert;
    } catch (err) {
      logger.warn('[ANCHOR:NEGRISK_BUNDLE] shadow scan failed (continues)', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. Cross-Venue Price-Transfer (Kalshi CFTC-regulated top-of-book vs tracked Polymarket books)
  try {
    const kalshiMarkets = await (deps.kalshiLoader
      ? deps.kalshiLoader(now)
      : loadKalshiOpenMarkets({ nowMs: now, maxPages: 3 }));
    if (kalshiMarkets.length > 0) {
      for (const tm of marketsByCondition.values()) {
        if (shardTotal > 1 && !matchesMarketShard(tm.conditionId, shardIndex, shardTotal)) continue;
        if (!isValidBookPrice(tm.yesBestBid) || !isValidBookPrice(tm.yesBestAsk)) continue;
        const matched = matchKalshiMarket(tm.question, kalshiMarkets, KALSHI_MIN_MATCH_SCORE);
        if (!matched || matched.market.yesBid === null || matched.market.yesAsk === null) continue;
        const uma = scanUmaResolutionTraps(tm.question, tm.description, tm.endDateIso, now);
        if (uma.riskLevel === 'HIGH') continue;
        const semanticUma = lookupUmaSemanticCache(store.getDb(), {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          nowMs: now,
          enqueueOnMiss: !store.readOnly,
        });
        if (semanticUma.veto) continue;
        const row = evaluateScoutCrossVenueTransfer(
          {
            conditionId: tm.conditionId,
            question: tm.question,
            endDateIso: tm.endDateIso,
            yesBestBid: tm.yesBestBid,
            yesBestAsk: tm.yesBestAsk,
            yesBidDepthUsd: tm.liquidity,
            yesAskDepthUsd: tm.liquidity,
            yesObi4c: 0,
            tapeImbalance: null,
            tapeDominantSide: null,
            umaRiskLevel: uma.riskLevel,
            kalshi: {
              ticker: matched.market.ticker,
              title: matched.market.title,
              yesBid: matched.market.yesBid,
              yesAsk: matched.market.yesAsk,
              closeTime: matched.market.closeTime,
            },
          },
          now,
        );
        const s = row.signal;
        if (!s || s.mode === 'BAT_CHIEN' || !isValidProb(s.fairProbYes)) continue;
        externalFairByCondition.set(tm.conditionId, { fairYes: s.fairProbYes, updatedAt: now, source: 'kalshi' });
        const ok = await safeFireEntry(
          fireEntry,
          {
            conditionId: tm.conditionId,
            question: tm.question,
            description: tm.description,
            endDateIso: tm.endDateIso,
            yesTokenId: tm.yesTokenId,
            noTokenId: tm.noTokenId,
            pYes: s.fairProbYes,
            confidence: 0.8,
            strategyArm: 'cross-venue-price-transfer',
            thesis: `Kalshi ${matched.market.ticker} transfer edge=${Math.round(s.transferEdgeBps)}bps (score=${matched.score.toFixed(2)})`,
            triggerSource: 'anchor-cross-venue',
            hasPrimarySourceOracle: true,
          },
          now,
          'XVENUE',
        );
        if (ok) crossVenueSubmitted += 1;
      }
    }
  } catch (err) {
    logger.warn('[ANCHOR:XVENUE] scan failed (continues)', { err: err instanceof Error ? err.message : String(err) });
  }

  return {
    weatherSubmitted,
    negriskSubmitted,
    negriskBundleSubmitted,
    negriskBundleFillRateAlert,
    crossVenueSubmitted,
    weatherHasSameDayLead0,
  };
}

/**
 * Run canonical NegRisk bundle pricer (Buy-All-YES + Buy-All-NO) in shadow/paper mode,
 * tracking multi-leg bundle attempts vs full completions and alerting below 30% fill rate.
 */
export async function runNegRiskBundleShadowScan(
  shadowDeps: NegRiskBundleShadowDeps,
  externalFairByCondition: Map<string, ExternalFairEntry>,
  fireEntry: (c: EntryCandidate, now: number) => Promise<EntryOutcome>,
  now: number,
  shard?: { shardIndex: number; shardTotal: number },
): Promise<{ submitted: number; attempts: number; fullCompletions: number; latestAlert: NegRiskBundleFillAlert | null }> {
  const tracker = shadowDeps.fillTracker ?? createNegRiskBundleFillTracker();
  const fullConfig: NegRiskBundleConfig = { ...NEGRISK_BUNDLE_DEFAULT_CONFIG, ...shadowDeps.config };
  const allEvents = await shadowDeps.eventsLoader(now);
  const shardTotal = shard?.shardTotal ?? 1;
  const shardIndex = shard?.shardIndex ?? 0;
  const events =
    shardTotal > 1
      ? allEvents.filter((event) => matchesMarketShard(event.id, shardIndex, shardTotal))
      : allEvents;
  let submitted = 0;
  let latestAlert: NegRiskBundleFillAlert | null = null;

  for (const event of events) {
    const priced: PricedEvent | null = await priceEvent(event, {
      clob: shadowDeps.clob,
      feeResolver: shadowDeps.feeResolver,
      strategyName: NEGRISK_BUNDLE_STRATEGY_NAME,
      config: fullConfig,
      implications: noImplications,
    });
    if (!priced) continue;

    const { quote, projection } = priced;
    const direction = quote.direction ?? 'BUY_ALL_YES';
    let legsFilled = 0;

    for (let i = 0; i < quote.legs.length; i += 1) {
      const leg = quote.legs[i];
      const market = event.markets.find((m) => m.conditionId === leg.conditionId);
      const projProb = projection.probabilities[i];
      const fairYes =
        typeof projProb === 'number' && isValidProb(projProb)
          ? projProb
          : Math.min(0.98, Math.max(0.02, direction === 'BUY_ALL_YES' ? leg.askPrice + quote.netEdgePusd : 1 - leg.askPrice - quote.netEdgePusd));

      externalFairByCondition.set(leg.conditionId, {
        fairYes,
        updatedAt: now,
        source: NEGRISK_BUNDLE_STRATEGY_NAME,
      });

      const ok = await safeFireEntry(
        fireEntry,
        {
          conditionId: leg.conditionId,
          question: market?.question ?? `${event.title} — ${leg.outcome}`,
          description: `${event.title} | ${direction} bundle (${quote.legs.length} legs)`,
          endDateIso: market?.endDate ?? null,
          yesTokenId: market?.yesTokenId ?? leg.tokenId,
          noTokenId: market?.noTokenId ?? leg.tokenId,
          pYes: fairYes,
          confidence: 0.82,
          strategyArm: NEGRISK_BUNDLE_STRATEGY_NAME,
          thesis: `[SHADOW] ${direction} bundle netEdge=${(quote.netEdgePusd * 100).toFixed(2)}c profit=$${(quote.guaranteedNetProfitUsd ?? 0).toFixed(2)} shares=${quote.bundleShares ?? 0}`,
          triggerSource: 'anchor-negrisk-bundle',
          hasPrimarySourceOracle: false,
        },
        now,
        'NEGRISK_BUNDLE',
      );
      if (ok) legsFilled += 1;
    }

    const fullyCompleted = legsFilled === quote.legs.length;
    if (fullyCompleted) submitted += 1;
    const alert = tracker.recordAttempt(fullyCompleted);
    if (alert) latestAlert = alert;
  }

  return {
    submitted,
    attempts: tracker.attempts,
    fullCompletions: tracker.fullCompletions,
    latestAlert,
  };
}
