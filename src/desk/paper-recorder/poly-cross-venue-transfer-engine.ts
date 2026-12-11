/**
 * poly-cross-venue-transfer-engine.ts — Non-Candle Cross-Venue Price-Transfer Engine (< 190 LOC).
 *
 * Orchestrates:
 * - Engine A: Lead-lag & liquidity-weighted fair-value transfer (Kalshi/Deribit/CEX -> Polymarket)
 * - Engine B: Structural no-arbitrage parity (complementary sum, monotonic ladder, Frechet bounds)
 * - Engine C: 0%-fee Maker-first quoting, toxicity veto, and auto-cancel quote maintenance
 */

import { verifyResolutionEquivalence } from './poly-cross-venue-equivalence';
import {
  computeCompositeFairValue,
  computeMicrostructureToxicity,
  computeVenueMicroprice,
} from './poly-cross-venue-microprice';
import type {
  CrossVenueTransferSignal,
  EquivalenceRejectCode,
  PolymarketTargetBook,
  VenueL2Quote,
} from './poly-cross-venue-types';
export { evaluateCrossVenueParity, evaluateMakerQuoteMaintenance } from './poly-cross-venue-parity-and-maintenance';

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;

function batChien(
  conditionId: string,
  vetoReason: string,
  extra: Partial<CrossVenueTransferSignal> = {},
): CrossVenueTransferSignal {
  return {
    conditionId,
    strategyArm: 'cross-venue-price-transfer',
    mode: 'BAT_CHIEN',
    side: null,
    fairProbYes: null,
    polyMicroYes: 0.5,
    transferEdgeBps: 0,
    basisBufferBps: 0,
    makerLimitPrice: null,
    toxicity: { toxicityScore: 0, veto: false, reasons: [] },
    eligibleRefCount: 0,
    vetoReason,
    ...extra,
  };
}

export interface TransferEngineOpts {
  nowMs?: number;
  maxQuoteAgeMs?: number;
  maxCloseDeltaHours?: number;
  minMakerEdgeBps?: number;
  minTakerEdgeBps?: number;
  takerFeeAndSlipBps?: number;
  toxicityVetoThreshold?: number;
  tickSize?: number;
}

/**
 * Engine A + Engine C: Evaluates a Polymarket target book against one or more reference venue L2 quotes.
 * Defaults to 0%-fee PHUC_KICH_MAKER inside spread; vetoes on equivalence failure or high toxicity.
 */
