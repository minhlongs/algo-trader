import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  listMakerAmbushes,
  makeAmbushMaintenanceProbe,
  makeSweepSnapshotCache,
  placeMakerAmbush,
  sweepAndFillMakerAmbushes,
} from '../poly-binh-phap-ambush';
import { executeKyChinhBasket } from '../poly-binh-phap-basket';
import type { MarketInspectionReport, VwapSideSummary } from '../poly-desk-inspector';
import type { MakerAmbushRow } from '../poly-binh-phap-types';

// H1 (wave-33 review): unit-test the live probe factories without touching the network.
// The spy replaces ONLY inspectMarketLive so makeSweepSnapshotCache memoization is
// directly observable; every other poly-desk-inspector export is preserved via importOriginal.
const { inspectSpy } = vi.hoisted(() => ({ inspectSpy: vi.fn() }));
vi.mock('../poly-desk-inspector', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../poly-desk-inspector')>();
  return { ...orig, inspectMarketLive: inspectSpy };
});

const requireCjs = createRequire(import.meta.url);
const GUARD_PATH = path.resolve(__dirname, '../../../../scripts/polykit-metal/hooks/poly-risk-guard.cjs');

describe('PolyKit v4 Honest 0%-Fee Maker Ambush, Kỳ-Chính Baskets, and WarPosture Guard', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 11, 9, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'binh-phap-ambush-'));
    dbPath = path.join(tmpDir, 'paper-trades.db');
    store = new SqlitePaperStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fills resting Maker Ambush at 0% taker fee ONLY when real ask/print crosses <= limitPrice', async () => {
    // Rejects crossing bestAsk directly
    expect(() =>
      placeMakerAmbush(store, {
        conditionId: '0xshut',
        question: 'US shutdown Friday?',
        tokenId: 'tok-no',
        side: 'NO',
        limitPrice: 0.89,
        currentBestAsk: 0.885,
        sizeUsd: 20,
        estProbYes: 0.04,
        confidence: 0.72,
        strategyArm: 'endgame-bond',
        theme: 'us-fiscal',
        thesis: 'Senate spending bill scheduled; passive bid below ask',
        nowMs: now,
      }),
    ).toThrow(/below current bestAsk/);

    const amb = placeMakerAmbush(store, {
      conditionId: '0xshut',
      question: 'US shutdown Friday?',
      tokenId: 'tok-no',
      side: 'NO',
      limitPrice: 0.875,
      currentBestAsk: 0.895,
      sizeUsd: 20,
      estProbYes: 0.04,
      confidence: 0.72,
      strategyArm: 'endgame-bond',
      theme: 'us-fiscal',
      thesis: 'Senate spending bill scheduled; passive bid below ask',
      nowMs: now,
    });
    expect(amb.status).toBe('resting');

    // No fill while bestAsk=0.89 > 0.875 and prints=0.888 > 0.875
    const noFill = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 60_000,
      quoteProbe: async () => ({ bestAsk: 0.89, lowestPrintSincePlacement: 0.888 }),
    });
    expect(noFill).toHaveLength(0);

    // Honest fill when panic wick prints at 0.872 <= 0.875 -> 0% taker fee!
    const filled = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 120_000,
      quoteProbe: async () => ({ bestAsk: 0.882, lowestPrintSincePlacement: 0.872 }),
    });
    expect(filled).toHaveLength(1);
    expect(filled[0].entry_price).toBe(0.875);
    expect(filled[0].taker_fee).toBe(0);
    expect(filled[0].slippage_bps).toBe(0);
    expect(filled[0].source).toBe('binh-phap-maker');
    expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now + 120_000 })).toHaveLength(0);
  });

  describe('ALPHA-04 Engine C maker-quote maintenance sweep', () => {
    function placeShutAmbush(limitPrice = 0.875) {
      return placeMakerAmbush(store, {
        conditionId: '0xshut',
        question: 'US shutdown Friday?',
        tokenId: 'tok-no',
        side: 'NO',
        limitPrice,
        currentBestAsk: 0.895,
        sizeUsd: 20,
        estProbYes: 0.04,
        confidence: 0.72,
        strategyArm: 'endgame-bond',
        theme: 'us-fiscal',
        thesis: 'Senate spending bill scheduled; passive bid below ask',
        nowMs: now,
      });
    }

    it('CANCEL_ADVERSE cancels the resting bid BEFORE any fill evaluation', async () => {
      placeShutAmbush();
      let quoteProbed = false;
      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => ({
          decision: 'CANCEL_ADVERSE',
          remainingEdgeBps: -40,
          suggestedLimitPrice: null,
          reason: 'ref venue eroded edge below floor',
        }),
        quoteProbe: async () => {
          quoteProbed = true;
          return { bestAsk: 0.87, lowestPrintSincePlacement: null };
        },
      });
      expect(filled).toHaveLength(0);
      expect(quoteProbed).toBe(false);
      const rows = listMakerAmbushes(store, { nowMs: now + 60_000 });
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('cancelled');
    });

    it('REPRICE lowers the resting limit so the fill check uses the fresh edge', async () => {
      placeShutAmbush();
      const first = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => ({
          decision: 'REPRICE',
          remainingEdgeBps: 60,
          suggestedLimitPrice: 0.85,
          reason: 'remaining edge below 80% of initial',
        }),
        quoteProbe: async () => ({ bestAsk: 0.86, lowestPrintSincePlacement: null }),
      });
      // 0.86 would have filled the stale 0.875 limit; the repriced 0.85 must NOT fill.
      expect(first).toHaveLength(0);
      const resting = listMakerAmbushes(store, { restingOnly: true, nowMs: now + 60_000 });
      expect(resting).toHaveLength(1);
      expect(resting[0].limit_price).toBe(0.85);

      const second = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 120_000,
        maintenanceProbe: async () => ({
          decision: 'KEEP',
          remainingEdgeBps: 90,
          suggestedLimitPrice: null,
          reason: 'edge intact',
        }),
        quoteProbe: async () => ({ bestAsk: 0.849, lowestPrintSincePlacement: null }),
      });
      expect(second).toHaveLength(1);
      expect(second[0].entry_price).toBe(0.85);
    });

    it('ignores REPRICE suggestions that sit above the resting limit', async () => {
      placeShutAmbush();
      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => ({
          decision: 'REPRICE',
          remainingEdgeBps: 60,
          suggestedLimitPrice: 0.92,
          reason: 'bogus upward suggestion',
        }),
        quoteProbe: async () => ({ bestAsk: 0.87, lowestPrintSincePlacement: null }),
      });
      // Limit stays 0.875 (upward reprice rejected) -> honest fill at the original limit.
      expect(filled).toHaveLength(1);
      expect(filled[0].entry_price).toBe(0.875);
    });

    it('fails open when the maintenance probe throws (bid kept, fill still evaluated)', async () => {
      placeShutAmbush();
      const filled = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => {
          throw new Error('maintenance probe exploded');
        },
        quoteProbe: async () => ({ bestAsk: 0.87, lowestPrintSincePlacement: null }),
      });
      expect(filled).toHaveLength(1);
      expect(filled[0].entry_price).toBe(0.875);
    });

    it('runs maintenance-only sweeps (no quoteProbe) and still cancels adverse bids', async () => {
      placeShutAmbush();
      const out = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 60_000,
        maintenanceProbe: async () => ({
          decision: 'CANCEL_ADVERSE',
          remainingEdgeBps: -10,
          suggestedLimitPrice: null,
          reason: 'stale reference quote',
        }),
      });
      expect(out).toHaveLength(0);
      expect(listMakerAmbushes(store, { restingOnly: true, nowMs: now + 60_000 })).toHaveLength(0);
    });
  });

  describe('ALPHA-04 live probe factories (makeAmbushMaintenanceProbe / makeSweepSnapshotCache)', () => {
    function sideSummary(over: Partial<VwapSideSummary> = {}): VwapSideSummary {
      return {
        bestBid: 0.49, bestAsk: 0.51, spread: 0.02, vwapPrice: 0.5, filledUsd: 0, filledShares: 0,
        unfilledUsd: 0, sufficientDepth: true, depthWithin4cUsd: 300, bidDepthWithin4cUsd: 300,
        obi4c: 0, microPrice: 0.5, microLeadBps: 0, executionRegime: 'TAKER_OK', slippageBps: 0,
        takerFeeRate: 0, effectiveCostWithFee: null, minRequiredWinProb: null, ...over,
      };
    }

    function snap(over: { yes?: Partial<VwapSideSummary>; no?: Partial<VwapSideSummary> } = {}): MarketInspectionReport {
      return {
        conditionId: '0xshut', question: 'US shutdown Friday?', description: 'factory unit test', endDateIso: null,
        hoursToExpiry: null, velocityDays: null, category: 'politics', theme: 'us-fiscal',
        targetSizeUsd: 20, yes: sideSummary(over.yes), no: sideSummary(over.no),
        uma: { riskLevel: 'LOW', flags: [], theme: 'us-fiscal' }, tape: null,
      };
    }

    function ambRow(over: Partial<MakerAmbushRow> = {}): MakerAmbushRow {
      return {
        id: 'amb-factory', condition_id: '0xshut', question: 'US shutdown Friday?', token_id: 'tok-no',
        side: 'YES', limit_price: 0.4, size_usd: 20, est_prob_yes: 0.5, confidence: 0.72,
        strategy_arm: 'endgame-bond', theme: 'us-fiscal', thesis: 'factory unit test thesis', status: 'resting',
        created_at: now, expires_at: now + 60_000, filled_trade_id: null, ...over,
      };
    }

    it('passes the YES-side microPrice through as fair and KEEPes an intact edge', async () => {
      const probe = makeAmbushMaintenanceProbe(async () => snap({ yes: { microPrice: 0.5 } }));
      const rep = await probe(ambRow());
      expect(rep).not.toBeNull();
      expect(rep?.decision).toBe('KEEP');
      expect(rep?.remainingEdgeBps).toBe(980); // (0.50 - 0.40) * 10_000 - 20bps basis buffer
      expect(rep?.suggestedLimitPrice).toBe(0.4);
    });

    it('inverts the NO-side external oracle fair and CANCELs when the edge erodes below half', async () => {
      // NO bid at 0.875 with est_prob_yes 0.04 => pWinSide 0.96, initial edge 850bps.
      // External oracle fairYes 0.10 => NO fair 0.90 => remaining 230bps <= 0.5 * 850 => CANCEL_ADVERSE.
      const probe = makeAmbushMaintenanceProbe(async () => snap({ no: { microPrice: 0.88 } }), () => 0.1);
      const rep = await probe(ambRow({ side: 'NO', limit_price: 0.875, est_prob_yes: 0.04 }));
      expect(rep?.decision).toBe('CANCEL_ADVERSE');
      expect(rep?.remainingEdgeBps).toBe(230);
    });

    it('REPRICEs when external oracle fair drops remaining edge below 80% of initial but stays above cancel floor', async () => {
      const probe = makeAmbushMaintenanceProbe(async () => snap({ yes: { microPrice: 0.41 } }), () => 0.46);
      const rep = await probe(ambRow());
      expect(rep?.decision).toBe('REPRICE');
      expect(rep?.remainingEdgeBps).toBe(580); // 600 - 20bps buffer
      expect(rep?.suggestedLimitPrice).toBe(0.358); // 0.46 - (1000 + 20) / 10_000
    });

    it('falls back to model est_prob_yes when no external oracle is provided (never self-cancels on internal microPrice)', async () => {
      const noExtProbe = makeAmbushMaintenanceProbe(async () => snap({ yes: { microPrice: 0.405, vwapPrice: 0.405 } }));
      expect((await noExtProbe(ambRow()))?.decision).toBe('KEEP');

      const nanExtProbe = makeAmbushMaintenanceProbe(
        async () => snap({ yes: { microPrice: Number.NaN, vwapPrice: null } }),
        () => Number.NaN,
      );
      expect((await nanExtProbe(ambRow()))?.decision).toBe('KEEP');
    });

    it('returns null when the snapshot fetch fails open (null snap)', async () => {
      const probe = makeAmbushMaintenanceProbe(async () => null);
      expect(await probe(ambRow())).toBeNull();
    });

    it('still produces a decision on a zero/crossed top-of-book (toxicity degrades to 0, no crash)', async () => {
      const probe = makeAmbushMaintenanceProbe(async () =>
        snap({ yes: { bestBid: null, bestAsk: 0.51, bidDepthWithin4cUsd: 0, depthWithin4cUsd: 0 } }),
      );
      const rep = await probe(ambRow());
      expect(rep?.decision).toBe('KEEP');
    });

    it('makeSweepSnapshotCache memoizes per conditionId+size and fails open on rejection', async () => {
      inspectSpy.mockReset();
      inspectSpy.mockResolvedValue(snap());
      const fetchSnap = makeSweepSnapshotCache();
      const a = await fetchSnap('0xshut', 20);
      const b = await fetchSnap('0xshut', 20);
      expect(inspectSpy).toHaveBeenCalledTimes(1); // same conditionId+size => one live fetch
      expect(a).toBe(b);
      await fetchSnap('0xshut', 25);
      expect(inspectSpy).toHaveBeenCalledTimes(2); // different size => fresh fetch
      inspectSpy.mockRejectedValueOnce(new Error('network down'));
      expect(await fetchSnap('0xother', 20)).toBeNull(); // rejection fails open to null
    });
  });

  it('executes atomic 2-leg Kỳ-Chính baskets and enforces PHONG_NGU $15 stake cap in poly-risk-guard.cjs', () => {
    const legs = executeKyChinhBasket(store, {
      theme: 'central-banks',
      strategyArm: 'negrisk-structural-arb',
      confidence: 0.75,
      thesis: 'Chile NegRisk overround 1.058: CHINH hold YES + KY hike NO fade',
      nowMs: now,
      legs: [
        { marketId: '0xchile-hold', side: 'YES', sizeUsd: 25, entryPrice: 0.88, estProbYes: 0.94, role: 'CHINH' },
        { marketId: '0xchile-hike', side: 'NO', sizeUsd: 15, entryPrice: 0.9, estProbYes: 0.03, role: 'KY' },
      ],
    });
    expect(legs).toHaveLength(2);
    expect(legs[0].entry_price).toBe(0.88);
    expect(legs[1].entry_price).toBe(0.9);
    expect(store.list({ status: 'open', mode: 'active' })).toHaveLength(2);

    // Simulate -$38 daily realized loss -> triggers PHONG_NGU (edge >= 8%, maxStake <= $15) in poly-risk-guard.cjs!
    store.record({
      id: 'loss-day',
      marketId: '0xloss',
      side: 'YES',
      sizeUsd: 38,
      entryPrice: 0.5,
      strategy: 'catalyst-news-lag',
      source: 'qwen',
      confidence: 0.7,
      theme: 'geopolitics',
      createdAt: now - 5000,
    });
    store.markResolved('loss-day', {
      exitPrice: 0,
      pnl: -38,
      outcome: 'NO',
      resolutionSource: 'clob-api',
      resolvedAt: now - 1000,
    });

    const { evaluateToolCall } = requireCjs(GUARD_PATH);
    // 6% edge or $25 stake is blocked under PHONG_NGU!
    const thinEdge = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command:
            'poly-ledger ambush --market 0xdef1 --side YES --limit-price 0.40 --size 12 --prob 0.46 --confidence 0.75 --strategy endgame-bond --theme ai-tech --thesis "Only 6% edge in defensive posture"',
        },
      },
      { dbPath, now },
    );
    expect(thinEdge.code).toBe('P3_INSUFFICIENT_EDGE');

    const overStake = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command:
            'poly-ledger ambush --market 0xdef1 --side YES --limit-price 0.40 --size 25 --prob 0.50 --confidence 0.75 --strategy endgame-bond --theme ai-tech --thesis "10% edge but $25 > $15 PHONG_NGU cap"',
        },
      },
      { dbPath, now },
    );
    expect(overStake.code).toBe('P3_WAR_POSTURE_STAKE_CAP');

    const validDef = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command:
            'poly-ledger ambush --market 0xdef1 --side YES --limit-price 0.40 --size 15 --prob 0.50 --confidence 0.75 --strategy endgame-bond --theme ai-tech --thesis "10% edge and $15 stake fits PHONG_NGU"',
        },
      },
      { dbPath, now },
    );
    expect(validDef.blocked).toBe(false);

    // Basket exceeding $15 PHONG_NGU cap is blocked; $15 basket with >=8% weighted edge passes!
    const overBasket = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command: `poly-ledger add-basket --theme equities-macro --strategy negrisk-structural-arb --confidence 0.78 --thesis "Paired macro basket over cap" --legs '${JSON.stringify([
            { marketId: '0xb1', side: 'YES', sizeUsd: 15, entryPrice: 0.4, estProbYes: 0.52, role: 'CHINH' },
            { marketId: '0xb2', side: 'NO', sizeUsd: 10, entryPrice: 0.85, estProbYes: 0.05, role: 'KY' },
          ])}'`,
        },
      },
      { dbPath, now },
    );
    expect(overBasket.code).toBe('P3_WAR_POSTURE_STAKE_CAP');

    const okBasket = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command: `poly-ledger add-basket --theme equities --strategy negrisk-structural-arb --confidence 0.78 --thesis "Paired equities basket inside $15 cap" --legs '${JSON.stringify([
            { marketId: '0xb1', side: 'YES', sizeUsd: 9, entryPrice: 0.4, estProbYes: 0.52, role: 'CHINH' },
            { marketId: '0xb2', side: 'NO', sizeUsd: 6, entryPrice: 0.85, estProbYes: 0.05, role: 'KY' },
          ])}'`,
        },
      },
      { dbPath, now },
    );
    expect(okBasket.blocked).toBe(false);

    // P2-1: --skip-clob-check on add-basket is blocked by poly-risk-guard
    const skipBasket = evaluateToolCall(
      {
        tool_name: 'Bash',
        tool_input: {
          command: `poly-ledger add-basket --skip-clob-check --theme equities-macro --strategy negrisk-structural-arb --confidence 0.78 --thesis "Bypass attempt" --legs '${JSON.stringify([
            { marketId: '0xb1', side: 'YES', sizeUsd: 9, entryPrice: 0.4, estProbYes: 0.52, role: 'CHINH' },
          ])}'`,
        },
      },
      { dbPath, now },
    );
    expect(skipBasket.code).toBe('P3_SKIP_CLOB_FORBIDDEN');
  });

  it('ALPHA-04: sweepAndFillMakerAmbushes auto-cancels adverse resting bids via evaluateMakerQuoteMaintenance (CANCEL_ADVERSE)', async () => {
    const amb = placeMakerAmbush(store, {
      conditionId: '0xadverse1',
      question: 'Will CPI print below 3.0%?',
      tokenId: 'tok-adverse-yes',
      side: 'YES',
      limitPrice: 0.45,
      sizeUsd: 15,
      estProbYes: 0.56,
      confidence: 0.75,
      strategyArm: 'cross-venue-price-transfer',
      theme: 'macro',
      thesis: 'Kalshi cross-venue transfer resting bid',
      nowMs: now,
    });
    expect(amb.status).toBe('resting');

    // Reference fair value collapses from 0.56 -> 0.42 (adverse move) -> CANCEL_ADVERSE before fill
    const filled = await sweepAndFillMakerAmbushes(store, {
      nowMs: now + 5_000,
      quoteProbe: async () => ({
        bestAsk: 0.44,
        lowestPrintSincePlacement: 0.44,
        currentFairProbYes: 0.42,
        refQuoteAgeMs: 1_000,
        toxicityScore: 0.82,
      }),
    });
    expect(filled).toHaveLength(0);
    const updated = listMakerAmbushes(store, { restingOnly: false, nowMs: now + 5_000 }).find((r) => r.id === amb.id);
    expect(updated?.status).toBe('cancelled');
  });

  it('scales Maker Ambush Quarter-Kelly ceiling dynamically with bankrollUsd', () => {
    // At limitPrice=0.50, estProbYes=0.57 -> edge=0.07 -> 0.25 * (0.07 / 0.50) = 0.035
    // On bankrollUsd=400 -> Kelly ceiling = $14.00; sizeUsd=$25 must be rejected
    expect(() =>
      placeMakerAmbush(store, {
        conditionId: '0xbankroll1',
        question: 'Will Fed hold rates?',
        tokenId: 'tok-bank-yes',
        side: 'YES',
        limitPrice: 0.50,
        sizeUsd: 25,
        estProbYes: 0.57,
        confidence: 0.75,
        strategyArm: 'macro-consensus-arb',
        theme: 'macro',
        thesis: 'Dynamic bankroll ceiling test',
        bankrollUsd: 400,
        nowMs: now,
      }),
    ).toThrow(/Bandit Quarter-Kelly ceiling/);
  });

  it('scales Maker Ambush Quarter-Kelly ceiling dynamically with bankrollUsd', () => {
    // At limitPrice=0.50, estProbYes=0.57 -> edge=0.07 -> 0.25 * (0.07 / 0.50) = 0.035
    // On bankrollUsd=400 -> Kelly ceiling = $14.00; sizeUsd=$25 must be rejected
    expect(() =>
      placeMakerAmbush(store, {
        conditionId: '0xbankroll1',
        question: 'Will Fed hold rates?',
        tokenId: 'tok-bank-yes',
        side: 'YES',
        limitPrice: 0.50,
        sizeUsd: 25,
        estProbYes: 0.57,
        confidence: 0.75,
        strategyArm: 'macro-consensus-arb',
        theme: 'macro',
        thesis: 'Dynamic bankroll ceiling test',
        bankrollUsd: 400,
        nowMs: now,
      }),
    ).toThrow(/Bandit Quarter-Kelly ceiling/);
  });
});
