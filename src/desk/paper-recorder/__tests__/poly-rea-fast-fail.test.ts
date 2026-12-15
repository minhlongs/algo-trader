import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { sweepAndFillMakerAmbushes } from '../poly-binh-phap-ambush';
import { sanitizeBrainStrategyArm } from '../poly-realtime-streamer-engine-brain';
import {
  evaluateCryptoCandleFavoriteSignal,
  evaluateDualShadowFill,
  evaluateSingleArmGoLiveGate,
  normalizeEventDedupeKey,
  QUANT_MATH_DEVIL_EXEMPT_ARMS,
} from '../poly-rea-fast-fail';
import {
  attemptMakerOnlyDaemonEntry,
  DEFAULT_ANCHOR_ACTIVE_ARMS,
  resolveDaemonEntryMode,
} from '../poly-quant-daemon-maker-router';

describe('PolyKit REA Fast-Fail Factory (mo-money + Dual Shadow + NegRisk Dedupe + Single-Arm Gate)', () => {
  it('promotes barrier-vol-quant to active, demotes catalyst-news-lag to shadow, and exempts quant-math arms from LLM Devil', () => {
    expect(DEFAULT_ANCHOR_ACTIVE_ARMS).toContain('barrier-vol-quant');
    expect(DEFAULT_ANCHOR_ACTIVE_ARMS).not.toContain('catalyst-news-lag');
    expect(resolveDaemonEntryMode('barrier-vol-quant')).toBe('active');
    expect(resolveDaemonEntryMode('catalyst-news-lag')).toBe('shadow');
    expect(resolveDaemonEntryMode('crypto-candle-favorite-maker')).toBe('shadow');
    expect(QUANT_MATH_DEVIL_EXEMPT_ARMS.has('barrier-vol-quant')).toBe(true);
    expect(QUANT_MATH_DEVIL_EXEMPT_ARMS.has('crypto-candle-favorite-maker')).toBe(true);
  });

  it('evaluates mo-money late-window passive maker favorite signals (>=0.50 only)', () => {
    const valid = evaluateCryptoCandleFavoriteSignal({
      candleDurationSec: 300,
      remainingSec: 90,
      side: 'YES',
      bestBid: 0.62,
      bestAsk: 0.65,
      fairProbSide: 0.72,
    });
    expect(valid.enter).toBe(true);
    expect(valid.limitPrice).toBeLessThan(0.65);
    expect(valid.limitPrice).toBeGreaterThanOrEqual(0.50);

    // Rejects sub-0.50 longshots
    const longshot = evaluateCryptoCandleFavoriteSignal({
      candleDurationSec: 300,
      remainingSec: 90,
      side: 'YES',
      bestBid: 0.30,
      bestAsk: 0.35,
      fairProbSide: 0.45,
    });
    expect(longshot.enter).toBe(false);

    // Rejects early window (>120s left on 5m candle)
    const early = evaluateCryptoCandleFavoriteSignal({
      candleDurationSec: 300,
      remainingSec: 250,
      side: 'YES',
      bestBid: 0.62,
      bestAsk: 0.65,
      fairProbSide: 0.72,
    });
    expect(early.enter).toBe(false);
  });

  it('evaluates Uncapped $1 Dual Shadow Book: Taker pure alpha vs Strict-Cross Maker (>=1 tick cross)', () => {
    // Touching limitPrice (0.60) does NOT fill strict-cross maker; must trade <= 0.59
    const touchOnly = evaluateDualShadowFill({
      limitPrice: 0.60,
      bestAsk: 0.62,
      minSubsequentTradePrice: 0.60,
      outcomeWon: true,
      midAfter5m: 0.63,
    });
    expect(touchOnly.makerStrictFilled).toBe(false);
    expect(touchOnly.makerPnlPerDollar).toBe(0);
    expect(touchOnly.takerPnlPerDollar).toBeGreaterThan(0);

    // Strictly crossing to 0.59 fills maker and computes markout
    const crossed = evaluateDualShadowFill({
      limitPrice: 0.60,
      bestAsk: 0.62,
      minSubsequentTradePrice: 0.59,
      outcomeWon: true,
      midAfter5m: 0.64,
      midAfter30m: 0.70,
    });
    expect(crossed.makerStrictFilled).toBe(true);
    expect(crossed.makerPnlPerDollar).toBeCloseTo(1 / 0.6 - 1, 3);
    expect(crossed.markout5mBps).toBe(400);
    expect(crossed.markout30mBps).toBe(1000);
  });

  it('deduplicates NegRisk sister-market conversions by canonical event_id', () => {
    const k1 = normalizeEventDedupeKey({
      id: 't1',
      market_id: '0xabc:trump',
      strategy: 'negrisk-structural-arb',
      resolution_source: 'event:gop-2028',
    });
    const k2 = normalizeEventDedupeKey({
      id: 't2',
      market_id: '0xdef:desantis',
      strategy: 'negrisk-structural-arb',
      resolution_source: 'event:gop-2028',
    });
    expect(k1).toBe('negrisk:gop-2028');
    expect(k2).toBe('negrisk:gop-2028');

    const regular = normalizeEventDedupeKey({
      id: 't3',
      market_id: '0x123',
      strategy: 'barrier-vol-quant',
    });
    expect(regular).toBe('0x123');
  });

  it('evaluates Single-Arm Go-Live Gate (GO_MICRO_LIVE vs KILL_EARLY)', () => {
    const goodSamples = Array.from({ length: 160 }, (_, i) => ({
      eventId: `ev-${i % 90}`,
      dayKey: `2026-12-${String((i % 14) + 1).padStart(2, '0')}`,
      pnlUsd: i % 4 === 0 ? -1 : 0.65,
      stakeUsd: 1,
      clvBps: 180 + (i % 5) * 15,
      makerQuoted: true,
      makerStrictFilled: i % 3 !== 0,
      markoutBps: 15,
    }));
    const go = evaluateSingleArmGoLiveGate(goodSamples, 1000);
    expect(go.status).toBe('GO_MICRO_LIVE');
    expect(go.uniqueEvents).toBe(90);
    expect(go.clusterTStat).toBeGreaterThanOrEqual(2.5);
    expect(go.failedChecks).toEqual([]);

    const toxicSamples = Array.from({ length: 80 }, (_, i) => ({
      eventId: `ev-${i}`,
      dayKey: `2026-12-${String((i % 7) + 1).padStart(2, '0')}`,
      pnlUsd: -0.5,
      stakeUsd: 1,
      clvBps: -40,
      makerQuoted: true,
      makerStrictFilled: i % 2 === 0,
      markoutBps: -80,
    }));
    const killed = evaluateSingleArmGoLiveGate(toxicSamples, 1000);
    expect(killed.status).toBe('KILL_EARLY');

    // NaN inputs must fail closed (never silently pass checks)
    const nanSamples = goodSamples.map((s, i) => (i === 0 ? { ...s, clvBps: Number.NaN } : s));
    const nanRes = evaluateSingleArmGoLiveGate(nanSamples, 1000);
    expect(nanRes.status).not.toBe('GO_MICRO_LIVE');
    expect(nanRes.failedChecks.some((c) => c.startsWith('meanClvBps='))).toBe(true);
  });

  it('enforces favorite-only floor, quant-math Devil bypass, and $1 uncapped shadow sizing in maker router', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-rea-router-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    const now = Date.parse('2026-12-16T00:00:00Z');
    const makeBooks = (yesBid: number, yesAsk: number) => async () =>
      new Map([
        ['tok-y', { bids: [{ price: String(yesBid), size: '500' }], asks: [{ price: String(yesAsk), size: '500' }] }],
        ['tok-n', { bids: [{ price: String(1 - yesAsk), size: '500' }], asks: [{ price: String(1 - yesBid), size: '500' }] }],
      ]);
    const throwingDevil = async () => {
      throw new Error('devil should be bypassed for quant-math arms');
    };
    try {
      // (a) barrier-vol-quant with limitPrice < 0.50 is rejected by favorite-only floor
      const sub50 = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-sub50',
          question: 'Will BTC be above $120k by Friday?',
          description: 'Resolves YES if official Binance BTC/USDT 1m close price exceeds $120,000 at 23:59 UTC.',
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.42,
          confidence: 0.85,
          strategyArm: 'barrier-vol-quant',
          thesis: 'Barrier probability model prices YES above ask',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: makeBooks(0.24, 0.26), devilReviewer: throwingDevil },
      );
      expect(sub50.entered).toBe(false);
      if (!sub50.entered) expect(sub50.reason).toContain('favorite-only floor');

      // (b) barrier-vol-quant & weather-metar bypass LLM Devil Gate while non-exempt active arms still fail closed
      const favOk = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-fav-ok',
          question: 'Will BTC stay above $90k by Friday?',
          description: 'Resolves YES if official Binance BTC/USDT 1m close price stays above $90,000 at 23:59 UTC.',
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'barrier-vol-quant',
          thesis: 'Barrier probability model prices YES favorite above ask',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: makeBooks(0.58, 0.60), devilReviewer: throwingDevil },
      );
      expect(favOk.entered).toBe(true);
      if (favOk.entered) expect(favOk.mode).toBe('active');

      const nonExemptBlocked = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-nonexempt',
          question: 'Will macro CPI print exceed consensus?',
          description: 'Resolves YES if official BLS CPI YoY release exceeds 3.0 percent for December.',
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'macro-consensus-arb',
          thesis: 'Macro consensus model prices YES above ask',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        {
          now,
          activeAnchorArms: ['macro-consensus-arb'],
          batchBooksFetcher: makeBooks(0.58, 0.60),
          devilReviewer: throwingDevil,
        },
      );
      expect(nonExemptBlocked.entered).toBe(false);

      // weather-metar is now Devil-exempt (0ms pure quant/hard-oracle hot-path)
      const weatherOk = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-weather',
          question: 'Will NOAA NYC high exceed 60F?',
          description: 'Resolves YES if official NOAA Central Park daily high temperature exceeds 60F on Dec 18.',
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'weather-metar',
          thesis: 'NOAA station forecast exceeds threshold',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: makeBooks(0.58, 0.60), devilReviewer: throwingDevil },
      );
      expect(weatherOk.entered).toBe(true);

      // (c) crypto-candle-favorite-maker uses $1 uncapped shadow sizing
      const shadowDollar = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-momoney-1',
          question: 'Bitcoin Up or Down - 5m candle',
          description: 'Resolves YES if official Binance BTC/USDT 5m candle close is greater than or equal to open.',
          endDateIso: '2026-12-16T00:05:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'crypto-candle-favorite-maker',
          thesis: 'Late-window favorite passive maker bid',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: makeBooks(0.58, 0.60), devilReviewer: throwingDevil },
      );
      expect(shadowDollar.entered).toBe(true);
      if (shadowDollar.entered) {
        expect(shadowDollar.mode).toBe('shadow');
        expect(shadowDollar.sizeUsd).toBe(1);
      }
      // (d) weather-metar (Devil-exempt, not favorite-only) can enter below 0.50 with valid oracle edge,
      // while sports-flb-passive-maker (favorite-only) is blocked below 0.50
      const sportsSub50 = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-sports-sub50',
          question: 'Will Arsenal win Premier League match on Sunday?',
          description: 'Resolves YES if official Premier League full-time result is an Arsenal victory.',
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.42,
          confidence: 0.85,
          strategyArm: 'sports-flb-passive-maker',
          thesis: 'Sports favorite-longshot bias model evaluates match line',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: makeBooks(0.24, 0.26), devilReviewer: throwingDevil },
      );
      expect(sportsSub50.entered).toBe(false);
      if (!sportsSub50.entered) expect(sportsSub50.reason).toContain('favorite-only floor');

      // (e) P1-1: LLM-spoofed barrier-vol-quant (qwen-news without primary oracle) MUST NOT bypass Devil Gate
      expect(sanitizeBrainStrategyArm('barrier-vol-quant', [], now)).not.toBe('barrier-vol-quant');
      const spoofedBarrier = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xrea-spoof-barrier',
          question: 'Will FC Barcelona win Premier Cup match on Sunday?',
          description: 'Resolves YES if official full-time match score shows FC Barcelona winning.',
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'barrier-vol-quant',
          thesis: 'LLM mislabeled football match as barrier-vol-quant',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: false,
        },
        { now, batchBooksFetcher: makeBooks(0.58, 0.60), devilReviewer: throwingDevil },
      );
      expect(spoofedBarrier.entered).toBe(false);

      // (f) P1-2: crypto-candle-favorite-maker shadow enforces strict-cross (touch-only does NOT fill; 1-tick cross DOES)
      const touchSweep = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 10_000,
        quoteProbe: async (amb) => ({ bestAsk: amb.limit_price, lowestPrintSincePlacement: null }),
      });
      expect(touchSweep.filter((t) => t.strategy === 'crypto-candle-favorite-maker')).toHaveLength(0);

      const strictCrossSweep = await sweepAndFillMakerAmbushes(store, {
        nowMs: now + 20_000,
        quoteProbe: async (amb) => ({ bestAsk: amb.limit_price - 0.01, lowestPrintSincePlacement: null }),
      });
      expect(strictCrossSweep.filter((t) => t.strategy === 'crypto-candle-favorite-maker')).toHaveLength(1);

      // (g) P0-1: daemon DEFAULT_ANCHOR_ARMS stays synced with router DEFAULT_ANCHOR_ACTIVE_ARMS
      const daemonMod = await import('../../../../scripts/polykit-metal/poly-quant-daemon.mjs');
      expect([...daemonMod.DEFAULT_ANCHOR_ARMS]).toEqual([...DEFAULT_ANCHOR_ACTIVE_ARMS]);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
