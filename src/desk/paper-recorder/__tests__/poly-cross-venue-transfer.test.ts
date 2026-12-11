import { describe, expect, it } from 'vitest';
import {
  extractContractFeatures,
  verifyResolutionEquivalence,
} from '../poly-cross-venue-equivalence';
import {
  computeCompositeFairValue,
  computeMicrostructureToxicity,
  computeVenueMicroprice,
} from '../poly-cross-venue-microprice';
import {
  evaluateCrossVenueParity,
  evaluateCrossVenueTransfer,
  evaluateMakerQuoteMaintenance,
} from '../poly-cross-venue-transfer-engine';
import {
  normalizeCexBarrierImplied,
  normalizeDeribitImplied,
  normalizeImpliedRefs,
} from '../poly-cross-venue-implied-adapter';
import type { PolymarketTargetBook, VenueL2Quote } from '../poly-cross-venue-types';

const NOW = 1_765_000_000_000;
const CLOSE = NOW + 48 * 3_600_000;

function makePoly(overrides: Partial<PolymarketTargetBook> = {}): PolymarketTargetBook {
  return {
    conditionId: '0xcross1',
    title: 'Will Bitcoin be above $100,000 by Friday?',
    yesBid: 0.52,
    yesAsk: 0.56,
    yesBidSizeUsd: 1_200,
    yesAskSizeUsd: 1_200,
    closeTimeMs: CLOSE,
    oracleClass: 'EXCHANGE_INDEX',
    yesObi4c: 0.12,
    tapeImbalance: 0.15,
    tapeDominantSide: 'YES',
    observedAtMs: NOW,
    ...overrides,
  };
}

function makeRef(overrides: Partial<VenueL2Quote> = {}): VenueL2Quote {
  return {
    venue: 'kalshi',
    contractId: 'KXBTC-100K',
    title: 'Bitcoin above $100k at Friday close',
    yesBid: 0.61,
    yesAsk: 0.63,
    yesBidSizeUsd: 8_000,
    yesAskSizeUsd: 4_000,
    observedAtMs: NOW - 5_000,
    closeTimeMs: CLOSE + 2 * 3_600_000,
    oracleClass: 'CFTC_REGULATED',
    reliability: 0.95,
    velocityBpsPerMin: 12,
    ...overrides,
  };
}

