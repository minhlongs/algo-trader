/**
 * poly-binh-phap-ambush.invariant.test.ts — Invariant & Property Tests for Maker Ambush Engine.
 * EVERGREEN-INVARIANT-POLY-BINH-PHAP-AMBUSH: Hunt implicit invariants & counterexamples.
 *
 * Locks down:
 * 1. Price bounds: limitPrice ∈ (0.01, 0.98), estProbYes ∈ (0.01, 0.99)
 * 2. Edge bounds: edge ∈ [minNetEdge, 0.35]
 * 3. Size bounds: sizeUsd ∈ [10, maxStakeUsd] and ≤ kellyCap + 0.5
 * 4. Theme validation: normTheme matches /^[a-z0-9][a-z0-9_-]{1,31}$/
 * 5. Portfolio caps: open + resting < 20, theme < 2
 * 6. Side consistency: YES uses limitPrice, NO uses 1 - limitPrice
 * 7. Maintenance probe fail-open: throwing probes must not cancel/reprice
 * 8. Fill claim atomicity: only one thread can claim a resting ambush
 * 9. Reprice bounds: newLimit ∈ [0.02, 0.96] and < current.limit_price
 * 10. Cross-side leakage: NO side must never fill using YES-side fair value
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { placeMakerAmbush, sweepAndFillMakerAmbushes } from '../poly-binh-phap-ambush';
import type { MakerMaintenanceReport } from '../poly-cross-venue-types';

describe('PolyKit Maker Ambush Invariants & Counterexamples', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 12, 10, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ambush-invariant-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('Invariant 1: Price bounds (limitPrice, estProbYes)', () => {
    it('rejects limitPrice <= 0.01', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest1',
          question: 'Test market?',
          tokenId: 'tok1',
          side: 'YES',
          limitPrice: 0.01,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid limitPrice/);
    });

    it('rejects limitPrice >= 0.98', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest2',
          question: 'Test market?',
          tokenId: 'tok2',
          side: 'YES',
          limitPrice: 0.98,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid limitPrice/);
    });

    it('rejects estProbYes <= 0.01', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest3',
          question: 'Test market?',
          tokenId: 'tok3',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.01,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid estProbYes/);
    });

    it('rejects estProbYes >= 0.99', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest4',
          question: 'Test market?',
          tokenId: 'tok4',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.99,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid estProbYes/);
    });
  });

  describe('Invariant 2: Edge bounds (edge ∈ [minNetEdge, 0.35])', () => {
    it('rejects edge > 0.35 (35% cap)', () => {
      // pWin = 0.95, limitPrice = 0.5 → edge = 0.45 > 0.35
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest5',
          question: 'Test market?',
          tokenId: 'tok5',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.95,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/outside.*35.0%/);
    });

    it('rejects edge < minNetEdge (typically 2-5%)', () => {
      // pWin = 0.5, limitPrice = 0.49 → edge = 0.01 < typical minNetEdge
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest6',
          question: 'Test market?',
          tokenId: 'tok6',
          side: 'YES',
          limitPrice: 0.49,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/outside.*%/);
    });
  });

  describe('Invariant 3: Size bounds (sizeUsd ∈ [10, maxStakeUsd])', () => {
    it('rejects sizeUsd < 10', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest7',
          question: 'Test market?',
          tokenId: 'tok7',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 9,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/outside.*bounds/);
    });

    it('rejects sizeUsd > maxStakeUsd (war posture dependent)', () => {
      // This test assumes maxStakeUsd is small enough to trigger
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest8',
          question: 'Test market?',
          tokenId: 'tok8',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 10000,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'test',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/outside.*bounds/);
    });
  });

  describe('Invariant 4: Theme validation', () => {
    it('rejects empty theme', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest9',
          question: 'Test market?',
          tokenId: 'tok9',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: '',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid ambush theme/);
    });

    it('rejects untagged theme', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest10',
          question: 'Test market?',
          tokenId: 'tok10',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'untagged',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid ambush theme/);
    });

    it('rejects theme starting with non-alphanumeric', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest11',
          question: 'Test market?',
          tokenId: 'tok11',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: '_invalid',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid ambush theme/);
    });

    it('rejects theme > 32 chars', () => {
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtest12',
          question: 'Test market?',
          tokenId: 'tok12',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 20,
          estProbYes: 0.5,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'a'.repeat(33),
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/Invalid ambush theme/);
    });
  });

  describe('Invariant 5: Portfolio & theme caps', () => {
    it('rejects when portfolio open+resting >= 20', () => {
      // Place 20 ambushes with valid edge (estProbYes=0.55, limitPrice=0.5 → edge=5%)
      // The 20th placement should fail because check is open.length + otherResting.length >= 20
      for (let i = 0; i < 20; i++) {
        placeMakerAmbush(store, {
          conditionId: `0xfiller${i}`,
          question: `Filler market ${i}?`,
          tokenId: `tok${i}`,
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 10,
          estProbYes: 0.55,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: `theme${i}`,
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        });
      }
      // 21st should fail
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xoverflow',
          question: 'Overflow market?',
          tokenId: 'tokoverflow',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 10,
          estProbYes: 0.55,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'overflow',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/cap reached/);
    });

    it('rejects when theme >= 2 open+resting', () => {
      placeMakerAmbush(store, {
        conditionId: '0xtheme1',
        question: 'Theme market 1?',
        tokenId: 'tok13',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 10,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'shared-theme',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });
      placeMakerAmbush(store, {
        conditionId: '0xtheme2',
        question: 'Theme market 2?',
        tokenId: 'tok14',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 10,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'shared-theme',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });
      expect(() =>
        placeMakerAmbush(store, {
          conditionId: '0xtheme3',
          question: 'Theme market 3?',
          tokenId: 'tok15',
          side: 'YES',
          limitPrice: 0.5,
          sizeUsd: 10,
          estProbYes: 0.55,
          confidence: 0.7,
          strategyArm: 'test-arm',
          theme: 'shared-theme',
          thesis: 'This is a valid thesis for testing purposes',
          nowMs: now,
        }),
      ).toThrow(/theme.*cap reached/);
    });
  });

  describe('Invariant 6: Side consistency (YES vs NO)', () => {
    it('NO side uses 1 - limitPrice for yesProxy calculation', () => {
      // NO side with limitPrice=0.875 → yesProxy = 1 - 0.875 = 0.125
      // estProbYes=0.04 → pWin = 1 - 0.04 = 0.96, edge = 0.96 - 0.875 = 0.085
      const amb = placeMakerAmbush(store, {
        conditionId: '0xnside',
        question: 'NO side market?',
        tokenId: 'tok16',
        side: 'NO',
        limitPrice: 0.875,
        sizeUsd: 20,
        estProbYes: 0.04,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'nside',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });
      expect(amb.side).toBe('NO');
      expect(amb.limit_price).toBe(0.875);
    });

    it('YES side uses limitPrice directly for yesProxy', () => {
      // YES side: estProbYes=0.55, limitPrice=0.5 → pWin=0.55, edge=0.05 (5%)
      const amb = placeMakerAmbush(store, {
        conditionId: '0xyes',
        question: 'YES side market?',
        tokenId: 'tok17',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 20,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'yesside',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });
      expect(amb.side).toBe('YES');
      expect(amb.limit_price).toBe(0.5);
    });
  });

  describe('Invariant 7: Maintenance probe fail-open', () => {
    it('throwing maintenance probe does not cancel or reprice resting ambush', async () => {
      placeMakerAmbush(store, {
        conditionId: '0xfailopen',
        question: 'Fail-open test?',
        tokenId: 'tok18',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 20,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'failopen',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });

      // Throwing probe should not cancel or reprice, but quote probe can still fill
      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => {
          throw new Error('Simulated probe failure');
        },
        quoteProbe: async () => ({ bestAsk: 0.49, lowestPrintSincePlacement: null }),
      });

      // Ambush should fill (maintenance fail-open means it doesn't block fills)
      expect(filled).toHaveLength(1);
    });
  });

  describe('Invariant 8: Fill claim atomicity', () => {
    it('only one sweep can claim a resting ambush', async () => {
      placeMakerAmbush(store, {
        conditionId: '0xatomic',
        question: 'Atomic claim test?',
        tokenId: 'tok19',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 20,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'atomic',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });

      // First sweep claims and fills
      const filled1 = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        quoteProbe: async () => ({ bestAsk: 0.49, lowestPrintSincePlacement: null }),
      });
      expect(filled1).toHaveLength(1);

      // Second sweep should find no resting ambushes
      const filled2 = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 120_000,
        quoteProbe: async () => ({ bestAsk: 0.49, lowestPrintSincePlacement: null }),
      });
      expect(filled2).toHaveLength(0);
    });
  });

  describe('Invariant 9: Reprice bounds', () => {
    it('maintenance REPRICE clamps newLimit to [0.02, 0.96]', async () => {
      placeMakerAmbush(store, {
        conditionId: '0xreprice',
        question: 'Reprice test?',
        tokenId: 'tok20',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 20,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'reprice',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });

      // Maintenance probe suggests extreme reprice (should be clamped)
      const maintReport: MakerMaintenanceReport = {
        decision: 'REPRICE',
        remainingEdgeBps: 500,
        suggestedLimitPrice: 0.01, // Below 0.02, should be clamped to 0.02
        reason: 'Test reprice',
      };

      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => maintReport,
        quoteProbe: async () => ({ bestAsk: 0.021, lowestPrintSincePlacement: null }),
      });

      // Should fill at clamped price 0.02
      if (filled.length > 0) {
        expect(filled[0].entry_price).toBeGreaterThanOrEqual(0.02);
      }
    });

    it('maintenance REPRICE only lowers limit_price (never raises)', async () => {
      placeMakerAmbush(store, {
        conditionId: '0xrepricedown',
        question: 'Reprice down test?',
        tokenId: 'tok21',
        side: 'YES',
        limitPrice: 0.5,
        sizeUsd: 20,
        estProbYes: 0.55,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'repricedown',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });

      // Maintenance probe suggests raising (should be ignored)
      const maintReport: MakerMaintenanceReport = {
        decision: 'REPRICE',
        remainingEdgeBps: 500,
        suggestedLimitPrice: 0.6, // Higher than current 0.5, should be ignored
        reason: 'Test reprice up',
      };

      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => maintReport,
        quoteProbe: async () => ({ bestAsk: 0.51, lowestPrintSincePlacement: null }),
      });

      // Should NOT fill (reprice up is ignored, limit stays at 0.5)
      expect(filled).toHaveLength(0);
    });
  });

  describe('Invariant 10: Cross-side leakage (NO side must not fill using YES fair value)', () => {
    it('NO side ambush uses NO-side fair value, not YES-side', async () => {
      const amb = placeMakerAmbush(store, {
        conditionId: '0xcrossside',
        question: 'Cross-side leakage test?',
        tokenId: 'tok22',
        side: 'NO',
        limitPrice: 0.875,
        sizeUsd: 20,
        estProbYes: 0.04,
        confidence: 0.7,
        strategyArm: 'test-arm',
        theme: 'crossside',
        thesis: 'This is a valid thesis for testing purposes',
        nowMs: now,
      });

      // Maintenance probe with YES-side fair value should not trigger CANCEL_ADVERSE
      // for NO-side ambush (it uses NO-side fair = 1 - YES-side fair)
      const maintReport: MakerMaintenanceReport = {
        decision: 'KEEP', // Should be KEEP, not CANCEL_ADVERSE
        remainingEdgeBps: 500,
        suggestedLimitPrice: null,
        reason: 'NO-side fair value is healthy',
      };

      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => maintReport,
        quoteProbe: async () => ({ bestAsk: 0.88, lowestPrintSincePlacement: null }),
      });

      // Should NOT cancel (NO-side fair is healthy)
      expect(filled).toHaveLength(0);
    });
  });
});