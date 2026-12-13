import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as barrelModule from '../qwen-batch-runner';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  parseGammaMarkets,
  parseCalibrationJson,
  computeQuarterKellySize,
  computeExecutableEntry,
  extractSearchKeywords,
  computeCatalystScore,
  runQwenBatchCycle,
  runMarketRadar,
  type GammaBinaryMarket,
} from '../qwen-batch-runner';

describe('qwen-batch-runner', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const now = new Date('2026-12-11T02:00:00Z').getTime();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-batch-test-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('parseGammaMarkets', () => {
    const validEnd = new Date(now + 10 * 86_400_000).toISOString();

    it('keeps liquid tight-spread binary Yes/No markets within price & horizon bounds', () => {
      const markets = parseGammaMarkets(
        [
          {
            conditionId: '0xvalid',
            question: 'Will Fed cut rates in January?',
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.32", "0.68"]',
            volume24hr: 50000,
            liquidity: 20000,
            bestBid: 0.31,
            bestAsk: 0.32,
            spread: 0.01,
            oneDayPriceChange: 0.04,
            endDate: validEnd,
          },
          // Wide-spread illiquid trap — must be excluded
          {
            conditionId: '0xwidespread',
            question: 'Illiquid spread trap?',
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.50", "0.50"]',
            volume24hr: 50000,
            liquidity: 20000,
            spread: 0.08,
            endDate: validEnd,
          },
          // Sports market with team names — must be excluded
          {
            conditionId: '0xsports',
            question: 'Team Liquid vs NaVi',
            outcomes: '["Team Liquid", "Natus Vincere"]',
            outcomePrices: '["0.55", "0.45"]',
            volume24hr: 500000,
            liquidity: 100000,
            endDate: validEnd,
          },
          // Already decided extreme price (0.9995) — must be excluded
          {
            conditionId: '0xextreme',
            question: 'Resolved already?',
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.9995", "0.0005"]',
            volume24hr: 500000,
            liquidity: 100000,
            endDate: validEnd,
          },
          // Too far in future (> 45 days) — must be excluded
          {
            conditionId: '0xfar',
            question: 'In 2028?',
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.50", "0.50"]',
            volume24hr: 500000,
            liquidity: 100000,
            endDate: new Date(now + 120 * 86_400_000).toISOString(),
          },
          // Already expired — must be excluded
          {
            conditionId: '0xexpired',
            question: 'Yesterday?',
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.50", "0.50"]',
            volume24hr: 500000,
            liquidity: 100000,
            endDate: new Date(now - 3600_000).toISOString(),
          },
          // Low volume — must be excluded
          {
            conditionId: '0xlowvol',
            question: 'Thin market?',
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.50", "0.50"]',
            volume24hr: 500,
            liquidity: 20000,
            endDate: validEnd,
          },
        ],
        { now, maxDaysToExpiry: 45, maxSpread: 0.04 },
      );

      expect(markets).toHaveLength(1);
      expect(markets[0].conditionId).toBe('0xvalid');
      expect(markets[0].yesPrice).toBeCloseTo(0.32);
      expect(markets[0].noPrice).toBeCloseTo(0.68);
      expect(markets[0].spread).toBeCloseTo(0.01);
      expect(markets[0].oneDayPriceChange).toBeCloseTo(0.04);
    });
  });

  describe('extractSearchKeywords', () => {
    it('strips stop words and punctuation while capping at 7 keywords', () => {
      const kw = extractSearchKeywords(
        'Will the US Congress pass a bill to avoid a government shutdown before December 12, 2026?',
      );
      expect(kw).toBe('US Congress pass bill avoid government shutdown');
    });
  });

  describe('parseCalibrationJson', () => {
    it('parses JSON wrapped in <think> tags and markdown code fences', () => {
      const raw =
        '<think>Analyzing rates...</think>\n```json\n{"probability": 0.42, "confidence": 0.72, "reasoning": "Market underprices pause."}\n```';
      const parsed = parseCalibrationJson(raw);
      expect(parsed).toEqual({
        probability: 0.42,
        confidence: 0.72,
        reasoning: 'Market underprices pause.',
      });
    });

    it('returns null fail-closed on malformed JSON or out-of-range values', () => {
      expect(parseCalibrationJson('not json')).toBeNull();
      expect(parseCalibrationJson('{"probability": 1.2, "confidence": 0.8}')).toBeNull();
      expect(parseCalibrationJson('{"probability": 0.5, "confidence": -0.1}')).toBeNull();
    });
  });

  describe('computeExecutableEntry & computeQuarterKellySize', () => {
    it('accounts for YES bestAsk and NO ask (1 - bestBid) cleanly', () => {
      const mkt: GammaBinaryMarket = {
        conditionId: '0xspread',
        question: 'Spread check?',
        description: '',
        yesPrice: 0.50,
        noPrice: 0.50,
        bestBid: 0.48,
        bestAsk: 0.52,
        spread: 0.04,
        volume24hr: 50_000,
        liquidity: 20_000,
        endDateIso: null,
      };
      // Mid-edge is +0.06 (0.56 - 0.50), but executable ask is 0.52 => netEdge = 0.04
      const yesExec = computeExecutableEntry(mkt, 0.56);
      expect(yesExec.side).toBe('YES');
      expect(yesExec.entryPrice).toBeCloseTo(0.52);
      expect(yesExec.netEdge).toBeCloseTo(0.04);

      // NO ask derived from 1 - bestBid (1 - 0.48 = 0.52)
      const noExec = computeExecutableEntry(mkt, 0.40);
      expect(noExec.side).toBe('NO');
      expect(noExec.entryPrice).toBeCloseTo(0.52);
      expect(noExec.netEdge).toBeCloseTo(0.08);
    });

    it('computes Quarter-Kelly stake clamped to [10, 50] and rejects negative EV', () => {
      expect(computeQuarterKellySize(0.6, 0.4, 1000, 10, 50)).toBe(50);
      expect(computeQuarterKellySize(0.45, 0.4, 1000, 10, 50)).toBe(20.83);
      expect(computeQuarterKellySize(0.35, 0.4, 1000, 10, 50)).toBe(0);
    });
  });

  describe('runQwenBatchCycle', () => {
    const sampleMarkets: GammaBinaryMarket[] = [
      {
        conditionId: '0xopen-already',
        question: 'Already tracked market',
        description: '',
        yesPrice: 0.4,
        noPrice: 0.6,
        volume24hr: 50_000,
        liquidity: 15_000,
        endDateIso: '2026-12-20T00:00:00Z',
      },
      {
        conditionId: '0xyes-edge',
        question: 'Underpriced YES market',
        description: '',
        yesPrice: 0.35,
        noPrice: 0.65,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: '2026-12-20T00:00:00Z',
      },
      {
        conditionId: '0xno-edge',
        question: 'Overpriced YES market (buy NO)',
        description: '',
        yesPrice: 0.70,
        noPrice: 0.30,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: '2026-12-20T00:00:00Z',
      },
      {
        conditionId: '0xlow-conf',
        question: 'Uncertain coinflip',
        description: '',
        yesPrice: 0.50,
        noPrice: 0.50,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: '2026-12-20T00:00:00Z',
      },
      {
        conditionId: '0xllm-fail',
        question: 'LLM failed on this one',
        description: '',
        yesPrice: 0.50,
        noPrice: 0.50,
        volume24hr: 80_000,
        liquidity: 25_000,
        endDateIso: '2026-12-20T00:00:00Z',
      },
    ];

    it('resolves existing open trades, deduplicates markets, and records YES/NO trades with bought-side entryPrice', async () => {
      store.record({
        id: 'prior-1',
        marketId: '0xto-resolve',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.5,
        strategy: 'qwen-calibration-v1',
        source: 'qwen',
        confidence: 0.8,
        createdAt: now - 10_000,
      });
      store.record({
        id: 'prior-2',
        marketId: '0xopen-already',
        side: 'YES',
        sizeUsd: 20,
        entryPrice: 0.4,
        strategy: 'qwen-calibration-v1',
        source: 'qwen',
        confidence: 0.8,
        createdAt: now - 5_000,
      });

      const report = await runQwenBatchCycle(store, {
        now,
        minEdge: 0.06,
        minConfidence: 0.65,
        maxOpenPositions: 10,
        marketFetcher: async () => sampleMarkets,
        resolutionFetcher: async (cid) =>
          cid === '0xto-resolve' ? { outcome: 'YES', settledAt: now } : null,
        llmCalibrator: async (m) => {
          if (m.conditionId === '0xyes-edge') return { probability: 0.55, confidence: 0.8, reasoning: 'YES edge' };
          if (m.conditionId === '0xno-edge') return { probability: 0.50, confidence: 0.8, reasoning: 'NO edge' };
          if (m.conditionId === '0xlow-conf') return { probability: 0.80, confidence: 0.4, reasoning: 'Low conf' };
          return null;
        },
      });

      expect(report.resolution.resolved).toBe(1);
      expect(report.marketsEvaluated).toBe(4);
      expect(report.recorded).toBe(2);

      const yesTrade = store.list({ source: 'qwen', status: 'open' }).find((t) => t.market_id === '0xyes-edge');
      const noTrade = store.list({ source: 'qwen', status: 'open' }).find((t) => t.market_id === '0xno-edge');
      expect(yesTrade?.side).toBe('YES');
      expect(yesTrade?.entry_price).toBeCloseTo(0.35);
      expect(noTrade?.side).toBe('NO');
      expect(noTrade?.entry_price).toBeCloseTo(0.30);
    });

    it('rejects trade when bestAsk eats net edge below minEdge and accepts when net edge clears', async () => {
      const tightMkt: GammaBinaryMarket = {
        conditionId: '0xask-eat',
        question: 'Ask eats edge?',
        description: '',
        yesPrice: 0.50,
        noPrice: 0.50,
        bestBid: 0.48,
        bestAsk: 0.52,
        spread: 0.04,
        volume24hr: 50_000,
        liquidity: 15_000,
        endDateIso: '2026-12-20T00:00:00Z',
      };
      // est=0.56 => netEdge against bestAsk 0.52 is 0.04 < 0.055 => no-edge
      const r1 = await runQwenBatchCycle(store, {
        now,
        minEdge: 0.055,
        minConfidence: 0.65,
        marketFetcher: async () => [tightMkt],
        llmCalibrator: async () => ({ probability: 0.56, confidence: 0.8, reasoning: 'Narrow edge' }),
      });
      expect(r1.recorded).toBe(0);
      expect(r1.items[0].action).toBe('no-edge');

      // est=0.60 => netEdge against bestAsk 0.52 is 0.08 >= 0.055 => records at bestAsk 0.52
      const r2 = await runQwenBatchCycle(store, {
        now,
        minEdge: 0.055,
        minConfidence: 0.65,
        marketFetcher: async () => [tightMkt],
        llmCalibrator: async () => ({ probability: 0.60, confidence: 0.8, reasoning: 'Strong edge' }),
      });
      expect(r2.recorded).toBe(1);
      const saved = store.list({ status: 'open' })[0];
      expect(saved.entry_price).toBeCloseTo(0.52);
    });

    it('runs triage funnel to narrow 12 candidates down to deepK=3', async () => {
      const twelve: GammaBinaryMarket[] = Array.from({ length: 12 }, (_, i) => ({
        conditionId: `0xm-${i}`,
        question: `Market ${i}?`,
        description: '',
        yesPrice: 0.5,
        noPrice: 0.5,
        volume24hr: 20_000 + i * 1000,
        liquidity: 10_000,
        oneDayPriceChange: i === 11 ? 0.12 : 0.01,
        endDateIso: '2026-12-20T00:00:00Z',
      }));

      expect(computeCatalystScore(twelve[11])).toBeGreaterThan(computeCatalystScore(twelve[0]));

      const evaluatedIds: string[] = [];
      const report = await runQwenBatchCycle(store, {
        now,
        maxMarkets: 12,
        deepK: 3,
        marketFetcher: async () => twelve,
        triageRunner: async (ms, k) => ms.slice().sort((a, b) => computeCatalystScore(b) - computeCatalystScore(a)).slice(0, k),
        llmCalibrator: async (m) => {
          evaluatedIds.push(m.conditionId);
          return { probability: 0.5, confidence: 0.4, reasoning: 'Fair' };
        },
      });

      expect(report.triagedCount).toBe(3);
      expect(report.marketsEvaluated).toBe(3);
      expect(evaluatedIds[0]).toBe('0xm-11');
    });

    it('respects maxOpenPositions and dryRun without writing trades', async () => {
      const dryReport = await runQwenBatchCycle(store, {
        now,
        dryRun: true,
        marketFetcher: async () => [sampleMarkets[1]],
        llmCalibrator: async () => ({ probability: 0.6, confidence: 0.85, reasoning: 'Edge' }),
      });
      expect(dryReport.signalsFound).toBe(1);
      expect(dryReport.recorded).toBe(0);
      expect(store.countOpen()).toBe(0);

      store.record({
        id: 'cap-1',
        marketId: '0xcap',
        side: 'YES',
        sizeUsd: 10,
        entryPrice: 0.5,
        strategy: 'manual',
        source: 'manual',
        confidence: 0.7,
        createdAt: now,
      });
      const capped = await runQwenBatchCycle(store, {
        now,
        maxOpenPositions: 1,
        marketFetcher: async () => [sampleMarkets[1]],
        llmCalibrator: async () => ({ probability: 0.6, confidence: 0.85, reasoning: 'Should not run' }),
      });
      expect(capped.openLimitReached).toBe(true);
      expect(capped.marketsEvaluated).toBe(0);
    });
  });

  describe('runMarketRadar', () => {
    it('settles open trades, excludes already-open markets, ranks topK by catalyst score, and attaches spots/stats', async () => {
      store.record({
        id: 'radar-resolve-1',
        marketId: '0xresolved-prior',
        side: 'YES',
        sizeUsd: 25,
        entryPrice: 0.5,
        strategy: 'qwen4-cli-desk',
        source: 'qwen',
        confidence: 0.75,
        createdAt: now - 20_000,
      });
      store.record({
        id: 'radar-open-1',
        marketId: '0xopen-skip',
        side: 'NO',
        sizeUsd: 15,
        entryPrice: 0.4,
        strategy: 'qwen4-cli-desk',
        source: 'qwen',
        confidence: 0.7,
        createdAt: now - 10_000,
      });

      const candidates: GammaBinaryMarket[] = [
        {
          conditionId: '0xopen-skip',
          question: 'Should be skipped because already open',
          description: '',
          yesPrice: 0.6,
          noPrice: 0.4,
          volume24hr: 100_000,
          liquidity: 50_000,
          oneDayPriceChange: 0.3,
          endDateIso: '2026-12-20T00:00:00Z',
        },
        {
          conditionId: '0xlow-cat',
          question: 'Quiet market',
          description: 'Resolves Yes if quiet.',
          yesPrice: 0.5,
          noPrice: 0.5,
          volume24hr: 12_000,
          liquidity: 6_000,
          oneDayPriceChange: 0.0,
          endDateIso: '2026-12-25T00:00:00Z',
        },
        {
          conditionId: '0xhigh-cat',
          question: 'BTC breaks $100k?',
          description: 'Resolves Yes on Coinbase BTC-USD.',
          yesPrice: 0.48,
          noPrice: 0.52,
          bestBid: 0.47,
          bestAsk: 0.49,
          spread: 0.02,
          volume24hr: 200_000,
          liquidity: 60_000,
          oneHourPriceChange: 0.08,
          oneDayPriceChange: 0.15,
          endDateIso: '2026-12-20T00:00:00Z',
        },
      ];

      const report = await runMarketRadar(store, {
        now,
        topK: 1,
        marketFetcher: async () => candidates,
        spotFetcher: async () => ({ BTC: 98500, ETH: 3650, SOL: 215 }),
        resolutionFetcher: async (cid) =>
          cid === '0xresolved-prior' ? { outcome: 'YES', settledAt: now } : null,
        newsFetcher: async (m) =>
          m.conditionId === '0xhigh-cat'
            ? [{ title: 'BTC rallies near $99k', pubDate: 'Thu, 10 Dec 2026', source: 'Reuters' }]
            : [],
      });

      expect(report.resolution.resolved).toBe(1);
      expect(report.spotPrices).toEqual({ BTC: 98500, ETH: 3650, SOL: 215 });
      expect(report.openCount).toBe(1);
      expect(report.stats.closed).toBe(1);
      expect(report.stats.wins).toBe(1);
      expect(report.newsEnrichedCount).toBe(1);
      expect(report.candidates).toHaveLength(1);
      expect(report.candidates[0].conditionId).toBe('0xhigh-cat');
      expect(report.candidates[0].catalystScore).toBeGreaterThan(5);
    });
  });

  // ── EVERGREEN-MOD-QWEN-BATCH-RUNNER: barrel parity regression tests ──────
  // The 1036-LOC monolith was split into a barrel + 9 companions. These tests
  // pin that 100% of the original public surface is re-exported verbatim and
  // that companion wiring preserves behaviour end-to-end.
  describe('barrel export parity (modularization guard)', () => {
    const barrel = barrelModule as unknown as Record<string, unknown>;

    it('re-exports every original public function from a companion module', () => {
      const expectedFunctions = [
        'resolveDefaults',
        'parseGammaMarkets',
        'fetchLiquidBinaryMarkets',
        'extractSearchKeywords',
        'fetchMarketNewsHeadlines',
        'enrichMarketsWithNews',
        'computeCatalystScore',
        'createFastTriageRunner',
        'parseCalibrationJson',
        'createQwenCalibrator',
        'computeExecutableEntry',
        'computeQuarterKellySize',
        'runQwenBatchCycle',
        'fetchCryptoSpotPrices',
        'runMarketRadar',
      ];
      for (const name of expectedFunctions) {
        expect(typeof barrel[name], `missing export: ${name}`).toBe('function');
      }
    });

    it('exposes the original LLM endpoint defaults unchanged', () => {
      expect(barrel['DEFAULT_LLM_URL']).toBe('http://127.0.0.1:8088/v1');
      expect(barrel['DEFAULT_LLM_MODEL']).toBe('Qwen4-35B-A3B');
    });

    it('resolveDefaults keeps original fallback chain and hard defaults', () => {
      const cfg = barrel['resolveDefaults']({});
      expect(cfg.llmUrl).toBe('http://127.0.0.1:8088/v1');
      expect(cfg.llmModel).toBe('Qwen4-35B-A3B');
      expect(cfg.minEdge).toBe(0.055);
      expect(cfg.minConfidence).toBe(0.65);
      expect(cfg.maxSpread).toBe(0.04);
      expect(cfg.minTradeUsd).toBe(10);
      expect(cfg.maxTradeUsd).toBe(50);
      expect(cfg.strategy).toBe('qwen-calibration-v1');
      expect(cfg.source).toBe('qwen');
    });

    it('companion-backed cycle still records an edge trade end-to-end', async () => {
      const market: GammaBinaryMarket = {
        conditionId: '0xbarrel-e2e',
        question: 'Will the barrel guard hold?',
        description: 'Resolves Yes if guard holds.',
        yesPrice: 0.3,
        noPrice: 0.7,
        volume24hr: 80_000,
        liquidity: 30_000,
        endDateIso: new Date(now + 5 * 86_400_000).toISOString(),
        bestBid: 0.29,
        bestAsk: 0.31,
        spread: 0.02,
      };
      const report = await runQwenBatchCycle(store, {
        now,
        dryRun: false,
        marketFetcher: async () => [market],
        newsFetcher: async () => [],
        llmCalibrator: async () => ({ probability: 0.55, confidence: 0.8, reasoning: 'edge' }),
        resolutionFetcher: async () => null,
      });
      expect(report.recorded).toBe(1);
      expect(report.items[0].action).toBe('recorded');
      expect(report.items[0].side).toBe('YES');
      expect(store.countOpen()).toBe(1);
    });

    it('companion-backed radar ranks catalyst candidates without LLM', async () => {
      const report = await runMarketRadar(store, {
        now,
        topK: 2,
        marketFetcher: async () => [
          {
            conditionId: '0xradar-a',
            question: 'Radar candidate A?',
            description: '',
            yesPrice: 0.4,
            noPrice: 0.6,
            volume24hr: 50_000,
            liquidity: 20_000,
            endDateIso: new Date(now + 3 * 86_400_000).toISOString(),
            oneDayPriceChange: 0.1,
          },
        ],
        spotFetcher: async () => ({ BTC: 90000 }),
        newsFetcher: async () => [],
        resolutionFetcher: async () => null,
      });
      expect(report.candidates).toHaveLength(1);
      expect(report.candidates[0].conditionId).toBe('0xradar-a');
      expect(report.spotPrices).toEqual({ BTC: 90000 });
    });
  });
});
