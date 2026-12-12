import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { computeWarPosture } from '../poly-binh-phap-engine';
import { autoSeedFairValues, formatAutoSeedLine } from '../poly-fair-value-auto-seeder';
import type { KyChinhProposal } from '../poly-ky-chinh-subgraph';

describe('poly-fair-value-auto-seeder (0-Token WS Sniper Auto-Armer)', () => {
  it('arms Tier 1 (fresh Kalshi), Tier 2 (calibration-hold), Tier 3 (NegRisk), while enforcing all safety guards', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-auto-seeder-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      const posture = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });

      // Pre-seed a fresh manual Qwen fair value that MUST NOT be overwritten
      store.upsertFairValue({
        condition_id: '0xmanual',
        question: 'Manual Qwen market?',
        yes_token_id: 'ty-man',
        no_token_id: 'tn-man',
        fair_prob_yes: 0.62,
        confidence: 0.8,
        strategy_arm: 'catalyst-news-lag',
        theme: 'fed-cuts',
        thesis: 'Qwen manual deep research calibration',
        calibrated_mid: 0.5,
        updated_at: now - 5 * 60_000,
        expires_at: now + 25 * 60_000,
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
          // Tier 1: Fresh Kalshi mid (eligible)
          { conditionId: '0xkalshi', question: 'Fed cuts?', theme: 'fed-cuts', yesTokenId: 'ty-k', noTokenId: 'tn-k', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXFED-25' },
          // Blocked: stale Kalshi (>10m)
          { conditionId: '0xstale', question: 'Stale Kalshi?', theme: 'fed-cuts', yesTokenId: 'ty-s', noTokenId: 'tn-s', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 20 * 60_000, kalshiTicker: 'KXSTALE' },
          // Blocked: implausible >25% edge
          { conditionId: '0xwild', question: 'Wild edge?', theme: 'fed-cuts', yesTokenId: 'ty-w', noTokenId: 'tn-w', polyYesMid: 0.30, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.70, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXWILD' },
          // Blocked: already open
          { conditionId: '0xopen', question: 'Open pos?', theme: 'btc', yesTokenId: 'ty-o', noTokenId: 'tn-o', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXOPEN' },
          // Blocked: MEDIUM UMA
          { conditionId: '0xuma', question: 'Medium UMA?', theme: 'politics', yesTokenId: 'ty-u', noTokenId: 'tn-u', polyYesMid: 0.48, umaRiskLevel: 'MEDIUM', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXUMA' },
          // SkippedFresh: manual Qwen FV < 15m old
          { conditionId: '0xmanual', question: 'Manual Qwen market?', theme: 'fed-cuts', yesTokenId: 'ty-man', noTokenId: 'tn-man', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXMAN' },
          // Tier 2: Calibration-Hold
          { conditionId: '0xcalib', question: 'NYC temp > 40F?', theme: 'weather', yesTokenId: 'ty-c', noTokenId: 'tn-c', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 24 },
          // Tier 3: NegRisk Pair
          { conditionId: '0xneg-a', question: 'Neg A?', theme: 'fed-cuts', yesTokenId: 'ty-na', noTokenId: 'tn-na', polyYesMid: 0.45, umaRiskLevel: 'LOW', hoursToExpiry: 72 },
          { conditionId: '0xneg-b', question: 'Neg B?', theme: 'fed-cuts', yesTokenId: 'ty-nb', noTokenId: 'tn-nb', polyYesMid: 0.50, umaRiskLevel: 'LOW', hoursToExpiry: 72 },
        ],
      });

      expect(summary.armedCount).toBe(4);
      expect(summary.skippedFreshCount).toBe(1);
      expect(store.getFairValue('0xkalshi')?.strategy_arm).toBe('cross-venue-price-transfer');
      expect(store.getFairValue('0xkalshi')?.fair_prob_yes).toBe(0.56);
      expect(store.getFairValue('0xcalib')?.strategy_arm).toBe('calibration-hold');
      expect(store.getFairValue('0xneg-a')?.strategy_arm).toBe('negrisk-structural-arb');
      expect(store.getFairValue('0xneg-b')?.strategy_arm).toBe('negrisk-structural-arb');
      // Manual Qwen FV must remain untouched
      expect(store.getFairValue('0xmanual')?.fair_prob_yes).toBe(0.62);
      expect(store.getFairValue('0xstale')).toBeNull();
      expect(store.getFairValue('0xwild')).toBeNull();
      expect(store.getFairValue('0xopen')).toBeNull();
      expect(store.getFairValue('0xuma')).toBeNull();

      const line = formatAutoSeedLine(summary);
      expect(line).toContain('FAIR_VALUE_AUTO_SEED: armed=4 skippedFresh=1 (TTL 45m)');

      // AN_BINH freezes all auto-seeding
      const frozen = computeWarPosture({ dailyRealizedPnl: -48, openMtmPnl: 0 });
      const frozenRes = autoSeedFairValues(store, {
        nowMs: now,
        posture: frozen,
        openPositions: [],
        calibPick: null,
        kyChinhProposals: [],
        candidates: [
          { conditionId: '0xfrozen', question: 'Frozen?', theme: 'fed-cuts', yesTokenId: 'ty-f', noTokenId: 'tn-f', polyYesMid: 0.48, umaRiskLevel: 'LOW', hoursToExpiry: 48, kalshiYesMid: 0.56, kalshiObservedAtMs: now - 60_000, kalshiTicker: 'KXFRZ' },
        ],
      });
      expect(frozenRes.armedCount).toBe(0);
      expect(store.getFairValue('0xfrozen')).toBeNull();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