describe('poly-cross-venue non-candle transfer foundation', () => {
  it('computes volume-weighted L2 microprice and spread-penalized fallback when depth is absent', () => {
    const weighted = computeVenueMicroprice(0.50, 0.54, 9_000, 1_000);
    expect(weighted.usedFallbackMid).toBe(false);
    expect(weighted.microYes).toBeCloseTo(0.536, 3);
    expect(weighted.spreadPenaltyBps).toBe(0);

    const fallback = computeVenueMicroprice(0.50, 0.54, null, null);
    expect(fallback.usedFallbackMid).toBe(true);
    expect(fallback.microYes).toBeCloseTo(0.52, 3);
    expect(fallback.spreadPenaltyBps).toBe(200);
  });

  it('rejects false equivalence traps (polarity, strike, unit, cutoff, subjective oracle, stale quote)', () => {
    const poly = makePoly();
    expect(extractContractFeatures('Will BTC be above $100k?').strikeValue).toBe(100_000);

    expect(
      verifyResolutionEquivalence(poly, makeRef({ title: 'Bitcoin below $100,000 at Friday close' }), { nowMs: NOW })
        .rejectCode,
    ).toBe('POLARITY_MISMATCH');

    expect(
      verifyResolutionEquivalence(poly, makeRef({ title: 'Bitcoin not above $100,000 at Friday close' }), { nowMs: NOW })
        .rejectCode,
    ).toBe('POLARITY_MISMATCH');

    expect(
      verifyResolutionEquivalence(poly, makeRef({ title: 'Bitcoin above $105,000 at Friday close' }), { nowMs: NOW })
        .rejectCode,
    ).toBe('STRIKE_MISMATCH');

    expect(
      verifyResolutionEquivalence(poly, makeRef({ title: 'Bitcoin above 5% gain' }), { nowMs: NOW }).rejectCode,
    ).toBe('UNIT_MISMATCH');

    expect(
      verifyResolutionEquivalence(poly, makeRef({ closeTimeMs: CLOSE + 36 * 3_600_000 }), { nowMs: NOW }).rejectCode,
    ).toBe('CUTOFF_MISMATCH');

    expect(
      verifyResolutionEquivalence(makePoly({ oracleClass: 'UMA_SUBJECTIVE' }), makeRef(), { nowMs: NOW }).rejectCode,
    ).toBe('ORACLE_INCOMPATIBLE');

    expect(
      verifyResolutionEquivalence(poly, makeRef({ observedAtMs: NOW - 120_000 }), { nowMs: NOW }).rejectCode,
    ).toBe('STALE_REF_QUOTE');

    const ok = verifyResolutionEquivalence(poly, makeRef(), { nowMs: NOW });
    expect(ok.equivalent).toBe(true);
    expect(ok.basisBufferBps).toBe(41); // 35 + 3*2h
  });

  it('emits 0%-fee PHUC_KICH_MAKER inside spread on verified cross-venue lag and vetoes toxic flow', () => {
    const poly = makePoly();
    const ref = makeRef();
    const sig = evaluateCrossVenueTransfer(poly, [ref], { nowMs: NOW });
    expect(sig.strategyArm).toBe('cross-venue-price-transfer');
    expect(sig.mode).toBe('PHUC_KICH_MAKER');
    expect(sig.side).toBe('YES');
    expect(sig.makerLimitPrice).not.toBeNull();
    expect(sig.makerLimitPrice!).toBeGreaterThan(poly.yesBid);
    expect(sig.makerLimitPrice!).toBeLessThan(poly.yesAsk);
    expect(sig.transferEdgeBps).toBeGreaterThanOrEqual(180);

    const toxicPoly = makePoly({
      yesObi4c: -0.6,
      tapeDominantSide: 'NO',
      tapeImbalance: -0.55,
    });
    const toxicSig = evaluateCrossVenueTransfer(toxicPoly, [makeRef({ velocityBpsPerMin: -60 })], { nowMs: NOW });
    expect(toxicSig.mode).toBe('BAT_CHIEN');
    expect(toxicSig.toxicity.veto).toBe(true);
    expect(toxicSig.vetoReason).toContain('TOXICITY_VETO');
  });

  it('weights fresher and deeper reference venues higher in composite fair value', () => {
    const poly = makePoly();
    const freshDeep = makeRef({ venue: 'kalshi', yesBid: 0.64, yesAsk: 0.66, yesBidSizeUsd: 10_000, yesAskSizeUsd: 10_000, observedAtMs: NOW - 2_000 });
    const olderThin = makeRef({ venue: 'deribit_implied', yesBid: 0.56, yesAsk: 0.58, yesBidSizeUsd: 500, yesAskSizeUsd: 500, observedAtMs: NOW - 60_000 });
    const v1 = verifyResolutionEquivalence(poly, freshDeep, { nowMs: NOW });
    const v2 = verifyResolutionEquivalence(poly, olderThin, { nowMs: NOW });
    const comp = computeCompositeFairValue([{ quote: freshDeep, verdict: v1 }, { quote: olderThin, verdict: v2 }], NOW);
    expect(comp.fairProbYes).not.toBeNull();
    expect(comp.fairProbYes!).toBeGreaterThan(0.64);
  });

  it('detects structural parity violations (complementary sum, monotonic ladder, Frechet bounds)', () => {
    const comp = evaluateCrossVenueParity({ kind: 'COMPLEMENTARY_SUM', polyPrice: 0.44, refPriceA: 0.50 });
    expect(comp.violated).toBe(true);
    expect(comp.side).toBe('YES');
    expect(comp.edgeBps).toBe(500);

    const ladder = evaluateCrossVenueParity({ kind: 'MONOTONIC_LADDER', polyPrice: 0.52, refPriceA: 0.46 });
    expect(ladder.violated).toBe(true);
    expect(ladder.side).toBe('NO');

    const frechetUp = evaluateCrossVenueParity({ kind: 'FRECHET_CONJUNCTION', polyPrice: 0.45, refPriceA: 0.40, refPriceB: 0.60 });
    expect(frechetUp.violated).toBe(true);
    expect(frechetUp.side).toBe('NO');

    const frechetOk = evaluateCrossVenueParity({ kind: 'FRECHET_CONJUNCTION', polyPrice: 0.30, refPriceA: 0.40, refPriceB: 0.60 });
    expect(frechetOk.violated).toBe(false);
  });

  it('cancels or reprices resting Maker quotes when reference venue erodes edge or turns stale', () => {
    const keep = evaluateMakerQuoteMaintenance({
      side: 'YES',
      restingLimitPrice: 0.54,
      initialEdgeBps: 500,
      currentFairProbYes: 0.60,
      basisBufferBps: 40,
      refQuoteAgeMs: 5_000,
      toxicityScore: 0.1,
    });
    expect(keep.decision).toBe('KEEP');

    const cancelEroded = evaluateMakerQuoteMaintenance({
      side: 'YES',
      restingLimitPrice: 0.54,
      initialEdgeBps: 500,
      currentFairProbYes: 0.56,
      basisBufferBps: 40,
      refQuoteAgeMs: 5_000,
      toxicityScore: 0.1,
    });
    expect(cancelEroded.decision).toBe('CANCEL_ADVERSE');

    const cancelStale = evaluateMakerQuoteMaintenance({
      side: 'YES',
      restingLimitPrice: 0.54,
      initialEdgeBps: 500,
      currentFairProbYes: 0.62,
      basisBufferBps: 40,
      refQuoteAgeMs: 120_000,
      toxicityScore: 0.1,
    });
    expect(cancelStale.decision).toBe('CANCEL_ADVERSE');

    const tox = computeMicrostructureToxicity(makePoly({ yesObi4c: -0.5, tapeDominantSide: 'NO', tapeImbalance: -0.5 }), 'YES', -50);
    expect(tox.veto).toBe(true);
  });

  it('closes adversarial traps: cross-asset underlying, cut vs hike/negation, signed pct, tight 1-tick spread, and NaN/null fail-closed', () => {
    // Cross-asset underlying mismatch (BTC vs ETH at same strike)
    expect(
      verifyResolutionEquivalence(
        makePoly({ title: 'Will BTC be above $4,000 by Friday?' }),
        makeRef({ title: 'ETH above $4,000 by Friday' }),
        { nowMs: NOW },
      ).rejectCode,
    ).toBe('UNDERLYING_MISMATCH');

    // Cut vs Hike and Cut vs Not Cut
    expect(
      verifyResolutionEquivalence(
        makePoly({ title: 'Will Fed cut 25 bps?' }),
        makeRef({ title: 'Fed hike 25 bps' }),
        { nowMs: NOW },
      ).rejectCode,
    ).toBe('POLARITY_MISMATCH');
    expect(
      verifyResolutionEquivalence(
        makePoly({ title: 'Will Fed cut 25 bps?' }),
        makeRef({ title: 'Fed will not cut 25 bps' }),
        { nowMs: NOW },
      ).rejectCode,
    ).toBe('POLARITY_MISMATCH');

    // Signed percentage & currency-less index strikes
    expect(
      verifyResolutionEquivalence(
        makePoly({ title: 'Will GDP be above -0.5%?' }),
        makeRef({ title: 'GDP above 0.5%' }),
        { nowMs: NOW },
      ).rejectCode,
    ).toBe('STRIKE_MISMATCH');
    expect(
      verifyResolutionEquivalence(
        makePoly({ title: 'Will S&P 500 be above 6,000?' }),
        makeRef({ title: 'S&P 500 above 5,500' }),
        { nowMs: NOW },
      ).rejectCode,
    ).toBe('STRIKE_MISMATCH');

    // Null closeTimeMs fails closed
    expect(
      verifyResolutionEquivalence(makePoly({ closeTimeMs: null }), makeRef(), { nowMs: NOW }).rejectCode,
    ).toBe('CUTOFF_MISMATCH');

    // Tight 1-tick spread never emits PHUC_KICH_MAKER with makerLimitPrice >= sideAsk
    const tightBook = makePoly({ yesBid: 0.500, yesAsk: 0.502 });
    const tightSig = evaluateCrossVenueTransfer(tightBook, [makeRef()], { nowMs: NOW, tickSize: 0.002 });
    if (tightSig.mode === 'PHUC_KICH_MAKER') {
      expect(tightSig.makerLimitPrice!).toBeLessThan(tightBook.yesAsk);
    }

    // NaN inputs fail closed to CANCEL_ADVERSE / BAT_CHIEN
    expect(
      evaluateMakerQuoteMaintenance({
        side: 'YES',
        restingLimitPrice: 0.54,
        initialEdgeBps: 500,
        currentFairProbYes: Number.NaN,
        basisBufferBps: 40,
        refQuoteAgeMs: 1_000,
        toxicityScore: 0.1,
      }).decision,
    ).toBe('CANCEL_ADVERSE');

    const badTarget = evaluateCrossVenueTransfer(makePoly({ yesBid: Number.NaN }), [makeRef()], { nowMs: NOW });
    expect(badTarget.mode).toBe('BAT_CHIEN');
    expect(badTarget.vetoReason).toBe('INVALID_TARGET_BOOK');
  });
});

