import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isCryptoCandleMarketQuestion,
  isQwenGpuExcludedMarketQuestion,
  isSportsFlbMarketQuestion,
  isSportsPropMarketQuestion,
  resolveBinaryClobOutcome,
  resolveBinaryTokenIds,
} from '../poly-rea-fast-fail';
import { listMakerAmbushes } from '../poly-binh-phap-ambush';
import { parseGammaMarkets } from '../qwen-batch-runner-gamma';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer-engine';
import { SqlitePaperStore } from '../sqlite-paper-store';
import type { GammaBinaryMarket } from '../qwen-batch-runner-types';

describe('REA Binary Universe & Positional Settlement', () => {
  it('parseGammaMarkets preserves strict Yes/No + 60m default, and admits Team-vs-Team & Up/Down when opted in', () => {
    const now = Date.parse('2026-12-16T00:00:00Z');
    const raw: Array<Record<string, unknown>> = [
      {
        conditionId: '0xyesno',
        question: 'Will BTC exceed $50k on Dec 20?',
        description: 'Crypto barrier',
        outcomes: '["Yes", "No"]',
        outcomePrices: '["0.62", "0.38"]',
        volume24hr: 50_000,
        liquidity: 20_000,
        spread: 0.02,
        endDate: '2026-12-20T00:00:00Z',
        clobTokenIds: '["tok-y-1", "tok-n-1"]',
      },
      {
        conditionId: '0xsports-team',
        question: 'Spurs vs. Cavaliers',
        description: 'NBA regular season moneyline',
        outcomes: '["Spurs", "Cavaliers"]',
        outcomePrices: '["0.675", "0.325"]',
        volume24hr: 275_000,
        liquidity: 80_000,
        spread: 0.01,
        endDate: '2026-12-16T01:00:00Z',
        clobTokenIds: '["tok-spurs", "tok-cavs"]',
      },
      {
        conditionId: '0xcandle-5m',
        question: 'Bitcoin Up or Down 5m candle',
        description: 'Binance 5m close',
        outcomes: '["Up", "Down"]',
        outcomePrices: '["0.71", "0.29"]',
        volume24hr: 25_000,
        liquidity: 10_000,
        spread: 0.02,
        endDate: '2026-12-16T00:05:00Z', // 5m expiry (< 60m default, >= 3m opt-in)
        clobTokenIds: '["tok-up", "tok-down"]',
      },
      {
        conditionId: '0xinverted-no-yes',
        question: 'Inverted ordering test',
        description: 'Must be rejected even with allowNonYesNoBinary',
        outcomes: '["No", "Yes"]',
        outcomePrices: '["0.50", "0.50"]',
        volume24hr: 50_000,
        liquidity: 20_000,
        spread: 0.01,
        endDate: '2026-12-20T00:00:00Z',
        clobTokenIds: '["tok-inv-0", "tok-inv-1"]',
      },
      {
        conditionId: '0xthree-way',
        question: 'Three outcome test',
        description: 'Must be rejected',
        outcomes: '["Home", "Draw", "Away"]',
        outcomePrices: '["0.50", "0.25", "0.25"]',
        volume24hr: 50_000,
        liquidity: 20_000,
        spread: 0.01,
        endDate: '2026-12-20T00:00:00Z',
        clobTokenIds: '["t1", "t2", "t3"]',
      },
    ];

    const legacy = parseGammaMarkets(raw, { now });
    expect(legacy.map((m) => m.conditionId)).toEqual(['0xyesno']);

    const expanded = parseGammaMarkets(raw, {
      now,
      allowNonYesNoBinary: true,
      minMinutesToExpiry: 3,
    });
    expect(expanded.map((m) => m.conditionId)).toEqual([
      '0xyesno',
      '0xsports-team',
      '0xcandle-5m',
    ]);
    expect(expanded[1]?.yesTokenId).toBe('tok-spurs');
    expect(expanded[1]?.noTokenId).toBe('tok-cavs');
  });

  it('resolveBinaryClobOutcome and resolveBinaryTokenIds handle Yes/No and 2-outcome positional markets safely', () => {
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Yes', winner: true },
        { outcome: 'No', winner: false },
      ]),
    ).toBe('YES');
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Spurs', winner: true },
        { outcome: 'Cavaliers', winner: false },
      ]),
    ).toBe('YES');
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Up', winner: false },
        { outcome: 'Down', winner: true },
      ]),
    ).toBe('NO');
    // Fail-closed cases: 0 winners, 2 winners, 3 outcomes, duplicate outcomes
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Spurs', winner: false },
        { outcome: 'Cavaliers', winner: false },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Spurs', winner: true },
        { outcome: 'Cavaliers', winner: true },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryClobOutcome([
        { outcome: 'A', winner: true },
        { outcome: 'B', winner: false },
        { outcome: 'C', winner: false },
      ]),
    ).toBeNull();

    expect(
      resolveBinaryClobOutcome([
        { outcome: 'Yes', winner: true },
        { outcome: 'No', winner: false },
        { outcome: 'Invalid', winner: false },
      ]),
    ).toBeNull();

    expect(
      resolveBinaryTokenIds([
        { outcome: 'Spurs', token_id: 'tok-spurs' },
        { outcome: 'Cavaliers', token_id: 'tok-cavs' },
      ]),
    ).toEqual({ yesTokenId: 'tok-spurs', noTokenId: 'tok-cavs' });
    expect(
      resolveBinaryTokenIds([
        { outcome: 'No', token_id: 'tok-no' },
        { outcome: 'Yes', token_id: 'tok-yes' },
      ]),
    ).toEqual({ yesTokenId: 'tok-yes', noTokenId: 'tok-no' });
    expect(
      resolveBinaryTokenIds([
        { outcome: 'Yes', token_id: '   ' },
        { outcome: 'No', token_id: 'tok-no' },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryTokenIds([
        { outcome: 'Yes', token_id: 'dup' },
        { outcome: 'No', token_id: 'dup' },
      ]),
    ).toBeNull();
    expect(
      resolveBinaryTokenIds([
        { outcome: 'Same', token_id: 'tok-1' },
        { outcome: 'Same', token_id: 'tok-2' },
      ]),
    ).toBeNull();
  });

  it('classifies sports FLB moneylines and crypto candles while excluding O/U & spread props', () => {
    expect(isSportsFlbMarketQuestion('Spurs vs. Cavaliers')).toBe(true);
    expect(isSportsFlbMarketQuestion('Will Arsenal win on Dec 20?')).toBe(true);
    expect(isSportsFlbMarketQuestion('Al Ahli vs. Al Ettifaq: O/U 3.5')).toBe(false);
    expect(isSportsFlbMarketQuestion('Lakers vs. Celtics Spread -5.5')).toBe(false);
    expect(isSportsPropMarketQuestion('Spread: Spurs (-4.5)')).toBe(true);
    expect(isSportsPropMarketQuestion('Nuggets vs. Trail Blazers: O/U 233.5')).toBe(true);
    expect(isSportsPropMarketQuestion('Will the 2Y-10Y Treasury yield spread invert?')).toBe(false);
    expect(isSportsPropMarketQuestion('Will H5N1 spread to human-to-human transmission?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Spread: Spurs (-4.5)')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Nuggets vs. Trail Blazers: O/U 233.5')).toBe(true);
    expect(isQwenGpuExcludedMarketQuestion('Will the 2Y-10Y Treasury yield spread invert?')).toBe(false);
    expect(isQwenGpuExcludedMarketQuestion('Will Fed cut rates in January?')).toBe(false);
    expect(isCryptoCandleMarketQuestion('Bitcoin Up or Down 15m')).toBe(true);
    expect(isCryptoCandleMarketQuestion('Will Bitcoin reach $100k?')).toBe(false);
  });

  it('StreamerUniverse reserves additive slots for Sports FLB & Crypto Candles without evicting core markets or flooding Qwen brainQueue', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-rea-uni-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T00:00:00Z');
    const makeMkt = (id: string, q: string, vol: number): GammaBinaryMarket => ({
      conditionId: id,
      question: q,
      description: 'Resolves based on the official league full-time match result published by the governing body.',
      yesPrice: 0.68,
      noPrice: 0.32,
      volume24hr: vol,
      liquidity: 50_000,
      endDateIso: '2026-12-16T06:00:00Z',
      bestBid: 0.67,
      bestAsk: 0.69,
      spread: 0.02,
      yesTokenId: `${id}-y`,
      noTokenId: `${id}-n`,
    });

    try {
      const engine = new PolyRealtimeStreamer(store, {
        maxMarkets: 2,
        makerOnly: true,
        batchBooksFetcher: async (ids) => {
          const map = new Map<string, { bids: Array<{ price: string; size: string }>; asks: Array<{ price: string; size: string }> }>();
          for (const id of ids) {
            const isYes = id.endsWith('-y');
            map.set(id, {
              bids: [{ price: isYes ? '0.67' : '0.31', size: '500' }],
              asks: [{ price: isYes ? '0.68' : '0.33', size: '500' }],
            });
          }
          return map;
        },
        marketFetcher: async () => [
          makeMkt('0xprop-spread', 'Spread: Spurs (-4.5)', 3_000_000), // Sports prop must NOT enter coreSelection or Qwen
          makeMkt('0xprop-ou', 'Nuggets vs. Trail Blazers: O/U 233.5', 2_500_000), // O/U prop must NOT enter coreSelection or Qwen
          makeMkt('0xsports-huge', 'Spurs vs. Cavaliers', 2_000_000), // Huge volume must NOT evict core slots
          makeMkt('0xcore-1', 'Will Fed cut rates in January?', 500_000),
          makeMkt('0xcore-2', 'Will CPI come in below 2.5%?', 400_000),
          makeMkt('0xsports-2', 'Kennesaw State vs. Tulsa', 150_000),
          makeMkt('0xcandle-1', 'Bitcoin Up or Down 15m', 100_000),
        ],
      });

      const refresh = (engine as unknown as { refreshMarketUniverse: (t: number) => Promise<void> }).refreshMarketUniverse.bind(engine);
      await refresh(now);
      await engine.flushPendingOps();

      const tracked = (engine as unknown as { marketsByCondition: Map<string, { midHistory: Array<{ ts: number; mid: number }>; lastMid: number | null }> }).marketsByCondition;
      const brainQueue = (engine as unknown as { brainQueue: Array<{ conditionId: string }> }).brainQueue;

      expect(tracked.size).toBe(5);
      expect(tracked.has('0xprop-spread')).toBe(false);
      expect(tracked.has('0xprop-ou')).toBe(false);
      expect(tracked.has('0xcore-1')).toBe(true);
      expect(tracked.has('0xcore-2')).toBe(true);
      expect(tracked.has('0xsports-huge')).toBe(true);
      expect(tracked.has('0xsports-2')).toBe(true);
      expect(tracked.has('0xcandle-1')).toBe(true);

      // Initial onUniverseSynced Bot 5 sweep should place $1 shadow ambushes for pre-match Sports FLB favorites
      const ambushes = listMakerAmbushes(store, { restingOnly: true, nowMs: now, mode: 'shadow' });
      expect(ambushes.some((a) => a.strategy_arm === 'sports-flb-passive-maker' && a.condition_id === '0xsports-huge')).toBe(true);

      // Pure 0ms REA sports/candle markets must NOT enter Qwen P3 brainQueue
      const queuedIds = brainQueue.map((b) => b.conditionId);
      expect(queuedIds).toContain('0xcore-1');
      expect(queuedIds).toContain('0xcore-2');
      expect(queuedIds).not.toContain('0xsports-huge');
      expect(queuedIds).not.toContain('0xsports-2');
      expect(queuedIds).not.toContain('0xcandle-1');

      // WS price shock (>= 3c) on a Sports FLB market must NOT enqueue P1 Qwen calibration
      const sportsTm = tracked.get('0xsports-huge');
      expect(sportsTm).toBeDefined();
      if (sportsTm) {
        sportsTm.midHistory = [
          { ts: now - 60_000, mid: 0.65 },
          { ts: now, mid: 0.72 },
        ];
        sportsTm.lastMid = 0.72;
        const onTick = (engine as unknown as { onMarketTick: (tm: unknown, t: number) => void }).onMarketTick.bind(engine);
        onTick(sportsTm, now + 1000);
      }
      expect(brainQueue.map((b) => b.conditionId)).not.toContain('0xsports-huge');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
