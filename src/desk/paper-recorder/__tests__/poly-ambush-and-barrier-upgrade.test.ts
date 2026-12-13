import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  computeAmbushTtlMs,
  computeCompetitiveAmbushLimitPrice,
  listMakerAmbushes,
  placeMakerAmbush,
  shouldCancelAdverseAmbush,
  sweepAndFillMakerAmbushes,
} from '../poly-binh-phap-ambush';
import {
  BARRIER_MAX_TENOR_HOURS,
  BARRIER_MIN_TENOR_HOURS,
  computeAnchoredAnnualizedVol,
  isBarrierOwnedTrade,
  isEligibleBarrierTenor,
} from '../poly-barrier-vol-anchor';
import { computeCryptoBarrierProbYes } from '../poly-realtime-streamer';

describe('Workpiece 3: PHỤC_KÍCH_MAKER & barrier-vol-quant upgrades', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 13, 10, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-wp3-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('computeAmbushTtlMs (dynamic 4h–12h TTL)', () => {
    it('defaults to 6h when hoursToExpiry is unknown or invalid', () => {
      expect(computeAmbushTtlMs()).toBe(6 * 3_600_000);
      expect(computeAmbushTtlMs(undefined)).toBe(6 * 3_600_000);
      expect(computeAmbushTtlMs(null)).toBe(6 * 3_600_000);
      expect(computeAmbushTtlMs(0)).toBe(6 * 3_600_000);
      expect(computeAmbushTtlMs(Number.NaN)).toBe(6 * 3_600_000);
    });

    it('scales between 4h and 12h for expiries >= 8h', () => {
      expect(computeAmbushTtlMs(8)).toBe(14_400_000); // 4h
      expect(computeAmbushTtlMs(16)).toBe(8 * 3_600_000); // 8h
      expect(computeAmbushTtlMs(24)).toBe(43_200_000); // 12h
      expect(computeAmbushTtlMs(120)).toBe(43_200_000); // capped at 12h
    });

    it('caps at 50% of remaining expiry if < 8h with 30m floor', () => {
      expect(computeAmbushTtlMs(6)).toBe(3 * 3_600_000); // 3h
      expect(computeAmbushTtlMs(4)).toBe(2 * 3_600_000); // 2h
      expect(computeAmbushTtlMs(0.5)).toBe(30 * 60_000); // 30m floor
    });
  });

  describe('computeCompetitiveAmbushLimitPrice (bestBid + 1 tick post-only clamp)', () => {
    it('steps 1 tick above bestBid when within fairProb - minEdge and below bestAsk', () => {
      const price = computeCompetitiveAmbushLimitPrice({
        bestBid: 0.42,
        bestAsk: 0.48,
        fairProb: 0.55,
        minEdge: 0.06,
      });
      expect(price).toBe(0.43);
    });

    it('caps at fairProb - minEdge so minimum edge is preserved', () => {
      const price = computeCompetitiveAmbushLimitPrice({
        bestBid: 0.48,
        bestAsk: 0.52,
        fairProb: 0.54,
        minEdge: 0.06,
      });
      expect(price).toBe(0.48);
    });

    it('clamps strictly to bestAsk - 0.01 so it remains post-only Maker and never crosses spread', () => {
      const price = computeCompetitiveAmbushLimitPrice({
        bestBid: 0.45,
        bestAsk: 0.46,
        fairProb: 0.60,
        minEdge: 0.06,
      });
      expect(price).toBe(0.45);
      expect(price).toBeLessThan(0.46);
    });
  });

  describe('shouldCancelAdverseAmbush (noise-resistant CANCEL_ADVERSE)', () => {
    it('ignores 1-tick noise below max(150 bps, 50% initialEdge)', () => {
      // initialEdge = 0.56 - 0.46 = 0.10 -> threshold = max(0.015, 0.05) = 0.05
      const check = shouldCancelAdverseAmbush({
        side: 'YES',
        entryFairProbYes: 0.56,
        currentFairProbYes: 0.55, // 1-tick (100 bps) noise
        restingLimitPrice: 0.46,
      });
      expect(check.cancel).toBe(false);
      expect(check.threshold).toBeCloseTo(0.05, 4);
    });

    it('cancels when adverse fair-value move exceeds max(150 bps, 50% initialEdge)', () => {
      const check = shouldCancelAdverseAmbush({
        side: 'YES',
        entryFairProbYes: 0.56,
        currentFairProbYes: 0.50, // 600 bps > 500 bps threshold
        restingLimitPrice: 0.46,
      });
      expect(check.cancel).toBe(true);
      expect(check.reason).toBe('adverse_fair_value_move');
    });

    it('keeps resting ambush alive during sweepAndFillMakerAmbushes on tiny 1-tick fair-value jitter', async () => {
      const amb = placeMakerAmbush(store, {
        conditionId: '0xnoise1',
        question: 'Will BTC close above 100k?',
        tokenId: 'tok-noise-yes',
        side: 'YES',
        limitPrice: 0.46,
        currentBestBid: 0.45,
        currentBestAsk: 0.49,
        sizeUsd: 15,
        estProbYes: 0.56,
        confidence: 0.75,
        strategyArm: 'macro-consensus-arb',
        theme: 'crypto',
        thesis: 'Resting bid should survive 1-tick fair-value jitter',
        hoursToExpiry: 20,
        nowMs: now,
      });
      expect(amb.expires_at - amb.created_at).toBe(10 * 3_600_000); // 50% of 20h = 10h

      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        quoteProbe: async () => ({
          bestAsk: 0.48,
          lowestPrintSincePlacement: 0.48,
          currentFairProbYes: 0.545, // 150 bps jitter < 500 bps threshold
          refQuoteAgeMs: 1_000,
          toxicityScore: 0.2,
        }),
      });
      expect(filled).toHaveLength(0);
      const stillResting = listMakerAmbushes(store, { restingOnly: true, nowMs: now + 60_000 });
      expect(stillResting).toHaveLength(1);
      expect(stillResting[0].id).toBe(amb.id);
    });
  });

  describe('placeMakerAmbush anti-churn (no self-cancellation within 1 tick)', () => {
    it('keeps existing resting ambush when re-posted within 1 tick on same condition_id + side', () => {
      const first = placeMakerAmbush(store, {
        conditionId: '0xchurn1',
        question: 'Will ETH hold 3000?',
        tokenId: 'tok-churn-yes',
        side: 'YES',
        limitPrice: 0.45,
        currentBestAsk: 0.49,
        sizeUsd: 15,
        estProbYes: 0.56,
        confidence: 0.75,
        strategyArm: 'macro-consensus-arb',
        theme: 'crypto',
        thesis: 'Initial resting maker ambush order',
        nowMs: now,
      });

      const second = placeMakerAmbush(store, {
        conditionId: '0xchurn1',
        question: 'Will ETH hold 3000?',
        tokenId: 'tok-churn-yes',
        side: 'YES',
        limitPrice: 0.46, // within 1 tick (0.01)
        currentBestAsk: 0.49,
        sizeUsd: 15,
        estProbYes: 0.56,
        confidence: 0.75,
        strategyArm: 'macro-consensus-arb',
        theme: 'crypto',
        thesis: 'Re-evaluated within 1 tick should not churn',
        nowMs: now + 120_000,
      });

      expect(second.id).toBe(first.id);
      expect(second.limit_price).toBe(0.45);
      const all = listMakerAmbushes(store, { restingOnly: false, nowMs: now + 120_000 });
      expect(all.filter((r) => r.condition_id === '0xchurn1')).toHaveLength(1);
    });
  });

  describe('barrier-vol-quant tenor cap (6h–72h) & anchored volatility', () => {
    it('rejects 466h and 2h tenors and accepts 6h–72h', () => {
      expect(BARRIER_MIN_TENOR_HOURS).toBe(6);
      expect(BARRIER_MAX_TENOR_HOURS).toBe(72);

      expect(isEligibleBarrierTenor(466).eligible).toBe(false);
      expect(isEligibleBarrierTenor(72.5).eligible).toBe(false);
      expect(isEligibleBarrierTenor(2).eligible).toBe(false);
      expect(isEligibleBarrierTenor(5.9).eligible).toBe(false);
      expect(isEligibleBarrierTenor(0).eligible).toBe(false);

      expect(isEligibleBarrierTenor(6).eligible).toBe(true);
      expect(isEligibleBarrierTenor(24).eligible).toBe(true);
      expect(isEligibleBarrierTenor(72).eligible).toBe(true);
    });

    it('anchors quiet sigma1m with 24h Parkinson vol, blends Deribit IV, and applies Student-t fat-tail multiplier', () => {
      // Quiet 1m realized vol (~20% annualized)
      const quietSigma1m = 0.20 / Math.sqrt(525_600);
      // 24h range 95k -> 105k (~10% range -> Parkinson annualized ~115%)
      const res = computeAnchoredAnnualizedVol({
        sigma1m: quietSigma1m,
        high24h: 105_000,
        low24h: 95_000,
        impliedVolAnnual: 0.80,
        studentTDof: 5,
      });

      expect(res.sigma1mAnnual).toBeCloseTo(0.20, 2);
      expect(res.parkinson24hAnnual).not.toBeNull();
      expect(res.parkinson24hAnnual!).toBeGreaterThan(1.0);
      expect(res.fatTailMultiplier).toBeCloseTo(Math.sqrt(5 / 3), 3);
      // Blended realized (~1.15) + IV (0.80) -> ~0.975 * 1.291 -> ~1.26
      expect(res.annualVol).toBeGreaterThan(1.1);
      expect(res.annualVol).toBeLessThanOrEqual(2.0);

      // Anchored barrier touch prob must be higher than raw quiet sigma1m
      const spec = {
        asset: 'BTC' as const,
        strike: 108_000,
        direction: 'ABOVE' as const,
        hoursLeft: 24,
        isTouchBarrier: true,
      };
      const rawProb = computeCryptoBarrierProbYes(spec, 100_000, quietSigma1m)!;
      const anchoredProb = computeCryptoBarrierProbYes(spec, 100_000, quietSigma1m, {
        high24h: 105_000,
        low24h: 95_000,
        impliedVolAnnual: 0.80,
        studentTDof: 5,
      })!;
      expect(anchoredProb).toBeGreaterThan(rawProb);
    });

    it('identifies barrier-vol-quant ownership via isBarrierOwnedTrade', () => {
      expect(isBarrierOwnedTrade({ strategy: 'barrier-vol-quant' })).toBe(true);
      expect(isBarrierOwnedTrade({ strategy_arm: 'barrier-vol-quant' })).toBe(true);
      expect(isBarrierOwnedTrade({ source: 'ws-barrier-quant' })).toBe(true);
      expect(isBarrierOwnedTrade({ strategy: 'endgame-bond', source: 'qwen' })).toBe(false);
      expect(isBarrierOwnedTrade(null)).toBe(false);
    });
  });
});