describe('poly-cross-venue-implied-adapter: non-candle Deribit/CEX normalization', () => {
  it('normalizes Deribit implied volatility with strict freshness validation', () => {
    const freshDeribit = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.60,
      yesAsk: 0.64,
      yesBidSizeUsd: 5_000,
      yesAskSizeUsd: 3_000,
      observedAtMs: NOW - 10_000,
      closeTimeMs: CLOSE,
      velocityBpsPerMin: 15,
    };

    const normalized = normalizeDeribitImplied(freshDeribit, NOW);
    expect(normalized).not.toBeNull();
    expect(normalized!.venue).toBe('deribit_implied');
    expect(normalized!.contractId).toBe('BTC_USDC-31DEC25-100000-C');
    expect(normalized!.oracleClass).toBe('EXCHANGE_INDEX');
    expect(normalized!.reliability).toBe(0.9);
    expect(normalized!.velocityBpsPerMin).toBe(15);
  });

  it('rejects stale Deribit quotes (>120s old)', () => {
    const staleDeribit = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW - 130_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeDeribitImplied(staleDeribit, NOW)).toBeNull();
  });

  it('rejects invalid Deribit probabilities (out of bounds)', () => {
    const invalidProb = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 1.05,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW - 10_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeDeribitImplied(invalidProb, NOW)).toBeNull();
  });

  it('normalizes CEX barrier options with strict freshness validation', () => {
    const freshCex = {
      symbol: 'BINANCE_BTCUSD_BARRIER_100K_APR25',
      title: 'Bitcoin above $100k at Friday close',
      barrierProbYes: 0.58,
      yesBid: 0.56,
      yesAsk: 0.60,
      yesBidSizeUsd: 8_000,
      yesAskSizeUsd: 6_000,
      observedAtMs: NOW - 15_000,
      closeTimeMs: CLOSE,
      velocityBpsPerMin: 8,
    };

    const normalized = normalizeCexBarrierImplied(freshCex, NOW);
    expect(normalized).not.toBeNull();
    expect(normalized!.venue).toBe('cex_barrier_implied');
    expect(normalized!.contractId).toBe('BINANCE_BTCUSD_BARRIER_100K_APR25');
    expect(normalized!.oracleClass).toBe('EXCHANGE_INDEX');
    expect(normalized!.reliability).toBe(0.85);
    expect(normalized!.velocityBpsPerMin).toBe(8);
  });

  it('rejects stale CEX barrier quotes (>120s old)', () => {
    const staleCex = {
      symbol: 'BINANCE_BTCUSD_BARRIER_100K_APR25',
      title: 'Bitcoin above $100k at Friday close',
      barrierProbYes: 0.58,
      yesBid: 0.56,
      yesAsk: 0.60,
      observedAtMs: NOW - 150_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeCexBarrierImplied(staleCex, NOW)).toBeNull();
  });

  it('batch normalizes mixed Deribit and CEX inputs, rejecting invalid silently', () => {
    const mixedInputs = [
      {
        symbol: 'BTC_USDC-31DEC25-100000-C',
        title: 'Bitcoin above $100k at Friday close',
        impliedProbYes: 0.62,
        yesBid: 0.60,
        yesAsk: 0.64,
        observedAtMs: NOW - 10_000,
        closeTimeMs: CLOSE,
      },
      {
        symbol: 'BINANCE_BTCUSD_BARRIER_100K_APR25',
        title: 'Bitcoin above $100k at Friday close',
        barrierProbYes: 0.58,
        yesBid: 0.56,
        yesAsk: 0.60,
        observedAtMs: NOW - 15_000,
        closeTimeMs: CLOSE,
      },
      {
        symbol: 'STALE_QUOTE',
        title: 'Bitcoin above $100k at Friday close',
        impliedProbYes: 0.65,
        yesBid: 0.63,
        yesAsk: 0.67,
        observedAtMs: NOW - 200_000,
        closeTimeMs: CLOSE,
      },
    ];

    const refs = normalizeImpliedRefs(mixedInputs, NOW);
    expect(refs).toHaveLength(2);
    expect(refs[0].venue).toBe('deribit_implied');
    expect(refs[1].venue).toBe('cex_barrier_implied');
  });

  it('integrates implied refs into cross-venue transfer engine', () => {
    const poly = makePoly();
    const deribitRef = normalizeDeribitImplied(
      {
        symbol: 'BTC_USDC-31DEC25-100000-C',
        title: 'Bitcoin above $100k at Friday close',
        impliedProbYes: 0.62,
        yesBid: 0.60,
        yesAsk: 0.64,
        observedAtMs: NOW - 10_000,
        closeTimeMs: CLOSE,
      },
      NOW,
    )!;

    const signal = evaluateCrossVenueTransfer(poly, [deribitRef], { nowMs: NOW });
    expect(signal.mode).not.toBe('BAT_CHIEN');
    expect(signal.eligibleRefCount).toBe(1);
  });

  it('rejects NaN timestamps and invalid maxQuoteAgeMs', () => {
    const validInput = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW - 10_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeDeribitImplied(validInput, Number.NaN)).toBeNull();
    expect(normalizeDeribitImplied(validInput, NOW, Number.NaN)).toBeNull();
    expect(normalizeDeribitImplied(validInput, NOW, 0)).toBeNull();
    expect(normalizeDeribitImplied(validInput, NOW, -1000)).toBeNull();
  });

  it('rejects future-dated quotes (observedAtMs > nowMs)', () => {
    const futureQuote = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW + 10_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeDeribitImplied(futureQuote, NOW)).toBeNull();
  });

  it('rejects NaN implied probabilities and invalid bid/ask bounds', () => {
    const nanProb = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: Number.NaN,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW - 10_000,
      closeTimeMs: CLOSE,
    };
    expect(normalizeDeribitImplied(nanProb, NOW)).toBeNull();

    const zeroProb = { ...nanProb, impliedProbYes: 0 };
    expect(normalizeDeribitImplied(zeroProb, NOW)).toBeNull();

    const invalidBidAsk = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.65,
      yesAsk: 0.60,
      observedAtMs: NOW - 10_000,
      closeTimeMs: CLOSE,
    };
    expect(normalizeDeribitImplied(invalidBidAsk, NOW)).toBeNull();
  });

  it('rejects invalid CEX barrier probabilities', () => {
    const invalidCex = {
      symbol: 'BINANCE_BTCUSD_BARRIER_100K_APR25',
      title: 'Bitcoin above $100k at Friday close',
      barrierProbYes: 1.05,
      yesBid: 0.56,
      yesAsk: 0.60,
      observedAtMs: NOW - 15_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeCexBarrierImplied(invalidCex, NOW)).toBeNull();
  });

  it('handles custom maxQuoteAgeMs and optional field defaults', () => {
    const input = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW - 200_000,
      closeTimeMs: CLOSE,
    };

    expect(normalizeDeribitImplied(input, NOW, 300_000)).not.toBeNull();

    const minimalInput = {
      symbol: 'BTC_USDC-31DEC25-100000-C',
      title: 'Bitcoin above $100k at Friday close',
      impliedProbYes: 0.62,
      yesBid: 0.60,
      yesAsk: 0.64,
      observedAtMs: NOW - 10_000,
      closeTimeMs: CLOSE,
    };
    const normalized = normalizeDeribitImplied(minimalInput, NOW);
    expect(normalized!.yesBidSizeUsd).toBeNull();
    expect(normalized!.velocityBpsPerMin).toBe(0);
  });
});
