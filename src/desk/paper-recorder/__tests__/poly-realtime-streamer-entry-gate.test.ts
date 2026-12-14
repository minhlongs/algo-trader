/**
 * Regression tests for EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENTRY:
 * - companion module poly-realtime-streamer-sizing.ts (armMinEdgeFloor,
 *   computeActiveSizingUsd) — pure math, pinned boundaries;
 * - entry-gate integration: the extracted sizing path still produces identical
 *   stakes (Kelly haircut, short-horizon $20 cap, non-positive-Kelly rejection)
 *   and the barrel re-export identity is preserved.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  armMinEdgeFloor,
  computeActiveSizingUsd,
} from '../poly-realtime-streamer-sizing';
import {
  attemptLiveOrderbookEntry,
} from '../poly-realtime-streamer-entry-gate';
import { attemptLiveOrderbookEntry as barrelAttemptLiveOrderbookEntry } from '../poly-realtime-streamer';
import {
  SHORT_HORIZON_BARRIER_MAX_USD,
} from '../poly-realtime-streamer-quant';
import type {
  BatchBooksFetcher,
  EntryCandidate,
  ShortHorizonBarrierGuard,
} from '../poly-realtime-streamer-types';

function guard(over: Partial<ShortHorizonBarrierGuard> = {}): ShortHorizonBarrierGuard {
  return {
    isShortHorizon: false,
    isLongHorizon: false,
    hoursLeft: null,
    edgeMultiplier: 1,
    maxStakeUsd: Number.POSITIVE_INFINITY,
    ...over,
  };
}

function candidate(over: Partial<EntryCandidate> = {}): EntryCandidate {
  return {
    conditionId: '0xcond1',
    question: 'Will the Fed hold rates at the December FOMC?',
    description: 'Official FOMC statement release.',
    endDateIso: new Date(Date.UTC(2027, 0, 31)).toISOString(),
    yesTokenId: 'tok-yes',
    noTokenId: 'tok-no',
    pYes: 0.62,
    confidence: 0.8,
    strategyArm: 'catalyst-news-lag',
    thesis: 'Market misprices hold odds after dovish CPI print.',
    triggerSource: 'test',
    ...over,
  };
}

/** Deep YES book: 0.50 ask with enough size to fill $25-$50 targets. */
function deepBooks(yesAsk = '0.50'): BatchBooksFetcher {
  return async (ids) => {
    const m = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
    for (const id of ids) {
      if (id === 'tok-yes') {
        m.set(id, {
          bids: [{ price: '0.48', size: '500' }],
          asks: [{ price: yesAsk, size: '500' }],
        });
      } else {
        m.set(id, {
          bids: [{ price: '0.37', size: '500' }],
          asks: [{ price: '0.52', size: '500' }],
        });
      }
    }
    return m;
  };
}

