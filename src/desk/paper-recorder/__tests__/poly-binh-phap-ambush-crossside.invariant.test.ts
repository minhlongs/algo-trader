/**
 * poly-binh-phap-ambush-crossside.invariant.test.ts — Invariant 10 for Maker Ambush Engine.
 * EVERGREEN-INVARIANT-POLY-BINH-PHAP-AMBUSH: cross-side leakage — the NO side must never
 * be evaluated against the YES-side fair value.
 *
 * Exercises the REAL makeAmbushMaintenanceProbe factory (not a mocked report) so the
 * NO-side inversion inside the probe (fairYes = side === 'YES' ? sideFair : 1 - sideFair)
 * and the evaluator's re-inversion (sideFair = 1 - fairYes for NO) are both locked:
 * 1. Eroded NO-side edge (fair 0.90 vs bid 0.875) => CANCEL_ADVERSE at 230bps.
 * 2. Healthy NO-side edge (NO fair 0.95 vs bid 0.30) => KEEP at 6480bps. A YES-side-fair
 *    leak would compute sideFair = fairYes = 0.05 => remaining = -2520 => CANCEL_ADVERSE.
 *
 * Invariants 1-9 live in poly-binh-phap-ambush.invariant.test.ts — split for the 600-line cap.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { listMakerAmbushes, makeAmbushMaintenanceProbe, placeMakerAmbush } from '../poly-binh-phap-ambush';
import type { MarketInspectionReport, VwapSideSummary } from '../poly-desk-inspector';

describe('PolyKit Maker Ambush Invariant 10: Cross-side leakage (NO side vs YES fair)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 12, 10, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ambush-crossside-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Full VwapSideSummary builder so the real probe factory runs without network. */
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
      conditionId: '0xcrossside', question: 'Cross-side leakage test?', description: 'invariant test', endDateIso: null,
      hoursToExpiry: null, velocityDays: null, category: 'politics', theme: 'crossside',
      targetSizeUsd: 20, yes: sideSummary(over.yes), no: sideSummary(over.no),
      uma: { riskLevel: 'LOW', flags: [], theme: 'crossside' }, tape: null,
    };
  }

  it('eroded NO-side edge (fair 0.90 vs bid 0.875) cancels via the real probe factory', async () => {
    // NO bid 0.875, est_prob_yes 0.04 => pWinSide 0.96, placement edge 0.085 (valid).
    // Probe: sideFair = snap.no.microPrice = 0.90; fairYes = 1 - 0.90 = 0.10.
    // Evaluator re-inverts: sideFair = 1 - fairYes = 0.90.
    // initialEdgeBps = round((0.96 - 0.875)*1e4) = 850.
    // remainingEdge = round((0.90 - 0.875)*1e4) - 20 = 230 <= 850*0.5 => CANCEL_ADVERSE.
    const probe = makeAmbushMaintenanceProbe(async () => snap({ no: { microPrice: 0.9 } }));
    placeMakerAmbush(store, {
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
    const amb = listMakerAmbushes(store, { restingOnly: true, nowMs: now })[0];
    const rep = await probe(amb);
    expect(rep?.decision).toBe('CANCEL_ADVERSE');
    expect(rep?.remainingEdgeBps).toBe(230);
  });

  it('healthy NO-side edge KEEP is computed from the NO-side fair, not the YES-side fair', async () => {
    // NO bid 0.30, est_prob_yes 0.40 => pWinSide 0.60, placement edge 0.30 (valid, <= 0.35).
    // Probe: sideSnap = snap.no, microPrice 0.95 => sideFair 0.95, fairYes = 1 - 0.95 = 0.05.
    // Evaluator re-inverts: sideFair = 1 - fairYes = 0.95.
    // initialEdgeBps = round((0.60 - 0.30)*1e4) = 3000.
    // remainingEdge = round((0.95 - 0.30)*1e4) - 20 = 6480 >= 3000*0.8 => KEEP.
    // A YES-side-fair leak would use fairYes = 0.05 as sideFair => remaining = -2520
    // => CANCEL_ADVERSE. The KEEP + 6480bps pair proves the inversion happened.
    const probe = makeAmbushMaintenanceProbe(async () => snap({ no: { microPrice: 0.95 } }));
    placeMakerAmbush(store, {
      conditionId: '0xcrossside2',
      question: 'Cross-side healthy test?',
      tokenId: 'tok24',
      side: 'NO',
      limitPrice: 0.3,
      sizeUsd: 20,
      estProbYes: 0.4,
      confidence: 0.7,
      strategyArm: 'test-arm',
      theme: 'crossside2',
      thesis: 'This is a valid thesis for testing purposes',
      nowMs: now,
    });
    const amb = listMakerAmbushes(store, { restingOnly: true, nowMs: now })[0];
    const rep = await probe(amb);
    expect(rep?.decision).toBe('KEEP');
    expect(rep?.remainingEdgeBps).toBe(6480);
  });
});