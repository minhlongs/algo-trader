import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractDeribitAtmIvAnnual,
  fetchBarrierExternalVolSnapshot,
  mergeBarrierExternalVol,
  parseDeribitOptionStrike,
} from '../poly-barrier-external-vol';
import { studentT5Cdf } from '../poly-barrier-vol-anchor';
import {
  KALSHI_MIN_MATCH_SCORE,
  resolveWeatherLocalEndDateIso,
  runDaemonAnchorScanners,
} from '../poly-quant-daemon-anchor-scanners';
import { PolyRealtimeStreamer } from '../poly-realtime-streamer-engine';
import { computeCryptoBarrierProbYes, normCdf } from '../poly-realtime-streamer-quant';
import type { EntryCandidate, TrackedMarket } from '../poly-realtime-streamer-types';
import { hashUmaDescription, upsertUmaSemanticAudit } from '../poly-uma-semantic-cache';
import { SqlitePaperStore } from '../sqlite-paper-store';

describe('P1 Upgrades: Weather Local TZ, Barrier Student-t + Parkinson/Deribit IV + CANCEL_ADVERSE, Kalshi 0.78 + UMA', () => {
  it('computes exact Student-t (dof=5) CDF with heavier tails than Gaussian and BGK-adjusted barrier probability', () => {
    expect(studentT5Cdf(0)).toBeCloseTo(0.5, 10);
    expect(Number.isNaN(studentT5Cdf(Number.NaN))).toBe(true);
    expect(studentT5Cdf(-2.5) + studentT5Cdf(2.5)).toBeCloseTo(1.0, 10);
    // Variance-matched Student-t5 at -3 sigma has heavier tail than Gaussian N(-3)
    const t5Tail = studentT5Cdf(-3 * Math.sqrt(5 / 3));
    const normTail = normCdf(-3);
    expect(t5Tail).toBeGreaterThan(normTail * 3);

    const spec = {
      asset: 'BTC' as const,
      strike: 100_000,
      direction: 'ABOVE' as const,
      hoursLeft: 24,
      isTouchBarrier: true,
    };
    const prob = computeCryptoBarrierProbYes(spec, 96_000, 0.0008, {
      studentTDof: 5,
      high24h: 98_000,
      low24h: 92_000,
      impliedVolAnnual: 0.65,
    });
    expect(prob).not.toBeNull();
    expect(prob!).toBeGreaterThan(0.05);
    expect(prob!).toBeLessThan(0.95);
  });

  it('fetches Binance 24h H/L and Deribit near-ATM IV fail-soft', async () => {
    expect(parseDeribitOptionStrike('BTC-25DEC26-90000-C')).toBe(90_000);
    expect(parseDeribitOptionStrike('INVALID')).toBeNull();
    expect(
      extractDeribitAtmIvAnnual([
        { instrument_name: 'BTC-25DEC26-90000-C', underlying_price: 90_000, mark_iv: 58, open_interest: 10 },
        { instrument_name: 'BTC-25DEC26-92000-C', underlying_price: 90_000, mark_iv: 62, open_interest: 20 },
        { instrument_name: 'BTC-25DEC26-140000-C', underlying_price: 90_000, mark_iv: 95, open_interest: 50 }, // far OTM ignored
      ]),
    ).toBeCloseTo(0.6, 4);

    const mockFetch = (async (url: string) => {
      if (url.includes('binance.com')) {
        return {
          ok: true,
          json: async () => [
            { symbol: 'BTCUSDT', highPrice: '94000', lowPrice: '89000' },
            { symbol: 'ETHUSDT', highPrice: '3400', lowPrice: '3100' },
            { symbol: 'SOLUSDT', highPrice: '190', lowPrice: '175' },
          ],
        };
      }
      if (url.includes('currency=BTC')) {
        return {
          ok: true,
          json: async () => ({
            result: [{ instrument_name: 'BTC-25DEC26-90000-C', underlying_price: 91_000, mark_iv: 64, open_interest: 5 }],
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    const snap = await fetchBarrierExternalVolSnapshot({ nowMs: 1_700_000_000_000, fetchImpl: mockFetch });
    expect(snap.BTC.high24h).toBe(94_000);
    expect(snap.BTC.low24h).toBe(89_000);
    expect(snap.BTC.impliedVolAnnual).toBeCloseTo(0.64, 4);
    expect(snap.ETH.high24h).toBe(3_400);
    expect(snap.ETH.impliedVolAnnual).toBeNull(); // fail-soft on ETH Deribit error
    expect(snap.SOL.low24h).toBe(175);

    // Partial failure on subsequent refresh preserves prior BTC IV with its original timestamp
    const failedDeribit = await fetchBarrierExternalVolSnapshot({
      nowMs: 1_700_000_300_000,
      fetchImpl: (async (url: string) => {
        if (url.includes('binance.com')) {
          return {
            ok: true,
            json: async () => [{ symbol: 'BTCUSDT', highPrice: '95000', lowPrice: '90000' }],
          };
        }
        return { ok: false, json: async () => ({}) };
      }) as unknown as typeof fetch,
    });
    const merged = mergeBarrierExternalVol(snap, failedDeribit);
    expect(merged.BTC.high24h).toBe(95_000);
    expect(merged.BTC.hlUpdatedAtMs).toBe(1_700_000_300_000);
    expect(merged.BTC.impliedVolAnnual).toBeCloseTo(0.64, 4);
    expect(merged.BTC.ivUpdatedAtMs).toBe(1_700_000_000_000);
  });

  it('resolves Weather local station endDateIso, flags leadDays=0, and enforces Kalshi 0.78 + UMA + semantic cache', async () => {
    expect(resolveWeatherLocalEndDateIso('2026-12-16', -18_000)).toBe('2026-12-17T04:59:59.000Z');
    expect(resolveWeatherLocalEndDateIso('2026-12-16', 32_400)).toBe('2026-12-16T14:59:59.000Z');
    expect(resolveWeatherLocalEndDateIso('2026-12-16', undefined)).toBe('2026-12-16T23:59:59Z');
    expect(KALSHI_MIN_MATCH_SCORE).toBe(0.78);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-p1-anchors-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T12:00:00Z');
    try {
      const fired: EntryCandidate[] = [];
      const marketsByCondition = new Map<string, TrackedMarket>([
        [
          '0xkalshi-uma-high',
          {
            conditionId: '0xkalshi-uma-high',
            question: 'Will Federal Reserve cut interest rates in January 2027?',
            description: 'Short.', // triggers SPARSE_RULES + subjective if short -> let's use explicit subjective wording
            theme: 'macro',
            yesTokenId: 'k1-y',
            noTokenId: 'k1-n',
            endDateIso: new Date(now + 2 * 3_600_000).toISOString(), // IMMINENT_EXPIRY_24H + SPARSE_RULES = HIGH
            yesBestBid: 0.50,
            yesBestAsk: 0.52,
            noBestBid: 0.48,
            noBestAsk: 0.50,
            yesMinAsk: 0.52,
            noMinAsk: 0.50,
            yesMinAskAt: now,
            noMinAskAt: now,
            lastMid: 0.51,
            midHistory: [],
            barrierSpec: null,
            volumeUsd: 50_000,
            liquidity: 20_000,
          },
        ],
        [
          '0xkalshi-semantic-veto',
          {
            conditionId: '0xkalshi-semantic-veto',
            question: 'Will Federal Reserve cut interest rates in January 2027?',
            description:
              'Resolves YES if the Federal Open Market Committee announces a target federal funds rate reduction at its official January 2027 meeting per federalreserve.gov.',
            theme: 'macro',
            yesTokenId: 'k2-y',
            noTokenId: 'k2-n',
            endDateIso: new Date(now + 40 * 86_400_000).toISOString(),
            yesBestBid: 0.50,
            yesBestAsk: 0.52,
            noBestBid: 0.48,
            noBestAsk: 0.50,
            yesMinAsk: 0.52,
            noMinAsk: 0.50,
            yesMinAskAt: now,
            noMinAskAt: now,
            lastMid: 0.51,
            midHistory: [],
            barrierSpec: null,
            volumeUsd: 50_000,
            liquidity: 20_000,
          },
        ],
      ]);

      const semQ = 'Will Federal Reserve cut interest rates in January 2027?';
      const semDesc =
        'Resolves YES if the Federal Open Market Committee announces a target federal funds rate reduction at its official January 2027 meeting per federalreserve.gov.';
      upsertUmaSemanticAudit(store.getDb(), {
        conditionId: '0xkalshi-semantic-veto',
        descHash: hashUmaDescription(semQ, semDesc),
        label: 'TRAP_MISMATCH',
        oracleType: 'fomc',
        reason: 'Kalshi resolves on effective date while Polymarket resolves on announcement date',
        model: 'test-model',
        nowMs: now,
      });

      const summary = await runDaemonAnchorScanners(
        store,
        marketsByCondition,
        new Map(),
        async (cand) => {
          fired.push(cand);
          return {
            entered: true,
            tradeId: 't-1',
            mode: 'active',
            side: 'YES',
            sizeUsd: 10,
            effPrice: 0.55,
            netEdge: 0.08,
            slippageBps: 0,
            takerFeeRate: 0,
          };
        },
        {
          nowMs: now,
          deps: {
            weatherScanner: async () =>
              ({
                signals: [
                  {
                    conditionId: '0xweather-nyc',
                    eventSlug: 'nyc-high-temp',
                    city: 'New York',
                    icao: 'KLGA',
                    targetDateIso: '2026-12-16',
                    unit: 'F',
                    bucketLabel: '45-46F',
                    question: 'Highest temperature in NYC on Dec 16?',
                    recommendedSide: 'YES',
                    marketYesPrice: 0.40,
                    modelProbYes: 0.65,
                    edgeBps: 2500,
                    edgeKind: 'DETERMINISTIC_METAR_FLOOR',
                    obsMaxInUnit: 45,
                    ensembleMean: 45.5,
                    ensembleSigma: 1.2,
                    modelCount: 3,
                    liquidityUsd: 10_000,
                    volume24hr: 5_000,
                    yesTokenId: 'w-y',
                    noTokenId: 'w-n',
                    utcOffsetSeconds: -18_000,
                    leadDays: 0,
                  },
                ],
              }) as never,
            westernScanner: async () => ({ signals: [] }) as never,
            kalshiLoader: async () => [
              {
                ticker: 'KXFED-JAN27',
                title: 'Will Federal Reserve cut interest rates in January 2027?',
                category: 'Economics',
                yesBid: 0.66,
                yesAsk: 0.68,
                yesMid: 0.67,
                volume24h: 10_000,
                closeTime: '2027-01-27T19:00:00Z',
              },
            ],
          },
        },
      );

      expect(summary.weatherSubmitted).toBe(1);
      expect(summary.weatherHasSameDayLead0).toBe(true);
      // Both Kalshi candidates must be blocked: one by UMA HIGH, one by uma_semantic_cache TRAP_MISMATCH
      expect(summary.crossVenueSubmitted).toBe(0);
      const weatherCand = fired.find((c) => c.conditionId === '0xweather-nyc');
      expect(weatherCand?.endDateIso).toBe('2026-12-17T04:59:59.000Z');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('publishes anchored Barrier fair value to externalFairByCondition with dynamic hoursLeft and hasPrimarySourceOracle=true', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-p1-barrier-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    const now = Date.parse('2026-12-16T12:00:00Z');
    try {
      const streamer = new PolyRealtimeStreamer({
        store,
        makerOnly: true,
        llmUrl: 'http://127.0.0.1:1/v1',
        llmModel: 'test',
      });
      const fired: EntryCandidate[] = [];
      const internals = streamer as unknown as {
        spotPrices: Record<'BTC' | 'ETH' | 'SOL', number>;
        sigma1m: Record<'BTC' | 'ETH' | 'SOL', number>;
        lastBinanceTickAt: number;
        barrierExternalVol: Record<
          'BTC' | 'ETH' | 'SOL',
          {
            high24h: number | null;
            low24h: number | null;
            hlUpdatedAtMs: number;
            impliedVolAnnual: number | null;
            ivUpdatedAtMs: number;
          }
        >;
        externalFairByCondition: Map<string, { fairYes: number; updatedAt: number; source: string }>;
        fireEntryFromBot: (c: EntryCandidate, ts: number) => Promise<unknown>;
        evaluateBarrierBot: (tm: TrackedMarket, ts: number) => Promise<void>;
      };
      internals.spotPrices.BTC = 97_500;
      internals.sigma1m.BTC = 0.0008;
      internals.lastBinanceTickAt = now;
      internals.barrierExternalVol.BTC = {
        high24h: 98_500,
        low24h: 92_000,
        hlUpdatedAtMs: now,
        impliedVolAnnual: 0.65,
        ivUpdatedAtMs: now,
      };
      internals.fireEntryFromBot = async (c: EntryCandidate) => {
        fired.push(c);
        return { entered: false, reason: 'captured' };
      };

      const tm: TrackedMarket = {
        conditionId: '0xbarrier-dyn',
        question: 'Will Bitcoin reach $100,000 by December 17?',
        description: 'Resolves YES if BTCUSDT 1-minute candle hits $100,000 on Binance.',
        theme: 'crypto',
        yesTokenId: 'b-y',
        noTokenId: 'b-n',
        endDateIso: new Date(now + 24 * 3_600_000).toISOString(),
        yesBestBid: 0.24,
        yesBestAsk: 0.26,
        noBestBid: 0.74,
        noBestAsk: 0.76,
        yesMinAsk: 0.26,
        noMinAsk: 0.76,
        yesMinAskAt: now,
        noMinAskAt: now,
        lastMid: 0.25,
        midHistory: [],
        barrierSpec: {
          asset: 'BTC',
          strike: 100_000,
          direction: 'ABOVE',
          hoursLeft: 48, // stale parse-time value; live endDateIso is 24h
          isTouchBarrier: true,
        },
        volumeUsd: 80_000,
      };

      await internals.evaluateBarrierBot(tm, now);
      const extFair = internals.externalFairByCondition.get('0xbarrier-dyn');
      expect(extFair).toBeDefined();
      expect(extFair!.source).toBe('barrier-vol-quant');
      expect(extFair!.updatedAt).toBe(now);
      expect(fired).toHaveLength(1);
      expect(fired[0]!.hasPrimarySourceOracle).toBe(true);
      expect(fired[0]!.thesis).toContain('24.0h left');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
