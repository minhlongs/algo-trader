/**
 * Read-only PolyKit NegRisk Arbitrage + L2 WAL Replay Empirical Audit Runner.
 *
 * Uses the canonical `priceEvent` + `bundleableMarkets` (CLOB V2 dynamic fees +
 * multi-level VWAP walking) combined with Polygon on-chain merge/convert gas
 * estimation (`calculateLegGas`) and a bounded public L2 WAL capture + Stage 3
 * replay check (`runPublicL2CaptureDrill` -> `runConnectedWalReplayPipeline`).
 *
 * Strictly read-only: zero private keys, zero order placement.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getMidPrice,
  getOrderBook,
  getPrice,
  type ClobClient,
} from '../polymarket/clob-client';
import { createGammaFeeScheduleResolver } from '../polymarket/fee-schedule-resolver';
import { isFiveMinuteCryptoMarket } from '../polymarket/five-minute-crypto-guard';
import type { GammaEvent, GammaMarket } from '../polymarket/gamma-client';
import { runPublicL2CaptureDrill } from '../polymarket/l2/l2-public-capture-drill';
import { runConnectedWalReplayPipeline } from '../polymarket/l2/l2-wal-replay-pipeline';
import {
  bundleableMarkets,
  noImplications,
  priceEvent,
} from '../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-event-pricer';
import {
  DEFAULT_CONFIG,
  STRATEGY_NAME,
  type NegRiskBundleConfig,
} from '../strategies/polymarket/quant-alpha/negrisk-bundle-arbitrage-types';
import { calculateLegGas } from './profitability/gas-calculator';
import { GasConfigSchema } from './profitability/profitability-types';
import type {
  PolyArbAuditDeps,
  PolyArbAuditOptions,
  PolyArbAuditReport,
  PolyArbAuditVerdict,
  PolyArbEventOpportunity,
  PolyArbL2AuditSummary,
  PolyArbScanSummary,
} from './poly-arb-audit-types';

const DEFAULT_GAMMA_URL = 'https://gamma-api.polymarket.com';

function parseStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((item) => String(item));
  if (typeof val === 'string' && val.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    } catch {
      return [];
    }
  }
  return [];
}

function mapRawGammaMarket(m: Record<string, unknown>): GammaMarket {
  const outcomes = parseStringArray(m['outcomes']);
  const outcomePrices = parseStringArray(m['outcomePrices']);
  const clobTokenIds = parseStringArray(m['clobTokenIds']);
  const yesTokenId = clobTokenIds[0] ?? '';
  const noTokenId = clobTokenIds[1];
  const yesPrice = Number(outcomePrices[0]) || 0;
  const noPrice = Number(outcomePrices[1]) || Math.max(0, 1 - yesPrice);
  const rawNegRisk = m['negRisk'] ?? m['enableNegRisk'];
  const rawResolved = m['resolved'];

  return {
    id: String(m['id'] ?? ''),
    conditionId: String(m['conditionId'] ?? ''),
    question: String(m['question'] ?? ''),
    slug: String(m['slug'] ?? ''),
    outcomes,
    outcomePrices,
    active: Boolean(m['active']),
    closed: Boolean(m['closed']),
    volume: Number(m['volumeNum'] ?? m['volume']) || 0,
    volume24h: Number(m['volume24hr'] ?? m['volume24h']) || 0,
    liquidity: Number(m['liquidityNum'] ?? m['liquidity']) || 0,
    endDate: String(m['endDate'] ?? ''),
    yesTokenId,
    noTokenId,
    yesPrice,
    tokens: [
      ...(yesTokenId ? [{ token_id: yesTokenId, outcome: outcomes[0] ?? 'Yes', price: yesPrice }] : []),
      ...(noTokenId ? [{ token_id: noTokenId, outcome: outcomes[1] ?? 'No', price: noPrice }] : []),
    ],
    ...(typeof rawNegRisk === 'boolean' ? { negRisk: rawNegRisk } : {}),
    ...(typeof rawResolved === 'boolean' ? { resolved: rawResolved } : {}),
  };
}

export async function fetchActiveGammaEvents(
  limit: number,
  gammaUrl = DEFAULT_GAMMA_URL,
): Promise<GammaEvent[]> {
  const base = gammaUrl.replace(/\/+$/, '');
  const url = `${base}/events?active=true&closed=false&limit=${limit}&order=volume24hr&ascending=false`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!resp.ok) throw new Error(`Gamma active events HTTP ${resp.status}`);
  const rawBody: unknown = await resp.json();
  if (!Array.isArray(rawBody)) {
    throw new Error('Gamma active events response is not an array');
  }
  const rows = rawBody as Array<Record<string, unknown>>;
  return rows.map((e) => {
    const rawMarkets = Array.isArray(e['markets']) ? (e['markets'] as Array<Record<string, unknown>>) : [];
    const eventNegRisk = e['negRisk'] === true || e['enableNegRisk'] === true;
    const markets = rawMarkets.map((m) => {
      const mapped = mapRawGammaMarket(m);
      return mapped.negRisk === undefined && eventNegRisk ? { ...mapped, negRisk: true } : mapped;
    });
    return {
      id: String(e['id'] ?? ''),
      title: String(e['title'] ?? ''),
      slug: String(e['slug'] ?? ''),
      markets,
    };
  });
}

function defaultClobClient(): ClobClient {
  return { getOrderBook, getPrice, getMidPrice };
}

function deriveVerdict(
  scan: PolyArbScanSummary,
  l2: PolyArbL2AuditSummary,
): { verdict: PolyArbAuditVerdict; reason: string } {
  if (!l2.skipped && (l2.captureStatus !== 'CAPTURE_READY' || l2.corruptFrames > 0 || !l2.restoreVerified)) {
    return {
      verdict: 'HOLD_CAPTURE_FAILED',
      reason: `L2 capture/replay failed integrity gate (status=${l2.captureStatus}, corruptFrames=${l2.corruptFrames}, restoreVerified=${l2.restoreVerified}, holdReason=${l2.holdReason ?? 'none'}).`,
    };
  }
  if (scan.netPositiveAfterGasCount > 0) {
    return {
      verdict: 'GO',
      reason: `Found ${scan.netPositiveAfterGasCount} NegRisk bundle(s) with positive net profit after CLOB V2 dynamic fees, VWAP slippage, and Polygon gas (best: $${scan.bestNetProfitAfterGasUsd.toFixed(4)}).`,
    };
  }
  return {
    verdict: 'NO_EDGE_AFTER_COSTS',
    reason: `Scanned ${scan.eventsFetched} active events (${scan.negRiskEligibleEvents} NegRisk-eligible); 0 bundles remained net-positive after CLOB V2 dynamic fees, VWAP slippage, and Polygon settlement gas.`,
  };
}

export async function runPolyArbAudit(
  options: PolyArbAuditOptions = {},
  deps: PolyArbAuditDeps = {},
): Promise<PolyArbAuditReport> {
  const now = deps.now ?? Date.now;
  const startedMs = now();
  const eventScanLimit = options.eventScanLimit ?? 50;
  const targetNotionalUsd = options.targetNotionalUsd ?? 100;
  const captureDurationSec = options.captureDurationSec ?? 30;
  const gammaUrl = options.gammaUrl ?? DEFAULT_GAMMA_URL;
  const gasConfig = GasConfigSchema.parse(options.gasConfig ?? {});

  const fetchEvents = deps.fetchActiveEvents ?? fetchActiveGammaEvents;
  const clob = deps.clob ?? defaultClobClient();
  const feeResolver = deps.feeResolver ?? createGammaFeeScheduleResolver({ baseUrl: gammaUrl });

  const events = await fetchEvents(eventScanLimit, gammaUrl);
  const pricingConfig: NegRiskBundleConfig = {
    ...DEFAULT_CONFIG,
    eventScanLimit,
    targetBundleShares: Math.max(1, Math.floor(targetNotionalUsd)),
    minNetProfitUsd: 0.01,
  };

  let negRiskEligibleEvents = 0;
  let excludedFiveMinuteEvents = 0;
  let excludedOutcomeCountEvents = 0;
  const opportunities: PolyArbEventOpportunity[] = [];

  for (const event of events) {
    if (event.markets.some((m) => isFiveMinuteCryptoMarket(m))) {
      excludedFiveMinuteEvents += 1;
      continue;
    }
    const eligibleMarkets = bundleableMarkets(event);
    if (eligibleMarkets.length === 0) continue;
    if (
      eligibleMarkets.length < pricingConfig.minEventOutcomeCount ||
      eligibleMarkets.length > pricingConfig.maxEventOutcomeCount
    ) {
      excludedOutcomeCountEvents += 1;
      continue;
    }
    negRiskEligibleEvents += 1;

    const priced = await priceEvent(event, {
      clob,
      feeResolver,
      strategyName: STRATEGY_NAME,
      config: pricingConfig,
      implications: noImplications,
    });
    if (!priced) continue;

    const { quote } = priced;
    const payoutPerShare = quote.guaranteedPayoutPusd ?? (quote.direction === 'BUY_ALL_NO' ? quote.legs.length - 1 : 1);
    const bundleShares = quote.bundleShares ?? 0;
    const guaranteedNetProfitUsd = quote.guaranteedNetProfitUsd ?? quote.netEdgePusd * bundleShares;
    const estimatedGasUsd = calculateLegGas(
      {
        venue: 'polymarket',
        symbol: event.slug || event.id,
        side: 'buy',
        orderType: 'taker',
        price: quote.totalCostPusd,
        amount: bundleShares,
        settlementType: 'on_chain_settle',
      },
      gasConfig,
    );
    const netProfitAfterGasUsd = Number((guaranteedNetProfitUsd - estimatedGasUsd).toFixed(6));

    opportunities.push({
      eventId: quote.eventId,
      eventTitle: quote.eventTitle,
      direction: quote.direction ?? 'BUY_ALL_YES',
      outcomeCount: quote.legs.length,
      bundleShares,
      guaranteedPayoutPerSharePusd: payoutPerShare,
      totalCostPerSharePusd: quote.totalCostPusd,
      grossSpreadPerSharePusd: Number((payoutPerShare - quote.totalCostPusd).toFixed(6)),
      takerFeePerSharePusd: quote.takerFeePusd,
      netEdgePerSharePusd: quote.netEdgePusd,
      maxSlippageBps: quote.maxSlippageBps ?? 0,
      guaranteedNetProfitUsd: Number(guaranteedNetProfitUsd.toFixed(6)),
      estimatedGasUsd: Number(estimatedGasUsd.toFixed(6)),
      netProfitAfterGasUsd,
      makerOptimisationApplies: quote.makerOptimisationApplies,
    });
  }

  opportunities.sort((a, b) => b.netProfitAfterGasUsd - a.netProfitAfterGasUsd);
  const netPositive = opportunities.filter((o) => o.netProfitAfterGasUsd > 0);
  const scan: PolyArbScanSummary = {
    eventsFetched: events.length,
    negRiskEligibleEvents,
    excludedFiveMinuteEvents,
    excludedOutcomeCountEvents,
    pricedOpportunities: opportunities.length,
    netPositiveAfterGasCount: netPositive.length,
    bestNetProfitAfterGasUsd: netPositive[0]?.netProfitAfterGasUsd ?? 0,
    opportunities,
  };

  let l2: PolyArbL2AuditSummary = {
    skipped: true,
    captureStatus: 'SKIPPED',
    holdReason: null,
    backend: null,
    tokensSubscribed: 0,
    framesWritten: 0,
    corruptFrames: 0,
    restoreVerified: false,
    stepsReplayed: 0,
    simulatedMakerFills: 0,
    simulatedNegRiskRebalances: 0,
    qualifyingMakerFills: 0,
    baseNetPnlPusd: 0,
    stress15xCostCancelNetPnlPusd: 0,
    deflatedSharpe: 0,
  };

  if (!options.skipL2Capture) {
    const captureDrill = deps.runCaptureDrill ?? runPublicL2CaptureDrill;
    const replayPipeline = deps.runWalReplay ?? runConnectedWalReplayPipeline;
    const tempOutDir = await mkdtemp(join(tmpdir(), 'poly-arb-audit-'));
    try {
      const drill = await captureDrill({
        outDir: tempOutDir,
        durationSec: captureDurationSec,
        preferPolyBook: true,
        repoRoot: options.repoRoot,
        gammaUrl,
      });
      const walDir = join(drill.captureDir, 'wal');
      const replay = drill.status === 'CAPTURE_READY'
        ? await replayPipeline(walDir, { provenance: 'EMPIRICAL_VERIFIED' })
        : null;
      l2 = {
        skipped: false,
        captureStatus: drill.status,
        holdReason: drill.holdReason,
        backend: drill.backend,
        tokensSubscribed: drill.tokensSubscribed.length,
        framesWritten:
          replay?.continuity.validFrames ??
          drill.restoreParity.originalContinuity?.validFrames ??
          0,
        corruptFrames:
          replay?.continuity.corruptFrames ??
          drill.restoreParity.originalContinuity?.corruptFrames ??
          0,
        restoreVerified: drill.restoreParity.ok,
        stepsReplayed: replay?.stepsReplayed ?? 0,
        simulatedMakerFills: replay?.simulatedMakerFills ?? 0,
        simulatedNegRiskRebalances: replay?.simulatedNegRiskRebalances ?? 0,
        qualifyingMakerFills: replay?.qualifyingMakerFills ?? 0,
        baseNetPnlPusd: replay?.walkForward.baseNetPnlPusd ?? 0,
        stress15xCostCancelNetPnlPusd: replay?.walkForward.stress15xCostCancelNetPnlPusd ?? 0,
        deflatedSharpe: replay?.walkForward.deflatedSharpe ?? 0,
      };
    } finally {
      if (!options.keepTempDir) {
        await rm(tempOutDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  const finishedMs = now();
  const { verdict, reason } = deriveVerdict(scan, l2);
  return {
    readOnly: true,
    startedAtIso: new Date(startedMs).toISOString(),
    finishedAtIso: new Date(finishedMs).toISOString(),
    durationMs: Math.max(0, finishedMs - startedMs),
    verdict,
    verdictReason: reason,
    scan,
    l2,
  };
}

export { renderPolyArbAuditMarkdown } from './poly-arb-audit-report';
