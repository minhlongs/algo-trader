import { describe, it, expect } from 'vitest';
import {
  computeBestBid,
  computeOrderbookVwap,
  inferMarketTheme,
  scanUmaResolutionTraps,
  inspectMarketLive,
  fetchCleanNewsDigest,
  fetchMarketTapeSummary,
} from '../poly-desk-inspector';

describe('poly-desk-inspector', () => {
  it('sorts descending CLOB asks ascending and ascending CLOB bids descending for exact VWAP & slippage', () => {
    // Mirrors live Polymarket CLOB /book ordering (0.99 first, bestAsk last; 0.01 first, bestBid last)
    const rawAsks = [
      { price: '0.99', size: '5000' },
      { price: '0.22', size: '300' },
      { price: '0.21', size: '50' },
      { price: '0.20', size: '50' }, // 50 * 0.20 = $10
    ];
    const rawBids = [
      { price: '0.01', size: '4000' },
      { price: '0.18', size: '200' },
      { price: '0.19', size: '25' },
    ];

    expect(computeBestBid(rawBids)).toBeCloseTo(0.19, 4);

    // Spend $50: $10 @ 0.20 (50 sh) + $10.50 @ 0.21 (50 sh) + $29.50 @ 0.22 (134.0909 sh) = 234.0909 sh => VWAP = 0.2136
    const res = computeOrderbookVwap(rawAsks, 50, { rawBids, category: 'finance', minEdge: 0.05 });
    expect(res.bestBid).toBeCloseTo(0.19, 4);
    expect(res.bestAsk).toBeCloseTo(0.20, 4);
    expect(res.sufficientDepth).toBe(true);
    expect(res.filledUsd).toBeCloseTo(50, 2);
    expect(res.vwapPrice).toBeCloseTo(0.2136, 3);
    expect(res.slippageBps).toBeGreaterThan(100); // ~136 bps above 0.20
    expect(res.takerFeeRate).toBeGreaterThan(0.005); // finance fee away from 50%
    expect(res.effectiveCostWithFee!).toBeGreaterThan(res.vwapPrice!);
    expect(res.minRequiredWinProb!).toBeCloseTo(res.effectiveCostWithFee! + 0.05, 3);
  });

  it('flags insufficient depth when orderbook cannot fill targetUsd', () => {
    const thin = computeOrderbookVwap([{ price: '0.40', size: '10' }], 50);
    expect(thin.sufficientDepth).toBe(false);
    expect(thin.filledUsd).toBeCloseTo(4, 2);
    expect(thin.unfilledUsd).toBeCloseTo(46, 2);
  });

  it('classifies canonical correlation themes and scans UMA resolution traps deterministically', () => {
    expect(inferMarketTheme('Will Bitcoin dip to $40,000 by December 31?')).toBe('btc');
    expect(inferMarketTheme('Bank of England increases interest rates by 25 bps?')).toBe('central-banks');
    expect(inferMarketTheme('Government shutdown by December 12?')).toBe('us-fiscal');
    expect(inferMarketTheme('AI bubble burst in 2026?')).toBe('ai-tech');

    const now = Date.parse('2026-12-11T03:00:00Z');
    const scan = scanUmaResolutionTraps(
      'Will Bitcoin dip to $40,000 by December 11?',
      'Resolves Yes if any Binance 1 minute candle has a final "Low" price <= $40,000 by 11:59 PM ET.',
      '2026-12-11T20:00:00Z',
      now,
    );
    const codes = scan.flags.map((f) => f.code);
    expect(codes).toContain('INTRADAY_CANDLE_TOUCH');
    expect(codes).toContain('TIMEZONE_CUTOFF');
    expect(codes).toContain('IMMINENT_EXPIRY_24H');
    // Objective oracle with >=2h left (17h) is MEDIUM (not TUYET_DIA HIGH)
    expect(scan.riskLevel).toBe('MEDIUM');
    expect(scan.theme).toBe('btc');

    // Ultra-imminent (<2h) remains HIGH; TIMEZONE_CUTOFF alone on objective oracle stays LOW
    const ultraImminent = scanUmaResolutionTraps(
      'Will Bitcoin dip to $40,000?',
      'Resolves Yes based on official Binance close price before 11:59 PM ET cutoff.',
      '2026-12-11T04:00:00Z',
      now,
    );
    expect(ultraImminent.riskLevel).toBe('HIGH');

    const tzOnly = scanUmaResolutionTraps(
      'NYC highest temperature above 45F?',
      'Resolves Yes if official KLGA METAR daily max exceeds 45F before 11:59 PM ET.',
      '2026-12-13T20:00:00Z',
      now,
    );
    expect(tzOnly.flags.map((f) => f.code)).toContain('TIMEZONE_CUTOFF');
    expect(tzOnly.riskLevel).toBe('LOW');
  });

  it('inspects market end-to-end with injected CLOB/Gamma fetchers and strips RSS XML cleanly', async () => {
    const report = await inspectMarketLive('0xboe', {
      sizeUsd: 30,
      now: Date.parse('2026-12-11T00:00:00Z'),
      clobMarketFetcher: async () => ({
        condition_id: '0xboe',
        question: 'Bank of England increases interest rates by 25 bps?',
        description: 'Official Bank of England MPC statement on December 17, 2026.',
        end_date_iso: '2026-12-17T00:00:00Z',
        tokens: [
          { token_id: 'tok-yes', outcome: 'Yes' },
          { token_id: 'tok-no', outcome: 'No' },
        ],
      }),
      gammaDescriptionFetcher: async () => null,
      clobBookFetcher: async (tid) =>
        tid === 'tok-yes'
          ? { bids: [{ price: '0.79', size: '100' }], asks: [{ price: '0.81', size: '200' }] }
          : { bids: [{ price: '0.19', size: '200' }], asks: [{ price: '0.21', size: '200' }] },
    });

    expect(report.theme).toBe('central-banks');
    expect(report.category).toBe('finance');
    expect(report.yes.bestAsk).toBe(0.81);
    expect(report.no.bestAsk).toBe(0.21);
    expect(report.hoursToExpiry).toBe(144);

    const news = await fetchCleanNewsDigest('Bank of England', {
      maxItems: 5,
      rssFetcher: async () => `
        <rss><channel>
          <item><title><![CDATA[BoE signals caution &amp; patience]]></title><pubDate>Thu, 10 Dec 2026</pubDate><source>Reuters</source></item>
          <item><title>BoE signals caution &amp; patience</title><pubDate>Thu, 10 Dec 2026</pubDate><source>Dup</source></item>
        </channel></rss>`,
    });
    expect(news).toEqual([
      { title: 'BoE signals caution & patience', pubDate: 'Thu, 10 Dec 2026', source: 'Reuters' },
    ]);
  });

  it('computes L2 OBI4c, microPrice, executionRegime, and Data API v2 tape flow summary', async () => {
    const bids = [{ price: '0.49', size: '600' }, { price: '0.47', size: '400' }];
    const asks = [{ price: '0.51', size: '200' }, { price: '0.53', size: '100' }];
    const side = computeOrderbookVwap(asks, 50, { rawBids: bids, category: 'politics' });
    expect(side.spread).toBeCloseTo(0.02, 4);
    expect(side.obi4c).toBeGreaterThan(0.5);
    expect(side.microPrice!).toBeGreaterThan(0.5);
    expect(side.microLeadBps).toBeGreaterThan(0);
    expect(side.executionRegime).toBe('TAKER_OK');

    const wide = computeOrderbookVwap([{ price: '0.60', size: '200' }], 50, {
      rawBids: [{ price: '0.50', size: '200' }],
    });
    expect(wide.executionRegime).toBe('PASSIVE_SNIPER_ONLY');

    const tNow = Date.UTC(2026, 11, 11, 12, 0, 0);
    const tape = await fetchMarketTapeSummary('0xtape', {
      now: tNow,
      tapeFetcher: async () => [
        { side: 'BUY', outcome: 'Yes', size: 1200, price: 0.5, timestamp: Math.floor((tNow - 30_000) / 1000) },
        { side: 'SELL', outcome: 'No', size: 400, price: 0.5, timestamp: Math.floor((tNow - 60_000) / 1000) },
        { side: 'BUY', outcome: 'No', size: 200, price: 0.5, timestamp: Math.floor((tNow - 90_000) / 1000) },
      ],
    });
    expect(tape.tradeCount).toBe(3);
    expect(tape.yesAggressiveUsd).toBe(800);
    expect(tape.noAggressiveUsd).toBe(100);
    expect(tape.whalePrints500Count).toBe(1);
    expect(tape.dominantSide).toBe('YES');
    expect(tape.lastTradeAgeSec).toBe(30);
  });
});
