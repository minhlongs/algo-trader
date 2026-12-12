import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { computeWarPosture } from '../poly-binh-phap-engine';
import { autoSeedFairValues, formatAutoSeedLine } from '../poly-fair-value-auto-seeder';
import type { KyChinhProposal } from '../poly-ky-chinh-subgraph';

describe('poly-fair-value-auto-seeder (0-Token WS Sniper Auto-Armer)', () => {
  it('arms Tier 1 (equivalence-verified Kalshi), Tier 2 (calibration-hold), Tier 3 (NegRisk), while enforcing all safety guards', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-auto-seeder-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      const posture = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });

      // P1 + P2 #1: Pre-seed an unexpired manual Qwen FV that is 20m old (>15m, 10m left on TTL) with mixed-case ID
      store.upsertFairValue({
        condition_id: '0xManualMixed',
        question: 'Manual Qwen market?',
        yes_token_id: 'ty-man',
        no_token_id: 'tn-man',
        fair_prob_yes: 0.62,
        confidence: 0.8,
        strategy_arm: 'catalyst-news-lag',
        theme: 'fed-cuts',
        thesis: 'Qwen manual deep research calibration',
        calibrated_mid: 0.5,
        updated_at: now - 20 * 60_000,
        expires_at: now + 10 * 60_000,
      });

      const kyChinhProposals: KyChinhProposal[] = [
        {
          kind: 'NEGRISK_PAIR',
          theme: 'fed-cuts',
          eventGroupKey: 'fomc:negrisk',
          totalStakeUsd: 20,
          weightedEdge: 0.08,
          kalshiTicker: null,
          summary: 'NegRisk pair test',
          legs: [
            { role: 'CHINH', marketId: '0xneg-a', side: 'YES', entryPrice: 0.45, estProbYes: 0.53, netEdge: 0.08, sizeUsd: 13 },
            { role: 'KY', marketId: '0xneg-b', side: 'NO', entryPrice: 0.50, estProbYes: 0.42, netEdge: 0.08, sizeUsd: 7 },
          ],
        },
      ];

      const summary = autoSeedFairValues(store, {
        nowMs: now,
        ttlMin: 40,
        posture,
        openPositions: [{ id: '0xopen', theme: 'btc', sizeUsd: 20 }],
        calibPick: {
          conditionId: '0xcalib',
          question: 'NYC temp > 40F?',
          theme: 'weather',
          side: 'YES',
          entryPrice: 0.5,
          estProbYes: 0.58,
          netEdge: 0.08,
          hoursToExpiry: 24,
          sizeUsd: 12,
        },
        kyChinhProposals,
        candidates: [
          // Tier 1: Equivalence-verified fresh Kalshi mid (eligible)
          { conditionId: '0xkalshi', question: 'Fed cuts?', theme: 'fed-cuts', yesTokenId: 'ty-k', noTokenId: 'tn-k', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXFED-25', kalshiEquivalencePassed: true },
          // Blocked: Kalshi equivalence failed
          { conditionId: '0xnoeq', question: 'Mismatch?', theme: 'fed-cuts', yesTokenId: 'ty-e', noTokenId: 'tn-e', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXNOEQ', kalshiEquivalencePassed: false },
          // Blocked: stale Kalshi (>10m), NaN observedAt, future observedAt (>30s), tiny diff (<0.02), wild diff (>0.25)
          { conditionId: '0xstale', question: 'Stale?', theme: 'fed-cuts', yesTokenId: 'ty-s', noTokenId: 'tn-s', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 20 * 60_000, kalshiTicker: 'KXSTALE', kalshiEquivalencePassed: true },
          { conditionId: '0xnan', question: 'NaN ts?', theme: 'fed-cuts', yesTokenId: 'ty-n', noTokenId: 'tn-n', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: Number.NaN, kalshiTicker: 'KXNAN', kalshiEquivalencePassed: true },
          { conditionId: '0xfuture', question: 'Future ts?', theme: 'fed-cuts', yesTokenId: 'ty-fu', noTokenId: 'tn-fu', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now + 60_000, kalshiTicker: 'KXFUT', kalshiEquivalencePassed: true },
          { conditionId: '0xtiny', question: 'Tiny diff?', theme: 'fed-cuts', yesTokenId: 'ty-ti', noTokenId: 'tn-ti', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.49, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXTINY', kalshiEquivalencePassed: true },
          { conditionId: '0xwild', question: 'Wild edge?', theme: 'fed-cuts', yesTokenId: 'ty-w', noTokenId: 'tn-w', polyYesMid: 0.30, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.70, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXWILD', kalshiEquivalencePassed: true },
          // Blocked at pre-filter (openIds & MEDIUM UMA -> increments skippedGuardCount)
          { conditionId: '0xopen', question: 'Open pos?', theme: 'btc', yesTokenId: 'ty-o', noTokenId: 'tn-o', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXOPEN', kalshiEquivalencePassed: true },
          { conditionId: '0xuma', question: 'Medium UMA?', theme: 'politics', yesTokenId: 'ty-u', noTokenId: 'tn-u', polyYesMid: 0.48, umaRiskLevel: 'MEDIUM', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXUMA', kalshiEquivalencePassed: true },
          // SkippedFresh: lowercase lookup against mixed-case 20m-old unexpired manual Qwen FV
          { conditionId: '0xmanualmixed', question: 'Manual Qwen market?', theme: 'fed-cuts', yesTokenId: 'ty-man', noTokenId: 'tn-man', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.58, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXMAN', kalshiEquivalencePassed: true },
          // Tier 1.5: Objective METAR weather oracle (followed by duplicate inspected entry without weatherModelProbYes -> must preserve weatherModelProbYes)
          { conditionId: '0xmetar', question: 'KLGA max > 55F?', theme: 'weather', yesTokenId: 'ty-m', noTokenId: 'tn-m', polyYesMid: 0.45, umaRiskLevel: 'LOW', hoursToExpiry: 18, weatherModelProbYes: 0.56, weatherLabel: 'NYC/KLGA >55F' },
          { conditionId: '0xMETAR', question: 'KLGA max > 55F?', theme: 'weather', yesTokenId: 'ty-m', noTokenId: 'tn-m', polyYesMid: 0.45, umaRiskLevel: 'LOW', hoursToExpiry: 18 },
          // Tier 2: Calibration-Hold
          { conditionId: '0xcalib', question: 'NYC temp > 40F?', theme: 'weather', yesTokenId: 'ty-c', noTokenId: 'tn-c', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 24 },
          // Tier 3: NegRisk Pair
          { conditionId: '0xneg-a', question: 'Neg A?', theme: 'fed-cuts', yesTokenId: 'ty-na', noTokenId: 'tn-na', polyYesMid: 0.45, umaRiskLevel: 'LOW', hoursToExpiry: 72 },
          { conditionId: '0xneg-b', question: 'Neg B?', theme: 'fed-cuts', yesTokenId: 'ty-nb', noTokenId: 'tn-nb', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 72 },
        ],
      });

      expect(summary.armedCount).toBe(5);
      expect(summary.skippedFreshCount).toBe(1);
      expect(summary.skippedGuardCount).toBe(2);
      expect(summary.ttlMin).toBe(40);
      expect(store.getFairValue('0xkalshi')?.strategy_arm).toBe('cross-venue-price-transfer');
      expect(store.getFairValue('0xmetar')?.strategy_arm).toBe('calibration-hold');
      expect(store.getFairValue('0xmetar')?.confidence).toBe(0.7);
      expect(store.getFairValue('0xcalib')?.strategy_arm).toBe('calibration-hold');
      expect(store.getFairValue('0xneg-a')?.strategy_arm).toBe('negrisk-structural-arb');
      expect(store.getFairValue('0xneg-b')?.strategy_arm).toBe('negrisk-structural-arb');
      // Unexpired 20m-old manual Qwen FV must remain untouched (case-insensitive match)
      expect(store.getFairValue('0xmanualmixed')?.fair_prob_yes).toBe(0.62);
      expect(store.listFairValues({ activeOnly: true, nowMs: now }).length).toBe(6);
      for (const blocked of ['0xnoeq', '0xstale', '0xnan', '0xfuture', '0xtiny', '0xwild', '0xopen', '0xuma']) {
        expect(store.getFairValue(blocked)).toBeNull();
      }

      const line = formatAutoSeedLine(summary);
      expect(line).toContain('FAIR_VALUE_AUTO_SEED: armed=5 skippedFresh=1 (TTL 40m)');

      // maxAutoArms cap respected
      const capped = autoSeedFairValues(store, {
        nowMs: now + 1000,
        maxAutoArms: 1,
        posture,
        openPositions: [],
        calibPick: null,
        kyChinhProposals: [],
        candidates: [
          { conditionId: '0xcap1', question: 'C1?', theme: 'fed-cuts', yesTokenId: 'ty1', noTokenId: 'tn1', polyYesMid: 0.45, umaRiskLevel: 'LOW', hoursToExpiry: 24, kalshiYesMid: 0.55, kalshiObservedAtMs: now, kalshiEquivalencePassed: true },
          { conditionId: '0xcap2', question: 'C2?', theme: 'fed-cuts', yesTokenId: 'ty2', noTokenId: 'tn2', polyYesMid: 0.45, umaRiskLevel: 'LOW', hoursToExpiry: 24, kalshiYesMid: 0.55, kalshiObservedAtMs: now, kalshiEquivalencePassed: true },
        ],
      });
      expect(capped.armedCount).toBe(1);

      // P2: unexpired higher-confidence auto-seed (0.72 Kalshi) must NOT be downgraded by lower-confidence tier (0.65 calibration-hold)
      const noDowngrade = autoSeedFairValues(store, {
        nowMs: now + 500,
        ttlMin: Number.NaN, // invalid ttlMin falls back to 45m
        posture,
        openPositions: [],
        calibPick: {
          conditionId: '0xkalshi',
          question: 'Fed cuts?',
          theme: 'fed-cuts',
          side: 'YES',
          entryPrice: 0.48,
          estProbYes: 0.54,
          netEdge: 0.06,
          hoursToExpiry: 24,
          sizeUsd: 12,
        },
        kyChinhProposals: [],
        candidates: [
          { conditionId: '0xkalshi', question: 'Fed cuts?', theme: 'fed-cuts', yesTokenId: 'ty-k', noTokenId: 'tn-k', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 24 },
        ],
      });
      expect(noDowngrade.armedCount).toBe(0);
      expect(noDowngrade.skippedFreshCount).toBe(1);
      expect(noDowngrade.ttlMin).toBe(45);
      expect(store.getFairValue('0xkalshi')?.fair_prob_yes).toBe(0.56);

      // P1 regression: expired mixed-case row is refreshed IN-PLACE (zero duplicate rows)
      const afterExpiry = now + 20 * 60_000;
      const beforeRows = store.listFairValues({ activeOnly: false, limit: 50 }).length;
      const refreshed = autoSeedFairValues(store, {
        nowMs: afterExpiry,
        posture,
        openPositions: [],
        calibPick: null,
        kyChinhProposals: [],
        candidates: [
          { conditionId: '0xmanualmixed', question: 'Manual Qwen market?', theme: 'fed-cuts', yesTokenId: 'ty-man', noTokenId: 'tn-man', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.58, kalshiObservedAtMs: afterExpiry - 5_000, kalshiTicker: 'KXMAN', kalshiEquivalencePassed: true },
        ],
      });
      expect(refreshed.armedCount).toBe(1);
      expect(store.listFairValues({ activeOnly: false, limit: 50 }).length).toBe(beforeRows);
      expect(store.getFairValue('0xmanualmixed')?.condition_id).toBe('0xManualMixed');
      expect(store.getFairValue('0xmanualmixed')?.fair_prob_yes).toBe(0.58);

      // AN_BINH freezes all auto-seeding
      const frozen = computeWarPosture({ dailyRealizedPnl: -48, openMtmPnl: 0 });
      const frozenRes = autoSeedFairValues(store, {
        nowMs: now,
        posture: frozen,
        openPositions: [],
        calibPick: null,
        kyChinhProposals: [],
        candidates: [
          { conditionId: '0xfrozen', question: 'Frozen?', theme: 'fed-cuts', yesTokenId: 'ty-f', noTokenId: 'tn-f', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXFRZ', kalshiEquivalencePassed: true },
        ],
      });
      expect(frozenRes.armedCount).toBe(0);
      expect(store.getFairValue('0xfrozen')).toBeNull();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('poly-risk-guard.cjs TONG_CONG requires proven Brier 0 <= brierScore <= 0.18 (parity with poly-binh-phap-engine)', () => {
    const req = createRequire(import.meta.url);
    const guard = req('../../../../scripts/polykit-metal/hooks/poly-risk-guard.cjs') as {
      computeDynamicPostureLimits: (
        dailyPnl: number,
        openMtmPnl: number,
        maxDailyLoss: number,
        baseMinEdge: number,
        baseMaxStake: number,
        brierScore?: number | null,
      ) => { mode: string; maxStake: number };
    };
    const coldStart = guard.computeDynamicPostureLimits(20, 0, 50, 0.05, 50, null);
    expect(coldStart.mode).toBe('CHINH_CHIEN');
    expect(coldStart.maxStake).toBe(40);

    const proven = guard.computeDynamicPostureLimits(20, 0, 50, 0.05, 50, 0.14);
    expect(proven.mode).toBe('TONG_CONG');
    expect(proven.maxStake).toBe(50);

    const poorBrier = guard.computeDynamicPostureLimits(20, 0, 50, 0.05, 50, 0.25);
    expect(poorBrier.mode).toBe('CHINH_CHIEN');
    expect(poorBrier.maxStake).toBe(40);
  });
});