export function evaluateCrossVenueTransfer(
  target: PolymarketTargetBook,
  refs: readonly VenueL2Quote[],
  opts: TransferEngineOpts = {},
): CrossVenueTransferSignal {
  const nowMs = opts.nowMs ?? target.observedAtMs;
  const minMakerEdgeBps = opts.minMakerEdgeBps ?? 180;
  const minTakerEdgeBps = opts.minTakerEdgeBps ?? 320;
  const takerFeeAndSlipBps = opts.takerFeeAndSlipBps ?? 150;
  const tickSize = opts.tickSize ?? 0.002;

  if (
    !Number.isFinite(target.yesBid) ||
    !Number.isFinite(target.yesAsk) ||
    target.yesBid <= 0 ||
    target.yesAsk >= 1 ||
    target.yesAsk < target.yesBid
  ) {
    return batChien(target.conditionId, 'INVALID_TARGET_BOOK');
  }

  const polyMp = computeVenueMicroprice(
    target.yesBid,
    target.yesAsk,
    target.yesBidSizeUsd,
    target.yesAskSizeUsd,
  );

  const verified: Array<{ quote: VenueL2Quote; verdict: ReturnType<typeof verifyResolutionEquivalence> }> = [];
  const rejectedCodes: EquivalenceRejectCode[] = [];
  for (const ref of refs) {
    const verdict = verifyResolutionEquivalence(target, ref, {
      nowMs,
      maxQuoteAgeMs: opts.maxQuoteAgeMs,
      maxCloseDeltaHours: opts.maxCloseDeltaHours,
    });
    if (verdict.equivalent) verified.push({ quote: ref, verdict });
    else if (verdict.rejectCode) rejectedCodes.push(verdict.rejectCode);
  }

  const composite = computeCompositeFairValue(verified, nowMs);
  if (composite.fairProbYes === null || verified.length === 0) {
    return batChien(
      target.conditionId,
      rejectedCodes.length > 0 ? `EQUIVALENCE_REJECTED(${rejectedCodes[0]})` : 'NO_ELIGIBLE_REF_QUOTES',
      { polyMicroYes: polyMp.microYes },
    );
  }

  const rawYesEdgeBps = Math.round((composite.fairProbYes - polyMp.microYes) * 10_000);
  const side: 'YES' | 'NO' = rawYesEdgeBps >= 0 ? 'YES' : 'NO';
  const grossEdgeBps = Math.abs(rawYesEdgeBps);
  const totalBufferBps = composite.maxBasisBufferBps + composite.totalSpreadPenaltyBps;
  const netMakerEdgeBps = grossEdgeBps - totalBufferBps;

  const toxicity = computeMicrostructureToxicity(target, side, composite.weightedVelocityBpsPerMin, {
    vetoThreshold: opts.toxicityVetoThreshold,
  });
  if (toxicity.veto) {
    return batChien(target.conditionId, `TOXICITY_VETO(${toxicity.reasons.join(',')})`, {
      side,
      fairProbYes: composite.fairProbYes,
      polyMicroYes: polyMp.microYes,
      transferEdgeBps: netMakerEdgeBps,
      basisBufferBps: totalBufferBps,
      toxicity,
      eligibleRefCount: verified.length,
    });
  }

  const sideFair = side === 'YES' ? composite.fairProbYes : 1 - composite.fairProbYes;
  const sideBid = side === 'YES' ? target.yesBid : r4(1 - target.yesAsk);
  const sideAsk = side === 'YES' ? target.yesAsk : r4(1 - target.yesBid);
  const maxMakerLimit = r4(sideFair - (minMakerEdgeBps + totalBufferBps) / 10_000);
  const passiveCap = r4(sideAsk - tickSize);
  const makerLimit =
    sideBid + tickSize <= passiveCap
      ? r4(clamp(Math.min(passiveCap, maxMakerLimit), sideBid + tickSize, passiveCap))
      : sideBid < sideAsk && sideBid <= maxMakerLimit
        ? r4(sideBid)
        : null;
  const realizedMakerEdgeBps = makerLimit !== null ? Math.round((sideFair - makerLimit) * 10_000) - totalBufferBps : -1;

  if (
    makerLimit !== null &&
    makerLimit < sideAsk &&
    netMakerEdgeBps >= minMakerEdgeBps &&
    makerLimit >= 0.02 &&
    makerLimit <= 0.96 &&
    realizedMakerEdgeBps >= minMakerEdgeBps - 5
  ) {
    return {
      conditionId: target.conditionId,
      strategyArm: 'cross-venue-price-transfer',
      mode: 'PHUC_KICH_MAKER',
      side,
      fairProbYes: composite.fairProbYes,
      polyMicroYes: polyMp.microYes,
      transferEdgeBps: realizedMakerEdgeBps,
      basisBufferBps: totalBufferBps,
      makerLimitPrice: makerLimit,
      toxicity,
      eligibleRefCount: verified.length,
      vetoReason: null,
    };
  }

  const netTakerEdgeBps = Math.round((sideFair - sideAsk) * 10_000) - totalBufferBps - takerFeeAndSlipBps;
  if (netTakerEdgeBps >= minTakerEdgeBps) {
    return {
      conditionId: target.conditionId,
      strategyArm: 'cross-venue-price-transfer',
      mode: 'HOA_CONG_TAKER',
      side,
      fairProbYes: composite.fairProbYes,
      polyMicroYes: polyMp.microYes,
      transferEdgeBps: netTakerEdgeBps,
      basisBufferBps: totalBufferBps,
      makerLimitPrice: null,
      toxicity,
      eligibleRefCount: verified.length,
      vetoReason: null,
    };
  }

  return batChien(target.conditionId, `EDGE_BELOW_FLOOR(${netMakerEdgeBps}bps<${minMakerEdgeBps}bps)`, {
    side,
    fairProbYes: composite.fairProbYes,
    polyMicroYes: polyMp.microYes,
    transferEdgeBps: netMakerEdgeBps,
    basisBufferBps: totalBufferBps,
    toxicity,
    eligibleRefCount: verified.length,
  });
}