describe('poly-realtime-streamer-sizing (companion module)', () => {
  it('armMinEdgeFloor applies per-arm floors and never lowers the base floor', () => {
    expect(armMinEdgeFloor('macro-consensus-arb', 0.05)).toBeCloseTo(0.07, 10);
    expect(armMinEdgeFloor('catalyst-news-lag', 0.05)).toBeCloseTo(0.06, 10);
    // PM-LIVE-WKSF6: barrier-vol-quant floor raised from 6.0% to 6.5% to match tick gate.
    expect(armMinEdgeFloor('barrier-vol-quant', 0.05)).toBeCloseTo(0.065, 10);
    expect(armMinEdgeFloor('smart-money-flow', 0.05)).toBeCloseTo(0.055, 10);
    expect(armMinEdgeFloor('overreaction-fade', 0.05)).toBeCloseTo(0.07, 10);
    expect(armMinEdgeFloor('endgame-bond', 0.05)).toBeCloseTo(0.05, 10);
    // A base floor above the arm floor wins (Math.max semantics).
    expect(armMinEdgeFloor('macro-consensus-arb', 0.09)).toBeCloseTo(0.09, 10);
    expect(armMinEdgeFloor('catalyst-news-lag', 0.08)).toBeCloseTo(0.08, 10);
  });

  it('computeActiveSizingUsd computes quarter-Kelly on full edge when guard inactive', () => {
    // pWin 0.62, entry 0.50 -> fullKelly = 0.12/0.50 = 0.24
    // rawTarget = 1000 * 0.25 * 1.0 * 0.24 = 60 -> clamped to maxTradeUsd 50
    const usd = computeActiveSizingUsd({
      pWin: 0.62,
      entryPrice: 0.5,
      bankrollUsd: 1000,
      banditMult: 1.0,
      minTradeUsd: 10,
      maxTradeUsd: 50,
      shGuard: guard(),
    });
    expect(usd).toBe(50);
  });

  it('computeActiveSizingUsd applies bandit multiplier and 2dp rounding', () => {
    // fullKelly = 0.24, mult 0.5 -> rawTarget = 1000*0.25*0.5*0.24 = 30
    const usd = computeActiveSizingUsd({
      pWin: 0.62,
      entryPrice: 0.5,
      bankrollUsd: 1000,
      banditMult: 0.5,
      minTradeUsd: 10,
      maxTradeUsd: 50,
      shGuard: guard(),
    });
    expect(usd).toBe(30);
    // Fractional Kelly rounds to 2dp: fullKelly = 0.1234/0.5 = 0.2468
    // rawTarget = 1000*0.25*1*0.2468 = 61.7 -> clamp 50. Use small bankroll to see rounding:
    const small = computeActiveSizingUsd({
      pWin: 0.6234,
      entryPrice: 0.5,
      bankrollUsd: 100,
      banditMult: 1.0,
      minTradeUsd: 1,
      maxTradeUsd: 50,
      shGuard: guard(),
    });
    // fullKelly = 0.1234/0.5 = 0.2468; rawTarget = 100*0.25*0.2468 = 6.17 -> round2 = 6.17
    expect(small).toBe(6.17);
  });

  it('computeActiveSizingUsd rejects non-positive Kelly with null', () => {
    expect(
      computeActiveSizingUsd({
        pWin: 0.45,
        entryPrice: 0.5,
        bankrollUsd: 1000,
        banditMult: 1.0,
        minTradeUsd: 10,
        maxTradeUsd: 50,
        shGuard: guard(),
      }),
    ).toBeNull();
    // NaN Kelly fails the `!(fullKelly > 0)` guard too.
    expect(
      computeActiveSizingUsd({
        pWin: Number.NaN,
        entryPrice: 0.5,
        bankrollUsd: 1000,
        banditMult: 1.0,
        minTradeUsd: 10,
        maxTradeUsd: 50,
        shGuard: guard(),
      }),
    ).toBeNull();
  });

  it('computeActiveSizingUsd haircuts Kelly for short/long-horizon barriers', () => {
    // fullKelly = 0.24; haircut 0.5 -> effective 0.12 -> rawTarget = 1000*0.25*0.12 = 30
    const short = computeActiveSizingUsd({
      pWin: 0.62,
      entryPrice: 0.5,
      bankrollUsd: 1000,
      banditMult: 1.0,
      minTradeUsd: 10,
      maxTradeUsd: 50,
      shGuard: guard({ isShortHorizon: true, hoursLeft: 12, edgeMultiplier: 0.5, maxStakeUsd: SHORT_HORIZON_BARRIER_MAX_USD }),
    });
    expect(short).toBe(SHORT_HORIZON_BARRIER_MAX_USD); // 30 clamped to $20 cap
    const long = computeActiveSizingUsd({
      pWin: 0.62,
      entryPrice: 0.5,
      bankrollUsd: 1000,
      banditMult: 1.0,
      minTradeUsd: 10,
      maxTradeUsd: 50,
      shGuard: guard({ isLongHorizon: true, hoursLeft: 60, edgeMultiplier: 0.5 }),
    });
    expect(long).toBe(30); // haircut applies, no stake cap
  });

  it('computeActiveSizingUsd clamps into [minTradeUsd, min(maxTradeUsd, maxStakeUsd)]', () => {
    // Tiny edge -> rawTarget below minTradeUsd floor.
    const floored = computeActiveSizingUsd({
      pWin: 0.505,
      entryPrice: 0.5,
      bankrollUsd: 100,
      banditMult: 1.0,
      minTradeUsd: 10,
      maxTradeUsd: 50,
      shGuard: guard(),
    });
    expect(floored).toBe(10);
  });
});

