/**
 * poly-binh-phap-basket.invariant.test.ts — Invariant & Property Tests for Kỳ-Chính Basket Engine.
 * EVERGREEN-INVARIANT-POLY-BINH-PHAP-BASKET: Hunt implicit invariants & counterexamples.
 *
 * Locks down (see poly-binh-phap-basket.ts for code loci):
 *  I1  legs.length === 2 (Kỳ-Chính is a 2-leg coupled basket)
 *  I2  thesis.trim().length >= 15 AND confidence ∈ [0.60, 1.00]
 *  I3  theme normalized lowercase, matches /^[a-z0-9][a-z0-9_-]{1,31}$/, never 'untagged'
 *  I4  pruned strategy arm rejected
 *  I5  AN_BINH posture rejects all basket entries
 *  I6  combined stake totalUsd ∈ [$10, posture.maxStakeUsd] (+1e-6 slack)
 *  I7  portfolio cap open+resting+legs <= 20; theme cap themeCount+legs <= 2
 *  I8  hidden-correlation cluster cap — rejection path covered in sibling
 *      poly-loop-graph-binh-phap.test.ts:50; this file only asserts the allow path
 *  I9  exactly one CHINH and one KY role present
 *  I10 per-leg: marketId truthy, side ∈ {YES,NO}, sizeUsd >= 5, entryPrice ∈ (0.01,0.99),
 *      estProbYes ∈ (0.01,0.99), unique marketId, not already open/resting
 *  I11 CHINH leg thesis-side consistency (validateThesisSideConsistency)
 *  I12 per-leg netEdge = pWin - entryPrice ∈ [0.02, 0.35]
 *  I13 weighted edge Σ(sizeUsd/totalUsd)*legEdge >= posture.minNetEdge - 1e-6
 *  I14 Bandit Quarter-Kelly ceiling: totalUsd <= min(maxStake, max(10, round(sumKelly*100)/100)) + 0.5
 *  I15 atomicity: on mid-loop failure after some legs recorded, all recorded legs rolled back
 *  I16 persisted rows: strategy lowercased, source='binh-phap-basket', mode='active',
 *      theme normalized, thesis prefixed '[KỲ_CHÍNH <tag> <ROLE>]', createdAt = now + idx
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { executeKyChinhBasket } from '../poly-binh-phap-basket';
import type { BasketLegInput } from '../poly-binh-phap-types';

const NOW = Date.UTC(2026, 11, 13, 10, 0, 0);
const THESIS = 'This is a valid thesis for testing purposes';

/** Build a valid 2-leg Kỳ-Chính basket input (CHINH + KY) that passes all invariants. */
function validBasket(overrides: Partial<{
  theme: string;
  strategyArm: string;
  confidence: number;
  thesis: string;
  legs: BasketLegInput[];
  bankrollUsd: number;
}> = {}): Parameters<typeof executeKyChinhBasket>[1] {
  return {
    theme: overrides.theme ?? 'btc-momentum',
    strategyArm: overrides.strategyArm ?? 'test-arm',
    confidence: overrides.confidence ?? 0.75,
    thesis: overrides.thesis ?? THESIS,
    legs: overrides.legs ?? [
      { marketId: '0xleg-chinh', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
      { marketId: '0xleg-ky', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
    ],
    bankrollUsd: overrides.bankrollUsd ?? 1000,
    nowMs: NOW,
  };
}

describe('PolyKit Kỳ-Chính Basket Invariants & Counterexamples', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'basket-invariant-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
    store.seedStrategies([{ name: 'test-arm', ruleDirective: 'test rule' }]);
  });

  afterEach(() => {
    store.close();
 fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── I1: legs.length === 2 ──────────────────────────────────────────────
  describe('I1: legs.length must be exactly 2', () => {
    it('rejects 1 leg', () => {
      const input = validBasket();
      input.legs = [input.legs[0]];
      expect(() => executeKyChinhBasket(store, input)).toThrow(/exactly 2 coupled legs/);
    });

    it('rejects 3 legs', () => {
      const input = validBasket();
      input.legs = [
        ...input.legs,
        { marketId: '0xleg-extra', side: 'YES', sizeUsd: 5, entryPrice: 0.50, estProbYes: 0.55, role: 'KY' },
      ];
      expect(() => executeKyChinhBasket(store, input)).toThrow(/exactly 2 coupled legs/);
    });

    it('rejects 0 legs', () => {
      const input = validBasket();
      input.legs = [];
      expect(() => executeKyChinhBasket(store, input)).toThrow(/exactly 2 coupled legs/);
    });
  });

  // ── I2: thesis >= 15 chars AND confidence ∈ [0.60, 1.00] ───────────────
  describe('I2: thesis length & confidence bounds', () => {
    it('rejects thesis < 15 chars', () => {
      const input = validBasket({ thesis: 'too short' });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/thesis >= 15 chars/);
    });

    it('rejects confidence < 0.60', () => {
      const input = validBasket({ confidence: 0.55 });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/confidence in \[0.60, 1.00\]/);
    });

    it('rejects confidence > 1.00', () => {
      const input = validBasket({ confidence: 1.5 });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/confidence in \[0.60, 1.00\]/);
    });

    it('accepts confidence exactly 0.60', () => {
      const input = validBasket({ confidence: 0.60 });
      expect(() => executeKyChinhBasket(store, input)).not.toThrow();
    });

    it('accepts confidence exactly 1.00', () => {
      const input = validBasket({ confidence: 1.00 });
      expect(() => executeKyChinhBasket(store, input)).not.toThrow();
    });
  });

  // ── I3: theme validation ───────────────────────────────────────────────
  describe('I3: theme validation', () => {
    it('rejects empty theme', () => {
      const input = validBasket({ theme: '' });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid basket theme/);
    });

    it('rejects untagged theme', () => {
      const input = validBasket({ theme: 'untagged' });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid basket theme/);
    });

    it('rejects theme starting with non-alphanumeric', () => {
      const input = validBasket({ theme: '_invalid' });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid basket theme/);
    });

    it('rejects theme > 32 chars', () => {
      const input = validBasket({ theme: 'a'.repeat(33) });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid basket theme/);
    });

    it('normalizes uppercase theme to lowercase', () => {
      const input = validBasket({ theme: 'BTC-MOMENTUM' });
      const rows = executeKyChinhBasket(store, input);
      expect(rows.every((r) => r.theme === 'btc-momentum')).toBe(true);
    });
  });

  // ── I4: pruned strategy arm rejected ───────────────────────────────────
  describe('I4: pruned strategy arm rejected', () => {
    it('rejects a pruned strategy arm', () => {
      // Seed then prune the arm
      store.seedStrategies([{ name: 'pruned-arm', ruleDirective: 'test' }]);
      // Use raw SQL to set status='pruned' (store API doesn't expose prune directly)
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(dbPath);
      db.prepare("UPDATE poly_strategies SET status = 'pruned' WHERE name = 'pruned-arm'").run();
      db.close();

      const input = validBasket({ strategyArm: 'pruned-arm' });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/PRUNED/);
    });
  });

  // ── I5: AN_BINH posture rejects all baskets ────────────────────────────
  describe('I5: AN_BINH posture freezes basket entries', () => {
    it('rejects when daily PnL triggers AN_BINH (buffer <= $5)', () => {
      // Force AN_BINH by recording a large losing trade that pushes dailyRealizedPnl <= -50
      // (maxLoss defaults to 50, so daily <= -50 triggers AN_BINH)
      store.record({
        id: 'loser-1',
        marketId: '0xloser',
        side: 'YES',
        sizeUsd: 50,
        entryPrice: 0.50,
        strategy: 'test-arm',
        source: 'test',
        confidence: 0.7,
        estProb: 0.5,
        thesis: 'loser thesis for testing',
        theme: 'loser',
        mode: 'active',
        createdAt: NOW - 3600_000,
      });
      // Mark it resolved as a loss
      store.markResolved('loser-1', {
        outcome: 'NO',
        resolvedAt: NOW - 1800_000,
        resolutionSource: 'test',
        exitPrice: 0.0,
        pnl: -50,
      });

      const input = validBasket();
      expect(() => executeKyChinhBasket(store, input)).toThrow(/AN_BINH/);
    });
  });

  // ── I6: combined stake bounds ──────────────────────────────────────────
  describe('I6: combined stake totalUsd ∈ [$10, maxStakeUsd]', () => {
    it('rejects totalUsd < $10', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 4, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 4, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/outside.*cap/);
    });

    it('rejects totalUsd > maxStakeUsd (CHINH_CHIEN cap $40)', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 30, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 30, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/outside.*cap/);
    });
  });

  // ── I9: role designations ──────────────────────────────────────────────
  describe('I9: exactly one CHINH and one KY role', () => {
    it('rejects when both legs are CHINH (no KY)', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'CHINH' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/CHINH anchor leg and one KY/);
    });

    it('rejects when both legs are KY (no CHINH)', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'KY' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/CHINH anchor leg and one KY/);
    });
  });

  // ── I10: per-leg validation ────────────────────────────────────────────
  describe('I10: per-leg marketId, side, sizeUsd, entryPrice, estProbYes, uniqueness', () => {
    it('rejects leg with sizeUsd < 5', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 4, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with entryPrice <= 0.01', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.01, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with entryPrice >= 0.99', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.99, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with estProbYes <= 0.01', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.01, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with estProbYes >= 0.99', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.99, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects duplicate marketId across legs', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-same', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-same', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with empty marketId', () => {
      const input = validBasket({
        legs: [
          { marketId: '', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with invalid side (not YES/NO)', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'MAYBE' as 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });
  });

  // ── I12: per-leg netEdge bounds ────────────────────────────────────────
  describe('I12: per-leg netEdge ∈ [2%, 35%]', () => {
    it('rejects leg with netEdge < 2%', () => {
      // pWin = 0.55, entryPrice = 0.54 → edge = 0.01 < 0.02
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.54, estProbYes: 0.55, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/netEdge.*outside/);
    });

    it('rejects leg with netEdge > 35%', () => {
      // pWin = 0.95, entryPrice = 0.50 → edge = 0.45 > 0.35
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.95, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/netEdge.*outside/);
    });

    it('NO side: pWin = 1 - estProbYes, edge = pWin - entryPrice', () => {
      // NO side: estProbYes = 0.04 → pWin = 0.96, entryPrice = 0.875 → edge = 0.085 (8.5%) ✓
      const input = validBasket({
        legs: [
          { marketId: '0xleg-chinh', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-ky', side: 'NO', sizeUsd: 10, entryPrice: 0.875, estProbYes: 0.04, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).not.toThrow();
    });
  });

  // ── I14: Bandit Quarter-Kelly ceiling ──────────────────────────────────
  describe('I14: Bandit Quarter-Kelly ceiling', () => {
    it('rejects when totalUsd exceeds Kelly ceiling (but within I6 maxStake)', () => {
      // bankrollUsd=200 (min), banditMult=1.0
      // CHINH: YES, entryPrice=0.95, estProbYes=1.00 → pWin=1.00, edge=0.05
      //   kellyLeg = 200 * 0.25 * 1.0 * (0.05 / 0.05) = 50
      // KY: NO, entryPrice=0.95, estProbYes=0.00 → pWin=1.00, edge=0.05
      //   kellyLeg = 200 * 0.25 * 1.0 * (0.05 / 0.05) = 50
      // sumKellyUsd = 100, basketKellyCap = min(40, max(10, 100)) = 40
      // But I6 also caps at 40, so totalUsd=45 triggers I6 first.
      // Instead: use entryPrice=0.50, edge=0.10 → kellyLeg = 200*0.25*(0.10/0.50) = 10 per leg
      // sumKellyUsd = 20, basketKellyCap = min(40, max(10, 20)) = 20
      // totalUsd = 25 > 20 + 0.5 → I14 rejects (I6 passes since 25 ≤ 40)
      const input = validBasket({
        bankrollUsd: 200,
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 12, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 13, entryPrice: 0.50, estProbYes: 0.40, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/exceeds Bandit Quarter-Kelly ceiling/);
    });
  });

  // ── I16: happy path + persisted row shape ──────────────────────────────
  describe('I16: happy path & persisted row shape', () => {
    it('records 2 rows with correct source, strategy, theme, thesis prefix, createdAt', () => {
      const input = validBasket({ strategyArm: 'TEST-ARM' });
      const rows = executeKyChinhBasket(store, input);

      expect(rows).toHaveLength(2);
      expect(rows[0].source).toBe('binh-phap-basket');
      expect(rows[1].source).toBe('binh-phap-basket');
      expect(rows[0].strategy).toBe('test-arm'); // lowercased
      expect(rows[1].strategy).toBe('test-arm');
      expect(rows[0].theme).toBe('btc-momentum');
      expect(rows[1].theme).toBe('btc-momentum');
      expect(rows[0].mode).toBe('active');
      expect(rows[1].mode).toBe('active');
      expect(rows[0].thesis).toMatch(/^\[KỲ_CHÍNH bsk-[a-z0-9]+ CHINH\]/);
      expect(rows[1].thesis).toMatch(/^\[KỲ_CHÍNH bsk-[a-z0-9]+ KY\]/);
      expect(rows[0].created_at).toBe(NOW);
      expect(rows[1].created_at).toBe(NOW + 1);
    });

    it('persists rows to SQLite (retrievable via store.get)', () => {
      const input = validBasket();
      const rows = executeKyChinhBasket(store, input);

      for (const row of rows) {
        const persisted = store.get(row.id);
        expect(persisted).not.toBeNull();
        expect(persisted!.market_id).toBe(row.market_id);
        expect(persisted!.side).toBe(row.side);
        expect(persisted!.size_usd).toBe(row.size_usd);
      }
    });
  });

  // ── I15: atomicity / rollback on mid-loop failure ──────────────────────
  describe('I15: atomicity — rollback on mid-loop failure', () => {
    it('rolls back first leg when second store.record throws', () => {
      // Spy on store.record to throw on the 2nd call
      const originalRecord = store.record.bind(store);
      let callCount = 0;
      store.record = function (trade: any): void {
        callCount++;
        if (callCount === 2) {
          throw new Error('Simulated DB failure on 2nd leg');
        }
        originalRecord(trade);
      };

      const input = validBasket();
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Simulated DB failure/);

      // Verify no rows persisted (rollback deleted the 1st leg)
      const allRows = store.list({ limit: 100 });
      const basketRows = allRows.filter((r) => r.source === 'binh-phap-basket');
      expect(basketRows).toHaveLength(0);

      // Restore original record
      store.record = originalRecord;
    });
  });

  // ── NaN counterexamples (I6 + I10 boundary) ────────────────────────────
  describe('NaN counterexamples', () => {
    it('rejects leg with sizeUsd = NaN', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: NaN, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      // NaN sizeUsd: !(NaN >= 5) is true → rejected at I10
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with entryPrice = NaN', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: NaN, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      // NaN entryPrice: !(NaN > 0.01 && NaN < 0.99) is true → rejected at I10
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });

    it('rejects leg with estProbYes = NaN', () => {
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: NaN, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      // NaN estProbYes: !(NaN > 0.01 && NaN < 0.99) is true → rejected at I10
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });
  });

  // ── I7: portfolio & theme caps ─────────────────────────────────────────
  describe('I7: portfolio cap (open+resting+legs <= 20) & theme cap (themeCount+legs <= 2)', () => {
    it('rejects when portfolio would exceed 20 open positions', () => {
      // Seed 19 open trades (leaving room for 1 more, but basket needs 2)
      for (let i = 0; i < 19; i++) {
        store.record({
          id: `filler-${i}`,
          marketId: `0xfiller-${i}`,
          side: 'YES',
          sizeUsd: 10,
          entryPrice: 0.50,
          strategy: 'test-arm',
          source: 'test',
          confidence: 0.7,
          estProb: 0.5,
          thesis: 'filler thesis for testing',
          theme: `theme-${i}`,
          mode: 'active',
          createdAt: NOW - 3600_000,
        });
      }
      const input = validBasket();
      expect(() => executeKyChinhBasket(store, input)).toThrow(/exceeds open\/theme/);
    });

    it('rejects when theme would exceed 2 positions', () => {
      // Seed 2 open trades in the same theme
      store.record({
        id: 'theme-1',
        marketId: '0xtheme-1',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.50,
        strategy: 'test-arm',
        source: 'test',
        confidence: 0.7,
        estProb: 0.5,
        thesis: 'theme trade 1',
        theme: 'btc-momentum',
        mode: 'active',
        createdAt: NOW - 3600_000,
      });
      store.record({
        id: 'theme-2',
        marketId: '0xtheme-2',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.50,
        strategy: 'test-arm',
        source: 'test',
        confidence: 0.7,
        estProb: 0.5,
        thesis: 'theme trade 2',
        theme: 'btc-momentum',
        mode: 'active',
        createdAt: NOW - 3600_000,
      });
      const input = validBasket({ theme: 'btc-momentum' });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/exceeds open\/theme/);
    });
  });

  // ── I11: CHINH thesis-side consistency ─────────────────────────────────
  describe('I11: CHINH leg thesis-side consistency (validateThesisSideConsistency)', () => {
    it('rejects CHINH leg with thesis claiming "edge on NO side" but high pYes', () => {
      // Thesis claims NO side, but estProbYes=0.80 (high) and YES ask=0.20 (low)
      // → validateThesisSideConsistency detects inversion
      const input = validBasket({
        thesis: 'This market has edge on NO side, strong value',
        legs: [
          { marketId: '0xleg-chinh', side: 'YES', sizeUsd: 10, entryPrice: 0.20, estProbYes: 0.80, role: 'CHINH' },
          { marketId: '0xleg-ky', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/prob\/side inversion/);
    });

    it('accepts CHINH leg with neutral thesis (no side claim)', () => {
      // Use a thesis that does NOT contain "no side" substring to avoid fragile regex match
      const input = validBasket({
        thesis: 'This is a neutral thesis without directional claims',
        legs: [
          { marketId: '0xleg-chinh', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.60, role: 'CHINH' },
          { marketId: '0xleg-ky', side: 'NO', sizeUsd: 10, entryPrice: 0.80, estProbYes: 0.05, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).not.toThrow();
    });
  });

  // ── I13: weighted netEdge floor ────────────────────────────────────────
  describe('I13: weighted basket netEdge >= posture.minNetEdge', () => {
    it('rejects when weighted edge < CHINH_CHIEN floor (5%)', () => {
      // Both legs have edge=2.5% (below 5% floor)
      // CHINH: pWin=0.525, entryPrice=0.50 → edge=0.025
      // KY: pWin=0.525, entryPrice=0.50 → edge=0.025
      // weightedEdge = 0.025 < 0.05 → reject
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.525, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.475, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Weighted basket netEdge.*<.*floor/);
    });

    it('accepts when weighted edge >= CHINH_CHIEN floor (5%)', () => {
      // Both legs have edge=6% (above 5% floor)
      // CHINH: pWin=0.56, entryPrice=0.50 → edge=0.06
      // KY: pWin=0.56, entryPrice=0.50 → edge=0.06
      // weightedEdge = 0.06 >= 0.05 → accept
      const input = validBasket({
        legs: [
          { marketId: '0xleg-a', side: 'YES', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.56, role: 'CHINH' },
          { marketId: '0xleg-b', side: 'NO', sizeUsd: 10, entryPrice: 0.50, estProbYes: 0.44, role: 'KY' },
        ],
      });
      expect(() => executeKyChinhBasket(store, input)).not.toThrow();
    });
  });

  // ── I10 (continued): marketId collision with open/resting positions ────
  describe('I10: marketId collision with existing open/resting positions', () => {
    it('rejects leg whose marketId already has an open trade', () => {
      // Seed an open trade on the same marketId as the CHINH leg
      store.record({
        id: 'existing-open',
        marketId: '0xleg-chinh',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.50,
        strategy: 'test-arm',
        source: 'test',
        confidence: 0.7,
        estProb: 0.5,
        thesis: 'existing open trade',
        theme: 'other-theme',
        mode: 'active',
        createdAt: NOW - 3600_000,
      });
      const input = validBasket();
      expect(() => executeKyChinhBasket(store, input)).toThrow(/Invalid or duplicate basket leg/);
    });
  });
});