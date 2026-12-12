import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  listMakerAmbushes,
  placeMakerAmbush,
  sweepAndFillMakerAmbushes,
} from '../poly-binh-phap-ambush';
import { executeKyChinhBasket } from '../poly-binh-phap-basket';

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
          command: `poly-ledger add-basket --theme equities-macro --strategy negrisk-structural-arb --confidence 0.78 --thesis "Paired macro basket inside $15 cap" --legs '${JSON.stringify([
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
});