describe('poly-realtime-streamer-entry-gate (integration regression)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const t0 = Date.UTC(2026, 11, 12, 9, 0, 0);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-entry-gate-test-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('barrel re-export identity is preserved after modularization', () => {
    expect(barrelAttemptLiveOrderbookEntry).toBe(attemptLiveOrderbookEntry);
  });

  it('active entry sizes on quarter-Kelly and records the trade (sizing extraction parity)', async () => {
    const res = await attemptLiveOrderbookEntry(
      store,
      candidate({ pYes: 0.62, strategyArm: 'overreaction-fade' }),
      { now: t0, batchBooksFetcher: deepBooks(), minConfidence: 0.6 },
    );
    expect(res.entered).toBe(true);
    if (!res.entered) return;
    // fullKelly = (0.62 - ~0.50*(1+fee)) / (1 - ~0.50*(1+fee)) ~ 0.22
    // rawTarget = 1000 * 0.25 * 1.0 * 0.22 ~ 55 -> clamped to WarPosture CHINH_CHIEN cap ($40)
    expect(res.sizeUsd).toBe(40);
    expect(res.mode).toBe('active');
    expect(res.side).toBe('YES');
    const rows = store.list({ status: 'open', mode: 'active' });
    expect(rows).toHaveLength(1);
    expect(rows[0].size_usd).toBe(40);
    expect(rows[0].strategy).toBe('overreaction-fade');
  });

  it('enforces WarPosture PHONG_NGU ($15 cap), calibration-hold ($15 cap), and barrier-vol-quant YES >= 0.30 floor', async () => {
    // 1. barrier-vol-quant YES < 0.30 is deterministically rejected
    const cheapYesBook: BatchBooksFetcher = async () =>
      new Map([
        ['tok-y', { bids: [{ price: '0.21', size: '5000' }], asks: [{ price: '0.22', size: '5000' }] }],
        ['tok-n', { bids: [{ price: '0.77', size: '5000' }], asks: [{ price: '0.78', size: '5000' }] }],
      ]);
    const cheapYes = await attemptLiveOrderbookEntry(
      store,
      candidate({ pYes: 0.38, strategyArm: 'barrier-vol-quant', yesTokenId: 'tok-y', noTokenId: 'tok-n' }),
      { now: t0, batchBooksFetcher: cheapYesBook, minConfidence: 0.6 },
    );
    expect(cheapYes.entered).toBe(false);
    if (!cheapYes.entered) expect(cheapYes.reason).toContain('< 0.30 floor');

    // 2. calibration-hold active entry is capped at $15
    const calibRes = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xcalib-cap', pYes: 0.64, strategyArm: 'calibration-hold', question: 'NYC temp > 45F?' }),
      { now: t0, batchBooksFetcher: deepBooks(), minConfidence: 0.6 },
    );
    expect(calibRes.entered).toBe(true);
    if (calibRes.entered) expect(calibRes.sizeUsd).toBeLessThanOrEqual(15);

    // 3. PHONG_NGU posture (dailyRealizedPnl <= -25) caps stake at $15
    store.record({ id: 'loss-day', marketId: '0xloss', side: 'YES', sizeUsd: 30, entryPrice: 0.5, strategy: 'overreaction-fade', source: 't', confidence: 0.7, estProb: 0.6, thesis: 'Daily loss test', theme: 'other', mode: 'active', createdAt: t0 - 1000 });
    store.closeEarly('loss-day', { exitPrice: 0.05, pnl: -28, reason: 'SL', closedAt: t0 - 500 });
    const phongNgu = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xphong', pYes: 0.65, strategyArm: 'overreaction-fade', question: 'Fed rate cut?' }),
      { now: t0, batchBooksFetcher: deepBooks(), minConfidence: 0.6 },
    );
    expect(phongNgu.entered).toBe(true);
    if (phongNgu.entered) expect(phongNgu.sizeUsd).toBeLessThanOrEqual(15);
  });

  it('short-horizon barrier entry hard-caps stake at SHORT_HORIZON_BARRIER_MAX_USD', async () => {
    const endIso = new Date(t0 + 12 * 3_600_000).toISOString();
    const res = await attemptLiveOrderbookEntry(
      store,
      candidate({
        strategyArm: 'barrier-vol-quant',
        triggerSource: 'ws-barrier-quant',
        endDateIso: endIso,
        question: 'Will BTC close above $100,000 by Friday?',
        thesis: 'BTC spot=$98,500 barrier=100000 ABOVE (momentum)',
        pYes: 0.62,
      }),
      { now: t0, batchBooksFetcher: deepBooks(), minConfidence: 0.6 },
    );
    // Short-horizon haircut halves both the edge gate and the Kelly; the $20 cap
    // applies when the entry still clears the 6% arm floor.
    if (res.entered) {
      expect(res.sizeUsd).toBeLessThanOrEqual(SHORT_HORIZON_BARRIER_MAX_USD);
    } else {
      expect(res.reason).toMatch(/hairCutEdge|netEdge/);
    }
  });

  it('rejects when the live ask sits above the model probability (edge gate)', async () => {
    const res = await attemptLiveOrderbookEntry(
      store,
      candidate({ pYes: 0.45 }),
      { now: t0, batchBooksFetcher: deepBooks('0.60'), minConfidence: 0.6 },
    );
    expect(res.entered).toBe(false);
    if (!res.entered) {
      // YES side has positive raw edge but fails the 6% arm floor; NO side is
      // negative — either rejection path proves the sizing/gate chain is intact.
      expect(res.reason).toMatch(/netEdge|no positive side/);
    }
  });

  it('rejects invalid pYes and low confidence before touching the ledger', async () => {
    const badP = await attemptLiveOrderbookEntry(
      store,
      candidate({ pYes: 0.995 }),
      { now: t0, batchBooksFetcher: deepBooks() },
    );
    expect(badP.entered).toBe(false);
    if (!badP.entered) expect(badP.reason).toBe('invalid pYes');

    const lowConf = await attemptLiveOrderbookEntry(
      store,
      candidate({ confidence: 0.4 }),
      { now: t0, batchBooksFetcher: deepBooks() },
    );
    expect(lowConf.entered).toBe(false);
    expect(store.list({ status: 'open' })).toHaveLength(0);
  });
});