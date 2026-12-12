import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateClusterExposure, resolveMacroCluster } from '../poly-exposure-graph';
import { formatKyChinhProposalLines, generateKyChinhProposals } from '../poly-ky-chinh-subgraph';
import { computeWarPosture } from '../poly-binh-phap-engine';
import { executeKyChinhBasket } from '../poly-binh-phap-basket';
import { SqlitePaperStore } from '../sqlite-paper-store';

describe('Loop + Graph Binh Pháp (Exposure Graph + KY_CHINH Subgraph)', () => {
  it('Step 1: detects hidden correlation across differently-named themes in the same macro cluster', () => {
    expect(resolveMacroCluster('fed-cuts')).toBe('us-macro');
    expect(resolveMacroCluster('cpi-inflation')).toBe('us-macro');
    expect(resolveMacroCluster('us-recession')).toBe('us-macro');
    expect(resolveMacroCluster('btc')).toBe('crypto-beta');
    expect(resolveMacroCluster('iran-ceasefire')).toBe('geopolitics');
    expect(resolveMacroCluster('uncorrelated-weather')).toBeNull();

    // 3 existing us-macro trades under 3 different theme slugs -> adding a 4th us-macro trade must be blocked
    const blocked = evaluateClusterExposure({
      openPositions: [
        { id: '0x1', theme: 'fed-cuts', sizeUsd: 20 },
        { id: '0x2', theme: 'cpi-inflation', sizeUsd: 20 },
        { id: '0x3', theme: 'us-recession', sizeUsd: 20 },
      ],
      candidate: { id: '0x4', theme: 'fomc-rates', sizeUsd: 20 },
      maxEffectiveCount: 3.0,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.cluster).toBe('us-macro');
    expect(blocked.effectiveCount).toBe(3.25);

    // Uncorrelated crypto-beta candidate passes cleanly
    const allowed = evaluateClusterExposure({
      openPositions: [
        { id: '0x1', theme: 'fed-cuts', sizeUsd: 20 },
        { id: '0x2', theme: 'cpi-inflation', sizeUsd: 20 },
        { id: '0x3', theme: 'us-recession', sizeUsd: 20 },
      ],
      candidate: { id: '0x5', theme: 'btc', sizeUsd: 20 },
      maxEffectiveCount: 3.0,
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.effectiveCount).toBe(1);
  });

  it('Step 1 (basket integration): blocks executeKyChinhBasket when hidden macro cluster cap is breached', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-graph-basket-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      store.record({ id: 'p1', marketId: '0x1', side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'macro-consensus-arb', source: 't', confidence: 0.75, estProb: 0.6, thesis: 'Fed cut macro thesis', theme: 'fed-cuts', mode: 'active', createdAt: now });
      store.record({ id: 'p2', marketId: '0x2', side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'macro-consensus-arb', source: 't', confidence: 0.75, estProb: 0.6, thesis: 'CPI inflation thesis', theme: 'cpi-inflation', mode: 'active', createdAt: now + 1 });
      store.record({ id: 'p3', marketId: '0x3', side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'macro-consensus-arb', source: 't', confidence: 0.75, estProb: 0.6, thesis: 'US recession thesis', theme: 'us-recession', mode: 'active', createdAt: now + 2 });

      expect(() =>
        executeKyChinhBasket(store, {
          theme: 'fomc-rates',
          strategyArm: 'macro-consensus-arb',
          confidence: 0.75,
          thesis: 'FOMC rates paired basket thesis',
          nowMs: now + 10,
          legs: [
            { role: 'CHINH', marketId: '0x4', side: 'YES', sizeUsd: 10, entryPrice: 0.5, estProbYes: 0.6 },
            { role: 'KY', marketId: '0x5', side: 'NO', sizeUsd: 5, entryPrice: 0.4, estProbYes: 0.5 },
          ],
        }),
      ).toThrow(/Hidden-correlation cluster cap/);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Step 3: generates NegRisk / Cross-Venue KY_CHINH proposals sized by dynamic bankroll and posture', () => {
    const posture = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    const proposals = generateKyChinhProposals({
      posture,
      bankrollUsd: 800,
      nowMs: now,
      candidates: [
        {
          conditionId: '0xnegrisk-leg-a',
          question: 'Fed cuts 25bps?',
          theme: 'fed-cuts',
          eventGroupKey: 'fomc-dec:negrisk',
          side: 'YES',
          entryPrice: 0.45,
          estProbYes: 0.56,
          netEdge: 0.11,
          isNegRisk: true,
          kalshiMatch: { ticker: 'KXFED-25', eventTicker: 'KXFED', title: 'Fed 25bps', yesBid: 0.53, yesAsk: 0.57, yesMid: 0.55, closeTime: null, observedAtMs: now - 1000 },
        },
        {
          conditionId: '0xnegrisk-leg-b',
          question: 'Fed holds steady?',
          theme: 'fed-cuts',
          eventGroupKey: 'fomc-dec:negrisk',
          side: 'NO',
          entryPrice: 0.50,
          estProbYes: 0.42,
          netEdge: 0.08,
          isNegRisk: true,
        },
      ],
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.kind).toBe('NEGRISK_PAIR');
    expect(proposals[0]!.kalshiTicker).toBe('KXFED-25');
    expect(proposals[0]!.totalStakeUsd).toBeLessThanOrEqual(posture.maxStakeUsd);
    expect(proposals[0]!.legs[0].role).toBe('CHINH');
    expect(proposals[0]!.legs[1].role).toBe('KY');
    const lines = formatKyChinhProposalLines(proposals);
    expect(lines[0]).toContain('KY_CHINH SUBGRAPH PROPOSALS');
    expect(lines[1]).toContain('Kalshi=KXFED-25');

    // AN_BINH freezes all proposals
    const frozen = computeWarPosture({ dailyRealizedPnl: -48, openMtmPnl: 0 });
    expect(generateKyChinhProposals({ posture: frozen, candidates: [] })).toEqual([]);

    // Non-NegRisk general theme without Kalshi match must NOT emit bogus NEGRISK_PAIR
    expect(
      generateKyChinhProposals({
        posture,
        bankrollUsd: 1000,
        candidates: [
          { conditionId: '0xg1', question: 'Q1', theme: 'general', eventGroupKey: 'general:theme', side: 'YES', entryPrice: 0.45, estProbYes: 0.56, netEdge: 0.11, isNegRisk: false },
          { conditionId: '0xg2', question: 'Q2', theme: 'general', eventGroupKey: 'general:theme', side: 'NO', entryPrice: 0.45, estProbYes: 0.44, netEdge: 0.11, isNegRisk: false },
        ],
      }),
    ).toEqual([]);

    // Tiny Quarter-Kelly sum (< $10) returns [] instead of inflating above Quarter-Kelly
    expect(
      generateKyChinhProposals({
        posture,
        bankrollUsd: 200,
        candidates: [
          { conditionId: '0xt1', question: 'T1', theme: 'fed-cuts', eventGroupKey: 'fomc:negrisk', side: 'YES', entryPrice: 0.45, estProbYes: 0.50, netEdge: 0.05, isNegRisk: true },
          { conditionId: '0xt2', question: 'T2', theme: 'fed-cuts', eventGroupKey: 'fomc:negrisk', side: 'NO', entryPrice: 0.45, estProbYes: 0.50, netEdge: 0.05, isNegRisk: true },
        ],
      }),
    ).toEqual([]);

    // 2-leg basket counts as candidateWeight=2.0 -> 2 open us-macro (2*0.75=1.5) + 2.0 = 3.5 > 3.0 blocked
    const basketBlocked = evaluateClusterExposure({
      openPositions: [
        { id: '0x1', theme: 'fed-cuts', sizeUsd: 15 },
        { id: '0x2', theme: 'cpi-inflation', sizeUsd: 15 },
      ],
      candidate: { id: 'basket-fomc', theme: 'fomc-rates', sizeUsd: 20 },
      candidateWeight: 2,
      maxEffectiveCount: 3.0,
    });
    expect(basketBlocked.allowed).toBe(false);
    expect(basketBlocked.effectiveCount).toBe(3.5);
  });
});
