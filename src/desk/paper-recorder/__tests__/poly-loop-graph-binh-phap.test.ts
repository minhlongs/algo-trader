import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateClusterExposure, resolveMacroCluster } from '../poly-exposure-graph';
import { formatKyChinhProposalLines, generateKyChinhProposals } from '../poly-ky-chinh-subgraph';
import { formatCalibrationHoldLine, selectCalibrationHoldCandidate } from '../poly-calibration-selector';
import { evaluateStrategyTournament } from '../strategy-tournament';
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

    // P2: kyUsd-first rounding in $10.00-$14.28 band keeps totalUsd strictly equal to rawTotal (never inflated)
    const tightPair = generateKyChinhProposals({
      posture,
      bankrollUsd: 260,
      candidates: [
        { conditionId: '0xp1', question: 'P1', theme: 'fed-cuts', eventGroupKey: 'fomc:negrisk', side: 'YES', entryPrice: 0.50, estProbYes: 0.55, netEdge: 0.05, isNegRisk: true },
        { conditionId: '0xp2', question: 'P2', theme: 'fed-cuts', eventGroupKey: 'fomc:negrisk', side: 'NO', entryPrice: 0.50, estProbYes: 0.45, netEdge: 0.05, isNegRisk: true },
      ],
    });
    // Each leg Kelly = 260 * 0.25 * (0.05 / 0.50) = 6.50 -> sum = 13.00 -> kyUsd=5.00, chinhUsd=8.00 -> total=13.00
    expect(tightPair).toHaveLength(1);
    expect(tightPair[0]!.totalStakeUsd).toBe(13);
    expect(tightPair[0]!.legs[0].sizeUsd).toBe(8);
    expect(tightPair[0]!.legs[1].sizeUsd).toBe(5);
  });

  it('Brier Calibration Velocity: selects shortest <=72h LOW-UMA cluster-safe candidate when resolvedBrierCount < 10', () => {
    const posture = computeWarPosture({ dailyRealizedPnl: 0, openMtmPnl: 0 });
    const pick = selectCalibrationHoldCandidate({
      posture,
      resolvedBrierCount: 0,
      bankrollUsd: 1000,
      openPositions: [
        { id: '0xo1', theme: 'btc', sizeUsd: 20 },
        { id: '0xo2', theme: 'btc', sizeUsd: 20 },
        { id: '0xo3', theme: 'eth-crypto', sizeUsd: 20 },
      ],
      candidates: [
        // Blocked because already in openPositions (open trade or resting ambush)
        { conditionId: '0xo1', question: 'Already held?', theme: 'weather', side: 'YES', entryPrice: 0.5, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 6, umaRiskLevel: 'LOW' },
        // Rejected by invalid estProbYes
        { conditionId: '0xbadprob', question: 'NaN prob?', theme: 'weather', side: 'YES', entryPrice: 0.5, estProbYes: Number.NaN, netEdge: 0.08, hoursToExpiry: 8, umaRiskLevel: 'LOW' },
        // Blocked by crypto-beta cluster saturation
        { conditionId: '0xcrypto', question: 'SOL > 200?', theme: 'sol', side: 'YES', entryPrice: 0.5, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 12, umaRiskLevel: 'LOW' },
        // Rejected by MEDIUM UMA
        { conditionId: '0xmed', question: 'Subjective?', theme: 'weather', side: 'YES', entryPrice: 0.5, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 10, umaRiskLevel: 'MEDIUM' },
        // Rejected by >72h expiry
        { conditionId: '0xlong', question: 'Next month?', theme: 'weather', side: 'YES', entryPrice: 0.5, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 120, umaRiskLevel: 'LOW' },
        // Eligible uncorrelated 24h LOW-UMA
        { conditionId: '0xclean24', question: 'NYC temp > 40F?', theme: 'weather', side: 'YES', entryPrice: 0.5, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 24, umaRiskLevel: 'LOW' },
      ],
    });
    expect(pick).not.toBeNull();
    expect(pick!.conditionId).toBe('0xclean24');
    expect(pick!.sizeUsd).toBeLessThanOrEqual(15);
    const hint = formatCalibrationHoldLine(pick, 0);
    expect(hint).toContain('CALIBRATION_HOLD (0/10 resolved Brier)');
    expect(hint).toContain('--prob 0.58');

    // Auto-disables once >= 10 resolved Brier samples exist
    expect(
      selectCalibrationHoldCandidate({
        posture,
        resolvedBrierCount: 10,
        openPositions: [],
        candidates: [{ conditionId: '0xclean24', question: 'NYC temp?', theme: 'weather', side: 'YES', entryPrice: 0.5, estProbYes: 0.58, netEdge: 0.08, hoursToExpiry: 24, umaRiskLevel: 'LOW' }],
      }),
    ).toBeNull();
  });

  it('Zombie-Resurrection Guard: gen >= 3 pruned arm requires >=5 shadow trades & >=+350bps CLV, promotes at 0.45x, and persists across ticks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-zombie-guard-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      store.evolveStrategyRule('barrier-vol-quant', 'v2 rule', now - 20_000);
      store.evolveStrategyRule('barrier-vol-quant', 'v3 rule', now - 10_000);
      // 3 positive shadow trades at +360bps (enough for gen 2, NOT enough for gen >= 3 which requires >=5)
      for (let i = 0; i < 3; i++) {
        store.record({ id: `s-${i}`, marketId: `0xs${i}`, side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'barrier-vol-quant', source: 't', confidence: 0.75, estProb: 0.6, thesis: 'Shadow probe', theme: 'btc', mode: 'shadow', createdAt: now + i });
        store.updateTradeMtm(`s-${i}`, { mtmPrice: 0.54, mtmPnl: 2.0, clvBps: 360, updatedAt: now + 100 });
      }
      const blockedGen3Count = evaluateStrategyTournament(store, { now: now + 200 }).find((e) => e.name === 'barrier-vol-quant');
      expect(blockedGen3Count?.status).toBe('pruned');

      // 5 shadow trades at +300bps (clears gen 2's +250bps bar, MUST stay pruned under gen >= 3's +350bps bar)
      for (let i = 3; i < 5; i++) {
        store.record({ id: `s-${i}`, marketId: `0xs${i}`, side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'barrier-vol-quant', source: 't', confidence: 0.75, estProb: 0.6, thesis: 'Shadow probe', theme: 'btc', mode: 'shadow', createdAt: now + i });
      }
      for (let i = 0; i < 5; i++) {
        store.updateTradeMtm(`s-${i}`, { mtmPrice: 0.53, mtmPnl: 2.0, clvBps: 300, updatedAt: now + 250 });
      }
      const blockedGen3Clv = evaluateStrategyTournament(store, { now: now + 260 }).find((e) => e.name === 'barrier-vol-quant');
      expect(blockedGen3Clv?.status).toBe('pruned');

      // Raise all 5 shadow trades to +360bps (>= +350bps) -> promotes at 0.45x probation cap
      for (let i = 0; i < 5; i++) {
        store.updateTradeMtm(`s-${i}`, { mtmPrice: 0.54, mtmPnl: 2.0, clvBps: 360, updatedAt: now + 300 });
      }
      const promotedGen3 = evaluateStrategyTournament(store, { now: now + 400 }).find((e) => e.name === 'barrier-vol-quant');
      expect(promotedGen3?.status).toBe('active');
      expect(promotedGen3?.transition).toBe('PROMOTED_NOW');
      expect(promotedGen3?.kellyMultiplier).toBe(0.45);

      // Next tick with 0 post-promotion active trades must preserve 0.45x (must NOT reset to 0.60x)
      const nextTickGen3 = evaluateStrategyTournament(store, { now: now + 500 }).find((e) => e.name === 'barrier-vol-quant');
      expect(nextTickGen3?.status).toBe('active');
      expect(nextTickGen3?.kellyMultiplier).toBe(0.45);

      // P2 #1: 1 losing post-promotion active trade (< pruneMinTrades) must stay capped at <= 0.45x (must NOT jump to 0.57x/0.71x)
      store.record({ id: 'a-prob-loss', marketId: '0xpl1', side: 'YES', sizeUsd: 15, entryPrice: 0.5, strategy: 'barrier-vol-quant', source: 't', confidence: 0.7, estProb: 0.6, thesis: 'Probation trade', theme: 'btc', mode: 'active', createdAt: now + 505 });
      store.updateTradeMtm('a-prob-loss', { mtmPrice: 0.45, mtmPnl: -1.5, clvBps: -50, updatedAt: now + 506 });
      const probationLossTick = evaluateStrategyTournament(store, { now: now + 507 }).find((e) => e.name === 'barrier-vol-quant');
      expect(probationLossTick?.status).toBe('active');
      expect(probationLossTick?.kellyMultiplier).toBe(0.45);

      // P2 #2: CLV sample floor — 5 shadow trades where only 1 has finite clv_bps must NOT promote
      store.evolveStrategyRule('overreaction-fade', 'v2 rule', now - 20_000);
      store.evolveStrategyRule('overreaction-fade', 'v3 rule', now - 10_000);
      store.updateStrategyBandit('overreaction-fade', { status: 'pruned', kellyMultiplier: 0, alpha: 2, beta: 2, pruneReason: 'test-pruned', updatedAt: now - 5_000 });
      for (let i = 0; i < 5; i++) {
        store.record({ id: `of-${i}`, marketId: `0xof${i}`, side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'overreaction-fade', source: 't', confidence: 0.75, estProb: 0.6, thesis: 'Shadow probe', theme: 'btc', mode: 'shadow', createdAt: now + i });
        if (i === 0) {
          store.updateTradeMtm(`of-${i}`, { mtmPrice: 0.55, mtmPnl: 2.0, clvBps: 400, updatedAt: now + 100 });
        } else {
          store.closeEarly(`of-${i}`, { exitPrice: 0.55, pnl: 2.0, reason: 'TP', closedAt: now + 100 });
        }
      }
      const blockedSingleClv = evaluateStrategyTournament(store, { now: now + 508 }).find((e) => e.name === 'overreaction-fade');
      expect(blockedSingleClv?.status).toBe('pruned');

      // countResolvedActiveTrades: counts only settled active trades with valid est_prob in (0, 1)
      store.record({ id: 'a-brier', marketId: '0xab1', side: 'YES', sizeUsd: 10, entryPrice: 0.5, strategy: 'calibration-hold', source: 't', confidence: 0.7, estProb: 0.6, thesis: 'Resolved with prob', theme: 'weather', mode: 'active', createdAt: now + 510 });
      store.markResolved('a-brier', { outcome: 'YES', exitPrice: 1, pnl: 10, resolutionSource: 'gamma', resolvedAt: now + 520 });
      store.record({ id: 'a-noprob', marketId: '0xab2', side: 'YES', sizeUsd: 10, entryPrice: 0.5, strategy: 'calibration-hold', source: 't', confidence: 0.7, thesis: 'Resolved without prob', theme: 'weather', mode: 'active', createdAt: now + 530 });
      store.markResolved('a-noprob', { outcome: 'YES', exitPrice: 1, pnl: 10, resolutionSource: 'gamma', resolvedAt: now + 540 });
      store.record({ id: 'a-early', marketId: '0xab3', side: 'YES', sizeUsd: 10, entryPrice: 0.5, strategy: 'calibration-hold', source: 't', confidence: 0.7, estProb: 0.6, thesis: 'Early exit', theme: 'weather', mode: 'active', createdAt: now + 550 });
      store.closeEarly('a-early', { exitPrice: 0.6, pnl: 2, reason: 'TP', closedAt: now + 560 });
      store.markResolved('s-0', { outcome: 'YES', exitPrice: 1, pnl: 20, resolutionSource: 'gamma', resolvedAt: now + 570 });
      expect(store.countResolvedActiveTrades()).toBe(1);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Repeat-offender circuit-breaker: gen >= 3 active arm bleeding past loss/CLV cap is pruned immediately (no 4-trade wait)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-circuit-breaker-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      // v1 rule created long ago, v2 rule at now - 20s => arm gen 2 -> v3 rule at now - 10s => gen 3
      store.evolveStrategyRule('barrier-vol-quant', 'v2 rule', now - 20_000);
      store.evolveStrategyRule('barrier-vol-quant', 'v3 rule', now - 10_000);
      // Arm is already active (gen 3, probation). Promote it to active explicitly, then add 1 bleeding trade.
      store.updateStrategyBandit('barrier-vol-quant', { status: 'active', kellyMultiplier: 0.45, alpha: 2, beta: 2, pruneReason: null, updatedAt: now - 1_000 });
      store.record({ id: 'r-bleed', marketId: '0xrb', side: 'YES', sizeUsd: 60, entryPrice: 0.5, strategy: 'barrier-vol-quant', source: 't', confidence: 0.7, estProb: 0.6, thesis: 'Bleeding probe', theme: 'btc', mode: 'active', createdAt: now + 1 });
      store.updateTradeMtm('r-bleed', { mtmPrice: 0.4, mtmPnl: -60, clvBps: -500, updatedAt: now + 2 });
      const circuitTick = evaluateStrategyTournament(store, { now: now + 3, pruneMaxLossUsd: 35, pruneMinClvBps: -350 }).find((e) => e.name === 'barrier-vol-quant');
      expect(circuitTick?.status).toBe('pruned');
      expect(circuitTick?.transition).toBe('PRUNED_NOW');
      expect(circuitTick?.pruneReason).toContain('repeat-offender circuit');
      expect(circuitTick?.kellyMultiplier).toBe(0);

      // Same arm with only 1 active trade but NOT bleeding must NOT be pruned (still < 4 evaluated trades)
      store.evolveStrategyRule('macro-consensus-arb', 'v2 rule', now - 20_000);
      store.evolveStrategyRule('macro-consensus-arb', 'v3 rule', now - 10_000);
      store.record({ id: 'r-ok', marketId: '0xrb2', side: 'YES', sizeUsd: 20, entryPrice: 0.5, strategy: 'macro-consensus-arb', source: 't', confidence: 0.7, estProb: 0.6, thesis: 'Fine probe', theme: 'us-macro', mode: 'active', createdAt: now + 1 });
      store.updateTradeMtm('r-ok', { mtmPrice: 0.51, mtmPnl: 0.5, clvBps: 100, updatedAt: now + 2 });
      const noCircuitTick = evaluateStrategyTournament(store, { now: now + 3 }).find((e) => e.name === 'macro-consensus-arb');
      expect(noCircuitTick?.status).toBe('active');
      expect(noCircuitTick?.transition).toBeNull();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
