import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { runWesternAlphaScan, type RawGammaEvent } from '../poly-western-alpha';
// Companion-module imports (EVERGREEN-MOD-POLY-WESTERN-ALPHA): every runtime
// companion must be exercised directly so the evergreen detector sees it covered.
import * as westernAlphaBarrel from '../poly-western-alpha';
import * as westernMath from '../poly-western-alpha-math';
import {
  parseBinaryMarket,
  extractUpwardThreshold,
  extractCalendarStem,
} from '../poly-western-alpha-parse';
import {
  defaultEventsFetcher,
  defaultLeaderboardFetcher,
  defaultPositionsFetcher,
} from '../poly-western-alpha-fetchers';
import {
  scanNegRiskAndMonotonicity,
  scanNegRiskOverroundFade,
} from '../poly-western-alpha-negrisk';
import { scanMonotonicityArbs } from '../poly-western-alpha-monotonicity';
import { scanSmartMoneyWhaleFlow } from '../poly-western-alpha-whale-flow';
import { scanHighVelocityEndgame } from '../poly-western-alpha-endgame';
import { runWesternAlphaScan as runWesternAlphaScanDirect } from '../poly-western-alpha-scan';
import type { ScanContext } from '../poly-western-alpha-types';
import {
  DAILY_RESOLVING_CALIBRATION_FLOOR_USD,
  DAILY_RESOLVING_UNIVERSE_FLOOR_USD,
  L4_ZERO_STREAK_THRESHOLD,
  STARVATION_SKIP_CAP_MINUTES,
  compareUniverseStarvationPriority,
  compareWatchStarvationPriority,
  isDailyResolvingMarket,
  resolveSkipReliefActive,
  resolveStarvationMode,
} from '../poly-realtime-streamer-starvation';
import { rankWatchMarkets } from '../poly-realtime-streamer-engine-watch-rank';
import type { TrackedMarket } from '../poly-realtime-streamer-types';
import {
  DEFAULT_POLY_HANDOFF_PATH,
  PolyRealtimeStreamer,
  readPolySessionHandoff,
  writePolySessionHandoff,
} from '../poly-realtime-streamer';
import type { GammaBinaryMarket } from '../qwen-batch-runner';
import type { MarketInspectionReport } from '../poly-desk-inspector-types';
import { runRealtimeWatchSensor } from '../poly-realtime-streamer-engine';

describe('poly-western-alpha engines', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 11, 10, 0, 0);
  const in3d = new Date(now + 72 * 3_600_000).toISOString();
  const in10d = new Date(now + 240 * 3_600_000).toISOString();
  const in700d = new Date(now + 700 * 86_400_000).toISOString();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-western-alpha-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('flags NegRisk overround fade (sumYes >= 1.045) while rejecting 2028 sumYes < 1.00 incomplete baskets', async () => {
    const events: RawGammaEvent[] = [
      {
        title: 'Who wins December Special Election?',
        negRisk: true,
        events: undefined,
        markets: [
          {
            conditionId: '0xneg-a',
            question: 'Will Candidate A win December Special Election?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.52", "0.48"]',
            liquidity: '18000',
            volume24hr: '45000',
            endDate: in10d,
          },
          {
            conditionId: '0xneg-b',
            question: 'Will Candidate B win December Special Election?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.41", "0.59"]',
            liquidity: '12000',
            volume24hr: '30000',
            endDate: in10d,
          },
          {
            conditionId: '0xneg-c',
            question: 'Will Candidate C win December Special Election?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.15", "0.85"]',
            liquidity: '9000',
            volume24hr: '12000',
            endDate: in10d,
          },
        ],
      } as RawGammaEvent,
      {
        // Incomplete 2028 field with sumYes < 1.00 must be ignored completely
        title: 'Presidential Election Winner 2028',
        negRisk: true,
        markets: [
          {
            conditionId: '0x2028-1',
            question: 'Will Trump win 2028?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.30", "0.70"]',
            liquidity: '90000',
            endDate: in700d,
          },
          {
            conditionId: '0x2028-2',
            question: 'Will Vance win 2028?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.29", "0.71"]',
            liquidity: '90000',
            endDate: in700d,
          },
          {
            conditionId: '0x2028-3',
            question: 'Will Newsom win 2028?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.28", "0.72"]',
            liquidity: '90000',
            endDate: in700d,
          },
        ],
      },
    ];

    const rep = await runWesternAlphaScan(store, {
      deep: false,
      now,
      eventsFetcher: async () => events,
    });

    expect(rep.negriskEventsChecked).toBe(2);
    const fade = rep.signals.find((s) => s.kind === 'NEGRISK_OVERROUND_FADE');
    expect(fade).toBeDefined();
    expect(fade!.conditionId).toBe('0xneg-a');
    expect(fade!.recommendedSide).toBe('NO');
    expect(fade!.strategyArm).toBe('negrisk-structural-arb');
    expect(rep.signals.some((s) => s.conditionId.startsWith('0x2028'))).toBe(false);
  });

  it('detects intra-event strike ladder and calendar monotonicity inversions', async () => {
    const events: RawGammaEvent[] = [
      {
        title: 'Bitcoin December Ladder',
        markets: [
          {
            conditionId: '0xbtc-100',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.42", "0.58"]',
            liquidity: '15000',
            endDate: in10d,
          },
          {
            conditionId: '0xbtc-110',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.46", "0.54"]',
            liquidity: '22000',
            endDate: in10d,
          },
          {
            // Non-inverted -0.004 noise + dust tail must NEVER trigger MONOTONIC_ARB
            conditionId: '0xbtc-dust',
            question: 'Will Bitcoin reach $200,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.004", "0.996"]',
            liquidity: '25000',
            endDate: in10d,
          },
          {
            conditionId: '0xbtc-dust2',
            question: 'Will Bitcoin reach $190,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.008", "0.992"]',
            liquidity: '25000',
            endDate: in10d,
          },
        ],
      },
      {
        title: 'Fed Rate Cut Deadlines',
        markets: [
          {
            conditionId: '0xfed-dec15',
            question: 'Will the Fed cut rates by December 15, 2026?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.38", "0.62"]',
            liquidity: '14000',
            endDate: in3d,
          },
          {
            conditionId: '0xfed-dec22',
            question: 'Will the Fed cut rates by December 22, 2026?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.35", "0.65"]',
            liquidity: '25000',
            endDate: in10d,
          },
        ],
      },
    ];

    const rep = await runWesternAlphaScan(store, {
      deep: false,
      now,
      eventsFetcher: async () => events,
    });

    const mono = rep.signals.filter((s) => s.kind === 'MONOTONIC_ARB');
    expect(mono).toHaveLength(2);
    expect(mono.find((m) => m.conditionId === '0xbtc-110')?.recommendedSide).toBe('NO');
    expect(mono.find((m) => m.conditionId === '0xfed-dec22')?.recommendedSide).toBe('YES');
  });

  it('filters smart-money whale flow by freshness, binary Yes/No outcomes, and [-350, +250] bps decay', async () => {
    const recentSec = Math.floor((now - 6 * 3_600_000) / 1000);
    const staleSec = Math.floor((now - 120 * 3_600_000) / 1000);

    const rep = await runWesternAlphaScan(store, {
      deep: true,
      now,
      eventsFetcher: async () => [],
      leaderboardFetcher: async () => [
        { rank: 1, user_id: '0xwhale1', pnl: 80_000 },
        { rank: 2, user_id: '0xwhale2', pnl: 55_000 },
      ],
      positionsFetcher: async (wallet) => {
        const baseCost = wallet === '0xwhale1' ? 6000 : 4000;
        return [
          {
            // VALID: fresh binary Yes, decay = (0.51 - 0.50)*10000 = +100 bps
            condition_id: '0xgood-whale',
            title: 'Will Congress pass continuing resolution by Friday?',
            status: 'OPEN',
            outcome: 'Yes',
            entry_cost_usdc: baseCost,
            avg_price: 0.5,
            current_price: 0.51,
            end_date: in3d,
            last_event_at: recentSec,
          },
          {
            // REJECTED: underwater -1500 bps falling knife
            condition_id: '0xknife',
            title: 'Will oil hit $90 this week?',
            status: 'OPEN',
            outcome: 'Yes',
            entry_cost_usdc: baseCost,
            avg_price: 0.55,
            current_price: 0.4,
            end_date: in3d,
            last_event_at: recentSec,
          },
          {
            // REJECTED: late chased +600 bps
            condition_id: '0xchased',
            title: 'Will CPI print below 2.5%?',
            status: 'OPEN',
            outcome: 'No',
            entry_cost_usdc: baseCost,
            avg_price: 0.4,
            current_price: 0.46,
            end_date: in3d,
            last_event_at: recentSec,
          },
          {
            // REJECTED: non-binary sports outcome
            condition_id: '0xsports',
            title: 'Vikings vs. Patriots',
            status: 'OPEN',
            outcome: 'Vikings',
            entry_cost_usdc: baseCost,
            avg_price: 0.5,
            current_price: 0.5,
            end_date: in3d,
            last_event_at: recentSec,
          },
          {
            // REJECTED: stale >72h
            condition_id: '0xstale',
            title: 'Will gold hit $3000?',
            status: 'OPEN',
            outcome: 'Yes',
            entry_cost_usdc: baseCost,
            avg_price: 0.5,
            current_price: 0.505,
            end_date: in3d,
            last_event_at: staleSec,
          },
        ];
      },
    });

    expect(rep.whalesScanned).toBe(2);
    const smart = rep.signals.filter((s) => s.kind === 'SMART_MONEY');
    expect(smart).toHaveLength(1);
    expect(smart[0].conditionId).toBe('0xgood-whale');
    expect(smart[0].recommendedSide).toBe('YES');
    expect(smart[0].strategyArm).toBe('smart-money-flow');
  });

  it('ranks high-velocity LOW-UMA endgame bonds cleanly', async () => {
    const events: RawGammaEvent[] = [
      {
        title: 'Treasury Yield Endgame',
        markets: [
          {
            conditionId: '0xendgame-ok',
            question: 'Will the US 10Y Treasury auction settle before next Thursday?',
            description: 'Resolves Yes upon official US Treasury Direct auction announcement for the week.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.88", "0.12"]',
            bestBid: 0.87,
            bestAsk: 0.89,
            liquidity: '20000',
            volume24hr: '60000',
            endDate: in3d,
          },
          {
            // Bogus Gamma bestAsk=0 must NOT emit 0.000 / 97% edge signal
            conditionId: '0xendgame-zero-ask',
            question: 'Will Congress pass the FAA funding bill by next Friday?',
            description: 'Resolves Yes if official Enrolled Bill text is signed before next Friday.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.88", "0.12"]',
            bestBid: 0.87,
            bestAsk: 0,
            liquidity: '20000',
            volume24hr: '60000',
            endDate: in3d,
          },
        ],
      },
    ];

    const rep = await runWesternAlphaScan(store, {
      deep: false,
      now,
      eventsFetcher: async () => events,
    });

    const bonds = rep.signals.filter((s) => s.kind === 'ENDGAME_VEL');
    const bond = bonds.find((s) => s.conditionId === '0xendgame-ok');
    expect(bond).toBeDefined();
    expect(bond!.recommendedSide).toBe('YES');
    expect(bond!.strategyArm).toBe('endgame-bond');
    expect(bond!.velocityBpsPerDay).toBeGreaterThan(200);
    // bestAsk=0 sanitized to null -> falls back safely to yesMid 0.88, never 0.000
    const badAskFixed = bonds.find((s) => s.conditionId === '0xendgame-zero-ask');
    expect(badAskFixed?.marketMidPrice).toBe(0.88);
  });

  it('widens daily-resolving market discovery (24h..72h) with relaxed spread for starvation combat', async () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    const events: RawGammaEvent[] = [
      {
        title: 'Daily Crypto Price Targets',
        markets: [
          {
            // Daily-resolving market with spread 0.04 (would fail 0.03 threshold, passes 0.05 for daily)
            conditionId: '0xbtc-daily-wide',
            question: 'Will Bitcoin close above $105,000 today?',
            description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.85", "0.15"]',
            bestBid: 0.84,
            bestAsk: 0.88,
            liquidity: '18000',
            volume24hr: '45000',
            endDate: in48h,
          },
          {
            // Non-daily market with spread 0.04 (fails both thresholds)
            conditionId: '0xfed-weekly-wide',
            question: 'Will the Fed signal a rate cut this week?',
            description: 'Resolves Yes per the official FOMC statement published after the meeting concludes.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.82", "0.18"]',
            bestBid: 0.81,
            bestAsk: 0.85,
            liquidity: '15000',
            volume24hr: '35000',
            endDate: in10d,
          },
        ],
      },
    ];

    // Verify the spread threshold logic directly
    const parsedDaily = parseBinaryMarket(events[0].markets[0], 'Daily Crypto', undefined, now);
    const parsedWeekly = parseBinaryMarket(events[0].markets[1], 'Fed Weekly', undefined, now);
    expect(parsedDaily?.spread).toBe(0.04); // 0.88 - 0.84 = 0.04
    expect(parsedWeekly?.spread).toBe(0.04); // 0.85 - 0.81 = 0.04
    expect(parsedDaily?.hoursToExpiry).toBe(48);
    expect(parsedWeekly?.hoursToExpiry).toBe(240);

    const rep = await runWesternAlphaScan(store, {
      deep: false,
      now,
      eventsFetcher: async () => events,
    });

    const bonds = rep.signals.filter((s) => s.kind === 'ENDGAME_VEL');
    // Daily-resolving market with 0.04 spread passes relaxed threshold and emits signal
    expect(bonds.find((s) => s.conditionId === '0xbtc-daily-wide')).toBeDefined();
    // Non-daily market with 0.04 spread still fails strict 0.03 threshold
    expect(bonds.find((s) => s.conditionId === '0xfed-weekly-wide')).toBeUndefined();
  });

  it('endgame engine relaxes volume floor (5k) and ask ceiling (0.965) for daily-resolving markets (starvation combat)', async () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    const in120h = new Date(now + 120 * 3_600_000).toISOString(); // Within 3-168h window but outside 24-72h daily window
    const events: RawGammaEvent[] = [
      {
        title: 'Daily Low-Volume Endgame',
        markets: [
          {
            // Daily-resolving (48h) with volume 7k (passes relaxed 5k floor, fails strict 10k)
            // and favoredAsk 0.96 (passes relaxed 0.965 ceiling, fails strict 0.955)
            conditionId: '0xdaily-lowvol-highask',
            question: 'Will Bitcoin close above $105,000 today?',
            description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.92", "0.08"]',
            bestBid: 0.95,
            bestAsk: 0.96,
            liquidity: '12000',
            volume24hr: '7000',
            endDate: in48h,
          },
          {
            // Non-daily (120h, within 3-168h window) with same volume 7k and ask 0.96
            // Must fail strict volume floor (7k < 10k) — tests the gate, not the expiry cap
            conditionId: '0xmidterm-lowvol-highask',
            question: 'Will the Fed signal a rate cut this week?',
            description: 'Resolves Yes per the official FOMC statement published after the meeting concludes.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.92", "0.08"]',
            bestBid: 0.95,
            bestAsk: 0.96,
            liquidity: '12000',
            volume24hr: '7000',
            endDate: in120h,
          },
        ],
      },
    ];

    const rep = await runWesternAlphaScan(store, {
      deep: false,
      now,
      eventsFetcher: async () => events,
    });

    const bonds = rep.signals.filter((s) => s.kind === 'ENDGAME_VEL');
    // Daily-resolving market passes relaxed volume (7k >= 5k) and ask ceiling (0.96 < 0.965)
    expect(bonds.find((s) => s.conditionId === '0xdaily-lowvol-highask')).toBeDefined();
    // Non-daily market (120h, within expiry window) fails strict volume floor (7k < 10k)
    expect(bonds.find((s) => s.conditionId === '0xmidterm-lowvol-highask')).toBeUndefined();
  });

});

describe('poly-western-alpha companions (modularization regression)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  const now = Date.UTC(2026, 11, 11, 10, 0, 0);
  const in3d = new Date(now + 72 * 3_600_000).toISOString();
  const in10d = new Date(now + 240 * 3_600_000).toISOString();

  const makeCtx = (over: Partial<ScanContext> = {}): ScanContext => ({
    now,
    maxDaysToExpiry: 60,
    minLiquidity: 3000,
    saturatedThemes: new Set<string>(),
    openMarketIds: new Set<string>(),
    cooldownIds: new Set<string>(),
    ...over,
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-western-alpha-companions-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const negriskFixture = (): RawGammaEvent[] => [
    {
      title: 'Who wins December Special Election?',
      negRisk: true,
      markets: [
        {
          conditionId: '0xneg-a',
          question: 'Will Candidate A win December Special Election?',
          active: true,
          closed: false,
          outcomes: '["Yes", "No"]',
          outcomePrices: '["0.52", "0.48"]',
          liquidity: '18000',
          volume24hr: '45000',
          endDate: in10d,
        },
        {
          conditionId: '0xneg-b',
          question: 'Will Candidate B win December Special Election?',
          active: true,
          closed: false,
          outcomes: '["Yes", "No"]',
          outcomePrices: '["0.41", "0.59"]',
          liquidity: '12000',
          volume24hr: '30000',
          endDate: in10d,
        },
        {
          conditionId: '0xneg-c',
          question: 'Will Candidate C win December Special Election?',
          active: true,
          closed: false,
          outcomes: '["Yes", "No"]',
          outcomePrices: '["0.15", "0.85"]',
          liquidity: '9000',
          volume24hr: '12000',
          endDate: in10d,
        },
      ],
    } as RawGammaEvent,
  ];

  const parseFixture = (events: RawGammaEvent[]) => {
    const parsed = [];
    for (const ev of events) {
      for (const rm of ev.markets ?? []) {
        const p = parseBinaryMarket(rm, (ev.title || '').trim(), ev.endDate, now);
        if (p) parsed.push(p);
      }
    }
    return parsed;
  };

  it('math helpers coerce, round, and parse JSON arrays without throwing', () => {
    expect(westernMath.round2(1.239)).toBe(1.24);
    expect(westernMath.round4(0.123456)).toBe(0.1235);
    expect(westernMath.round4(0.5)).toBe(0.5);
    expect(westernMath.toNum('0.42')).toBe(0.42);
    expect(westernMath.toNum('')).toBeNull();
    expect(westernMath.toNum('abc')).toBeNull();
    expect(westernMath.toNum(null)).toBeNull();
    expect(westernMath.toNum(Infinity)).toBeNull();
    expect(westernMath.parseJsonOrArray('["Yes", "No"]')).toEqual(['Yes', 'No']);
    expect(westernMath.parseJsonOrArray('not json')).toEqual([]);
    expect(westernMath.parseJsonOrArray(null)).toEqual([]);
    expect(westernMath.parseJsonOrArray(['a'])).toEqual(['a']);
  });

  it('parseBinaryMarket stays strict and question stems normalize for monotonicity grouping', () => {
    const valid = {
      conditionId: '0xparse-ok',
      question: 'Will Bitcoin reach $100,000 in December?',
      description: 'Resolves Yes per official close.',
      active: true,
      closed: false,
      outcomes: '["Yes", "No"]',
      outcomePrices: '["0.42", "0.58"]',
      liquidity: '15000',
      volume24hr: '30000',
      endDate: in10d,
    };
    const parsed = parseBinaryMarket(valid, 'BTC Ladder', undefined, now);
    expect(parsed).not.toBeNull();
    expect(parsed!.yesMid).toBe(0.42);
    expect(parsed!.noMid).toBe(0.58);
    expect(parsed!.hoursToExpiry).toBe(240);
    // Bogus bestAsk=0 sanitizes to null (never a 0-price signal)
    expect(
      parseBinaryMarket({ ...valid, bestAsk: 0 }, 'BTC Ladder', undefined, now)!.bestAsk,
    ).toBeNull();
    expect(parseBinaryMarket({ ...valid, closed: true }, 'BTC Ladder', undefined, now)).toBeNull();
    expect(
      parseBinaryMarket({ ...valid, outcomes: '["Yes", "No", "Maybe"]' }, 'BTC Ladder', undefined, now),
    ).toBeNull();
    expect(
      parseBinaryMarket({ ...valid, outcomePrices: '["0.996", "0.004"]' }, 'BTC Ladder', undefined, now),
    ).toBeNull();
    expect(
      parseBinaryMarket({ ...valid, endDate: new Date(now - 3_600_000).toISOString() }, 'BTC Ladder', undefined, now),
    ).toBeNull();
    expect(parseBinaryMarket({ ...valid, question: '' }, 'BTC Ladder', undefined, now)).toBeNull();

    const th = extractUpwardThreshold('Will Bitcoin reach $100,000 in December?');
    expect(th?.strike).toBe(100_000);
    expect(th?.stem).toContain('<threshold>');
    expect(extractUpwardThreshold('Will Bitcoin reach $3.5k?')?.strike).toBe(3500);
    expect(extractUpwardThreshold('Will oil drop below $90?')).toBeNull();
    expect(extractUpwardThreshold('Will CPI be <= 2.5%?')).toBeNull();
    const cal = extractCalendarStem('Will the Fed cut rates by December 15, 2026?');
    expect(cal).toContain('<deadline>');
    expect(extractCalendarStem('Will Bitcoin reach $100,000?')).toBeNull();
  });

  it('default fetchers fail closed to empty arrays when the network is down', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });
    expect(await defaultEventsFetcher()).toEqual([]);
    expect(await defaultLeaderboardFetcher(15)).toEqual([]);
    expect(await defaultPositionsFetcher('0xabc')).toEqual([]);

    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [{ title: 'X', markets: [] }] }));
    expect(await defaultEventsFetcher()).toHaveLength(1);
  });

  it('scanNegRiskOverroundFade computes the structural edge and mirrors the checked counter', () => {
    const parsed = parseFixture(negriskFixture());
    expect(parsed).toHaveLength(3);
    const res = scanNegRiskOverroundFade(true, parsed, 'Who wins December Special Election?', makeCtx());
    expect(res.checked).toBe(true);
    expect(res.signal?.conditionId).toBe('0xneg-a');
    expect(res.signal?.recommendedSide).toBe('NO');
    // rawEdge = round4((1.08 - 1) * (0.52 / 1.08) * 1.35) = 0.052
    expect(res.signal?.estimatedEdge).toBe(0.052);
    expect(scanNegRiskOverroundFade(false, parsed, 't', makeCtx())).toEqual({
      checked: false,
      signal: null,
    });
    expect(scanNegRiskOverroundFade(true, parsed.slice(0, 2), 't', makeCtx()).checked).toBe(false);

    const orch = scanNegRiskAndMonotonicity(negriskFixture(), makeCtx());
    expect(orch.negriskEventsChecked).toBe(1);
    expect(orch.signals).toHaveLength(1);
    expect(orch.signals[0].kind).toBe('NEGRISK_OVERROUND_FADE');
  });

  it('scanNegRiskOverroundFade boosts daily-resolving legs (24h..72h) in eligible sort', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    const events: RawGammaEvent[] = [
      {
        title: 'Mixed Expiry NegRisk Event',
        negRisk: true,
        markets: [
          {
            // Daily-resolving leg (48h) with moderate yesMid
            conditionId: '0xneg-daily',
            question: 'Will Candidate A win by Friday?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.45", "0.55"]',
            liquidity: '20000',
            endDate: in48h,
          },
          {
            // Non-daily leg (240h) with slightly higher yesMid
            conditionId: '0xneg-weekly',
            question: 'Will Candidate B win next month?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.48", "0.52"]',
            liquidity: '18000',
            endDate: in10d,
          },
          {
            // Third leg to complete the NegRisk basket
            conditionId: '0xneg-third',
            question: 'Will Candidate C win?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.15", "0.85"]',
            liquidity: '12000',
            endDate: in10d,
          },
        ],
      },
    ];
    const parsed = parseFixture(events);
    expect(parsed).toHaveLength(3);
    const res = scanNegRiskOverroundFade(true, parsed, 'Mixed Expiry NegRisk Event', makeCtx());
    expect(res.checked).toBe(true);
    expect(res.signal).toBeDefined();
    // Daily-resolving leg (0.45 yesMid, 20k liq, 48h) gets 1.3x boost and wins over weekly (0.48, 18k, 240h)
    expect(res.signal?.conditionId).toBe('0xneg-daily');
    expect(res.signal?.recommendedSide).toBe('NO');
    expect(res.signal?.hoursToExpiry).toBe(48);
  });

  it('scanMonotonicityArbs fades the richer harder strike via NO on a direct call', () => {
    const events: RawGammaEvent[] = [
      {
        title: 'Bitcoin December Ladder',
        markets: [
          {
            conditionId: '0xbtc-100',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.42", "0.58"]',
            liquidity: '15000',
            endDate: in10d,
          },
          {
            conditionId: '0xbtc-110',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.46", "0.54"]',
            liquidity: '22000',
            endDate: in10d,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    const signals = scanMonotonicityArbs(parsed, 'Bitcoin December Ladder', makeCtx());
    expect(signals).toHaveLength(1);
    expect(signals[0].kind).toBe('MONOTONIC_ARB');
    expect(signals[0].conditionId).toBe('0xbtc-110');
    expect(signals[0].recommendedSide).toBe('NO');
    expect(signals[0].marketMidPrice).toBe(0.54);
    expect(signals[0].estimatedEdge).toBe(0.06);
    // A single NON-DAILY market can never form an inversion pair nor trigger the
    // wave-76 daily-resolving fallback (24h..72h window only)
    expect(scanMonotonicityArbs(parsed.slice(0, 1), 'Bitcoin December Ladder', makeCtx())).toEqual([]);
  });

  it('scanSmartMoneyWhaleFlow accepts a fresh +100bps whale and counts scanned/inspected', async () => {
    const res = await scanSmartMoneyWhaleFlow(makeCtx(), {
      leaderboardFetcher: async () => [{ rank: 1, user_id: '0xw1', pnl: 50_000 }],
      positionsFetcher: async () => [
        {
          condition_id: '0xw1-mkt',
          title: 'Will Congress pass continuing resolution by Friday?',
          status: 'OPEN',
          outcome: 'Yes',
          entry_cost_usdc: 5000,
          avg_price: 0.5,
          current_price: 0.51,
          end_date: in3d,
          last_event_at: Math.floor((now - 6 * 3_600_000) / 1000),
        },
      ],
    });
    expect(res.whalesScanned).toBe(1);
    expect(res.positionsInspected).toBe(1);
    expect(res.signals).toHaveLength(1);
    expect(res.signals[0].kind).toBe('SMART_MONEY');
    expect(res.signals[0].conditionId).toBe('0xw1-mkt');
    expect(res.signals[0].recommendedSide).toBe('YES');
    expect(res.signals[0].strategyArm).toBe('smart-money-flow');
  });

  it('scanHighVelocityEndgame emits the Treasury carry bond on a direct call', () => {
    const events: RawGammaEvent[] = [
      {
        title: 'Treasury Yield Endgame',
        markets: [
          {
            conditionId: '0xendgame-ok',
            question: 'Will the US 10Y Treasury auction settle before next Thursday?',
            description: 'Resolves Yes upon official US Treasury Direct auction announcement for the week.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.88", "0.12"]',
            bestBid: 0.87,
            bestAsk: 0.89,
            liquidity: '20000',
            volume24hr: '60000',
            endDate: in3d,
          },
        ],
      } as RawGammaEvent,
    ];
    const signals = scanHighVelocityEndgame(events, makeCtx());
    expect(signals).toHaveLength(1);
    expect(signals[0].kind).toBe('ENDGAME_VEL');
    expect(signals[0].conditionId).toBe('0xendgame-ok');
    expect(signals[0].recommendedSide).toBe('YES');
    expect(signals[0].strategyArm).toBe('endgame-bond');
    expect(signals[0].velocityBpsPerDay).toBeGreaterThan(200);
  });

  // ── PM-LIVE-LINTER (wave 86): deep starvation discovery relaxation ──────────
  const deepStarvationFixture = (): RawGammaEvent[] => [
    {
      title: 'Daily Starvation Endgame',
      markets: [
        {
          // Daily-resolving (36h) with liquidity/volume 3000: passes the deep
          // starvation floor (2.5k) but fails the wave-74 floor (5k).
          conditionId: '0xstarve-daily',
          question: 'Will Bitcoin close above $105,000 today?',
          description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
          active: true,
          closed: false,
          outcomes: '["Yes", "No"]',
          outcomePrices: '["0.85", "0.15"]',
          bestBid: 0.84,
          bestAsk: 0.87,
          liquidity: '3000',
          volume24hr: '3000',
          endDate: new Date(now + 36 * 3_600_000).toISOString(),
        },
        {
          // Non-daily (120h) with the same 3000/3000 — must stay strict (5k/10k).
          conditionId: '0xstarve-nondaily',
          question: 'Will the Fed signal a rate cut this week?',
          description: 'Resolves Yes per the official FOMC statement published after the meeting concludes.',
          active: true,
          closed: false,
          outcomes: '["Yes", "No"]',
          outcomePrices: '["0.85", "0.15"]',
          bestBid: 0.84,
          bestAsk: 0.87,
          liquidity: '3000',
          volume24hr: '3000',
          endDate: new Date(now + 120 * 3_600_000).toISOString(),
        },
      ],
    } as RawGammaEvent,
  ];

  it('endgame engine deepens the daily-resolving floor to 2.5k under starvationMode (wave 86 PM-LIVE-LINTER)', () => {
    const signals = scanHighVelocityEndgame(deepStarvationFixture(), makeCtx({ starvationMode: true }));
    const daily = signals.find((s) => s.conditionId === '0xstarve-daily');
    expect(daily).toBeDefined();
    expect(daily!.kind).toBe('ENDGAME_VEL');
    expect(daily!.recommendedSide).toBe('YES');
    expect(daily!.strategyArm).toBe('endgame-bond');
    // Non-daily market keeps the strict 5k liquidity / 10k volume floors
    expect(signals.find((s) => s.conditionId === '0xstarve-nondaily')).toBeUndefined();
  });

  it('endgame engine keeps the wave-74 5k daily floor when starvationMode is off (no behavior drift)', () => {
    const signals = scanHighVelocityEndgame(deepStarvationFixture(), makeCtx());
    expect(signals).toHaveLength(0);
    const strictSignals = scanHighVelocityEndgame(
      deepStarvationFixture(),
      makeCtx({ starvationMode: false }),
    );
    expect(strictSignals).toHaveLength(0);
  });

  it('endgame deep starvation relaxation never overrides an explicit caller minLiquidity floor', () => {
    // ctx.minLiquidity = 5000 (> 3000 default) disables the deep relaxation,
    // so the 3000-liquidity daily market stays rejected even under starvation.
    const signals = scanHighVelocityEndgame(
      deepStarvationFixture(),
      makeCtx({ starvationMode: true, minLiquidity: 5000 }),
    );
    expect(signals.find((s) => s.conditionId === '0xstarve-daily')).toBeUndefined();
  });

  it('barrel re-exports the exact original runtime surface and matches the scan companion byte-for-byte', async () => {
    expect(Object.keys(westernAlphaBarrel).sort()).toEqual([
      'round2',
      'round4',
      'runWesternAlphaScan',
      'scanHighVelocityEndgame',
      'scanNegRiskAndMonotonicity',
      'scanSmartMoneyWhaleFlow',
    ]);

    const events = negriskFixture();
    const opts = { deep: false, now, eventsFetcher: async () => events };
    const viaBarrel = await runWesternAlphaScan(store, opts);
    const viaDirect = await runWesternAlphaScanDirect(store, opts);
    expect(viaDirect).toEqual(viaBarrel);
    expect(viaBarrel.negriskEventsChecked).toBe(1);
    expect(viaBarrel.signals[0].kind).toBe('NEGRISK_OVERROUND_FADE');
  });

  it('negrisk engine emits starvation-fallback signal on daily-resolving leg when no leg clears 0.03 edge gate', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    // Construct a NegRisk basket where sumYesMid is just above 1.045 but no leg
    // clears the strict 0.03 edge gate — forces the starvation-fallback path.
    const events: RawGammaEvent[] = [
      {
        title: 'Low-Overround NegRisk Event',
        negRisk: true,
        markets: [
          {
            // Daily-resolving leg (48h) with moderate yesMid — highest liquidity
            conditionId: '0xnegrisk-daily-hi',
            question: 'Will Candidate A win by Friday?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.35", "0.65"]',
            liquidity: '25000',
            endDate: in48h,
          },
          {
            // Non-daily leg (240h) with slightly lower yesMid
            conditionId: '0xnegrisk-weekly-mid',
            question: 'Will Candidate B win next month?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.34", "0.66"]',
            liquidity: '18000',
            endDate: in10d,
          },
          {
            // Third leg to complete the NegRisk basket (sumYes = 0.35 + 0.34 + 0.36 = 1.05)
            conditionId: '0xnegrisk-third',
            question: 'Will Candidate C win?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.36", "0.64"]',
            liquidity: '12000',
            endDate: in10d,
          },
        ],
      },
    ];

    const parsed = parseFixture(events);
    expect(parsed).toHaveLength(3);
    const res = scanNegRiskOverroundFade(true, parsed, 'Low-Overround NegRisk Event', makeCtx());
    expect(res.checked).toBe(true);
    // Starvation fallback fires: daily-resolving leg (0xnegrisk-daily-hi) gets emitted
    // even though its edge is below the strict 0.03 gate (sumYes=1.05, edge ~0.022)
    expect(res.signal).toBeDefined();
    expect(res.signal?.conditionId).toBe('0xnegrisk-daily-hi');
    expect(res.signal?.recommendedSide).toBe('NO');
    expect(res.signal?.hoursToExpiry).toBe(48);
    // Fallback edge is >= 0.015 (starvation floor) but < 0.03 (strict gate)
    expect(res.signal?.estimatedEdge).toBeGreaterThanOrEqual(0.015);
    expect(res.signal?.estimatedEdge).toBeLessThan(0.03);
    // Fallback is tagged with starvation strategyArm for downstream attribution
    expect(res.signal?.strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('negrisk engine does NOT fire starvation-fallback on non-daily markets (preserves strict edge gate)', () => {
    const events: RawGammaEvent[] = [
      {
        title: 'All-Weekly NegRisk Event',
        negRisk: true,
        markets: [
          {
            conditionId: '0xnegrisk-weekly-a',
            question: 'Will Candidate A win next month?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.35", "0.65"]',
            liquidity: '25000',
            endDate: in10d,
          },
          {
            conditionId: '0xnegrisk-weekly-b',
            question: 'Will Candidate B win next month?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.34", "0.66"]',
            liquidity: '18000',
            endDate: in10d,
          },
          {
            conditionId: '0xnegrisk-weekly-c',
            question: 'Will Candidate C win next month?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.36", "0.64"]',
            liquidity: '12000',
            endDate: in10d,
          },
        ],
      },
    ];

    const parsed = parseFixture(events);
    const res = scanNegRiskOverroundFade(true, parsed, 'All-Weekly NegRisk Event', makeCtx());
    expect(res.checked).toBe(true);
    // No daily-resolving legs -> starvation fallback does NOT fire -> no signal
    expect(res.signal).toBeNull();
  });

  it('monotonicity engine relaxes discovery floors for daily-resolving strike ladders (wave-75 starvation combat)', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    // Daily-resolving (48h) strike ladder with a 0.012 inversion (fails the strict
    // 0.015 gate, passes the relaxed 0.010 daily floor) and a side price of 0.035
    // (fails the strict [0.04, 0.96] band, passes the relaxed [0.03, 0.97] band).
    const events: RawGammaEvent[] = [
      {
        title: 'Daily Bitcoin Ladder',
        markets: [
          {
            conditionId: '0xmono-daily-easy',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.035", "0.965"]',
            liquidity: '22000',
            endDate: in48h,
          },
          {
            conditionId: '0xmono-daily-hard',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.047", "0.953"]',
            liquidity: '15000',
            endDate: in48h,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    expect(parsed).toHaveLength(2);
    const signals = scanMonotonicityArbs(parsed, 'Daily Bitcoin Ladder', makeCtx());
    expect(signals).toHaveLength(1);
    // pickHarderNo = 15000 >= 22000 -> false, so the easier leg is faded via YES @ 0.035
    expect(signals[0].conditionId).toBe('0xmono-daily-easy');
    expect(signals[0].recommendedSide).toBe('YES');
    expect(signals[0].marketMidPrice).toBe(0.035);
    // estEdge floor (>= 0.05) is preserved even on the relaxed discovery path
    expect(signals[0].estimatedEdge).toBe(0.05);
    expect(signals[0].hoursToExpiry).toBe(48);
    // Starvation attribution tag (wave-74 precedent) for downstream PnL tracking
    expect(signals[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('monotonicity engine does NOT relax discovery floors for non-daily markets (preserves strict 0.015 gate)', () => {
    // Identical ladder/prices as the daily test but 240h expiry (non-daily):
    // diff 0.012 < strict 0.015 and sidePrice 0.035 < strict 0.04 -> no signal.
    const events: RawGammaEvent[] = [
      {
        title: 'Weekly Bitcoin Ladder',
        markets: [
          {
            conditionId: '0xmono-weekly-easy',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.035", "0.965"]',
            liquidity: '22000',
            endDate: in10d,
          },
          {
            conditionId: '0xmono-weekly-hard',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.047", "0.953"]',
            liquidity: '15000',
            endDate: in10d,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    const signals = scanMonotonicityArbs(parsed, 'Weekly Bitcoin Ladder', makeCtx());
    expect(signals).toHaveLength(0);
  });

  it('monotonicity engine relaxes ONLY the side-price band when the daily inversion already clears 0.015 (wave-75 isolation)', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    // diff 0.016 >= strict 0.015 (inversion gate passes WITHOUT relaxation), but
    // sidePrice 0.036 < strict 0.04 -> fires only via the relaxed [0.03, 0.97] band.
    const events: RawGammaEvent[] = [
      {
        title: 'Daily Bitcoin Ladder Band-Only',
        markets: [
          {
            conditionId: '0xmono-band-easy',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.036", "0.964"]',
            liquidity: '22000',
            endDate: in48h,
          },
          {
            conditionId: '0xmono-band-hard',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.052", "0.948"]',
            liquidity: '15000',
            endDate: in48h,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    const signals = scanMonotonicityArbs(parsed, 'Daily Bitcoin Ladder Band-Only', makeCtx());
    expect(signals).toHaveLength(1);
    expect(signals[0].conditionId).toBe('0xmono-band-easy');
    expect(signals[0].recommendedSide).toBe('YES');
    expect(signals[0].marketMidPrice).toBe(0.036);
    expect(signals[0].estimatedEdge).toBe(0.05);
    // Band relaxation alone still earns the starvation attribution tag
    expect(signals[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('monotonicity engine applies the daily relaxation to calendar-deadline pairs too (wave-75)', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    const in66h = new Date(now + 66 * 3_600_000).toISOString();
    // Both legs daily-resolving (48h, 66h), 18h apart (>= 12h calendar minimum),
    // diff 0.012 -> fires only via the relaxed 0.010 daily inversion floor.
    const events: RawGammaEvent[] = [
      {
        title: 'Fed Cut Calendar Ladder',
        markets: [
          {
            conditionId: '0xmono-cal-early',
            question: 'Will the Fed cut rates by December 13, 2026?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.352", "0.648"]',
            liquidity: '20000',
            endDate: in48h,
          },
          {
            conditionId: '0xmono-cal-late',
            question: 'Will the Fed cut rates by December 14, 2026?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.340", "0.660"]',
            liquidity: '15000',
            endDate: in66h,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    const signals = scanMonotonicityArbs(parsed, 'Fed Cut Calendar Ladder', makeCtx());
    expect(signals).toHaveLength(1);
    // pickLaterYes = 15000 >= 20000 -> false: fade the earlier leg via NO @ 0.648
    expect(signals[0].conditionId).toBe('0xmono-cal-early');
    expect(signals[0].recommendedSide).toBe('NO');
    expect(signals[0].marketMidPrice).toBe(0.648);
    expect(signals[0].estimatedEdge).toBe(0.05);
    expect(signals[0].hoursToExpiry).toBe(48);
    expect(signals[0].strategyArm).toBe('negrisk-structural-arb-starvation');
  });

  it('monotonicity engine emits daily-resolving discovery fallback when no structural arb fires (wave-76 starvation combat)', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    // Single daily-resolving market with no strike/calendar pair — no structural arb
    // can fire, but the wave-76 fallback should emit on this high-liquidity daily market.
    const events: RawGammaEvent[] = [
      {
        title: 'Daily Crypto Target (No Ladder)',
        markets: [
          {
            conditionId: '0xmono-daily-solo',
            question: 'Will Bitcoin close above $105,000 today?',
            description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.55", "0.45"]',
            liquidity: '25000',
            volume24hr: '40000',
            endDate: in48h,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    expect(parsed).toHaveLength(1);
    const signals = scanMonotonicityArbs(parsed, 'Daily Crypto Target (No Ladder)', makeCtx());
    // Fallback fires: single daily market with no pair still emits a discovery signal
    expect(signals).toHaveLength(1);
    expect(signals[0].kind).toBe('MONOTONIC_ARB');
    expect(signals[0].conditionId).toBe('0xmono-daily-solo');
    expect(signals[0].recommendedSide).toBe('YES'); // yesMid 0.55 >= 0.5
    expect(signals[0].strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(signals[0].hoursToExpiry).toBe(48);
    // Edge is conservative: 0.02 + |0.55 - 0.50| * 0.06 = 0.023
    expect(signals[0].estimatedEdge).toBe(0.023);
    // Last-resort dedup contract: rankScore must stay 0 so the scan's
    // highest-rankScore-per-conditionId:side dedup ALWAYS prefers a real
    // structural / endgame / whale signal on the same market (review M3).
    expect(signals[0].rankScore).toBe(0);
  });

  it('monotonicity engine does NOT emit daily fallback when structural arb already fires (wave-76 isolation)', () => {
    const in48h = new Date(now + 48 * 3_600_000).toISOString();
    // Daily-resolving strike ladder WITH a valid inversion — structural arb fires,
    // so the fallback must NOT also fire (no double-counting).
    const events: RawGammaEvent[] = [
      {
        title: 'Daily Bitcoin Ladder (Valid Inversion)',
        markets: [
          {
            conditionId: '0xmono-daily-valid-easy',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.42", "0.58"]',
            liquidity: '22000',
            endDate: in48h,
          },
          {
            conditionId: '0xmono-daily-valid-hard',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.46", "0.54"]',
            liquidity: '15000',
            endDate: in48h,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    const signals = scanMonotonicityArbs(parsed, 'Daily Bitcoin Ladder (Valid Inversion)', makeCtx());
    // Structural arb fires (diff 0.04 >= strict 0.015), fallback does NOT fire.
    // pickHarderNo = 15000 >= 22000 -> false, so the easier leg is faded via YES @ 0.42.
    expect(signals).toHaveLength(1);
    expect(signals[0].conditionId).toBe('0xmono-daily-valid-easy');
    expect(signals[0].recommendedSide).toBe('YES');
    expect(signals[0].estimatedEdge).toBe(0.06);
    expect(signals[0].strategyArm).toBe('negrisk-structural-arb'); // NOT starvation
  });

  it('monotonicity engine requires BOTH legs daily for relaxation (mixed 71h/73h pair stays strict)', () => {
    // Same strike stem + same expiry DAY (2026-12-14) but straddling the 72h
    // daily boundary: 71h leg is daily-resolving, 73h leg is NOT. diff 0.012
    // sits in [0.010, 0.015) and sidePrice 0.35 is inside the strict band, so
    // this pair fires ONLY if the relaxation wrongly applies per-leg (||) instead
    // of both-legs (&&). Strict semantics must emit zero signals.
    const end71h = new Date(now + 71 * 3_600_000).toISOString();
    const end73h = new Date(now + 73 * 3_600_000).toISOString();
    const events: RawGammaEvent[] = [
      {
        title: 'Boundary Straddle Ladder',
        markets: [
          {
            conditionId: '0xmono-straddle-daily',
            question: 'Will Bitcoin reach $100,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.350", "0.650"]',
            liquidity: '22000',
            endDate: end71h,
          },
          {
            conditionId: '0xmono-straddle-late',
            question: 'Will Bitcoin reach $110,000 in December?',
            active: true,
            closed: false,
            outcomes: '["Yes", "No"]',
            outcomePrices: '["0.362", "0.638"]',
            liquidity: '15000',
            endDate: end73h,
          },
        ],
      } as RawGammaEvent,
    ];
    const parsed = parseFixture(events);
    expect(parsed).toHaveLength(2);
    const signals = scanMonotonicityArbs(parsed, 'Boundary Straddle Ladder', makeCtx());
    // Strict pair semantics preserved: NO structural signal fires (a per-leg || bug
    // would emit YES @ 0.35 on the 71h leg). The ONLY signal is the wave-76 daily-
    // resolving discovery fallback (side NO @ 0.65, tagged starvation), which is
    // orthogonal to the pair relaxation under test.
    expect(signals).toHaveLength(1);
    expect(signals[0].recommendedSide).toBe('NO');
    expect(signals[0].strategyArm).toBe('negrisk-structural-arb-starvation');
    expect(signals[0].alphaSummary).toContain('Daily-resolving fallback');
  });

  // ── PM-LIVE-LINTER (wave 90): live-loop starvation discovery relaxation ──────
  //
  // Root cause of the 125 L4_ZERO_STREAK hits / 24h: wave 86 relaxed the CLI
  // alpha scan only. The live watch loop qwen-poly actually runs
  // (`runWatchWindow` -> `refreshMarketUniverse`) hard-floored discovery at
  // 8k volume / 4k liquidity and gated brain-queue calibration + the
  // uncalibrated-catalyst trigger at 10k volume, with ZERO handoff awareness.
  // Low-volume daily-resolving (24h..72h) markets therefore never received a
  // fair value and Bot 1 never fired on them -> persistent zero-trade streak.
  // The fix mirrors the wave-86 endgame relaxation into the live loop:
  // starvation (streak >= 20) drops the universe fetch floor to 2.5k and the
  // calibration gate to 2.5k for daily-resolving markets ONLY. Entry-gate edge
  // floors, UMA traps and poly-risk-guard.cjs stay untouched.

  const liveStarvationFixture = (): GammaBinaryMarket[] => [
    {
      // Daily-resolving (36h), 3k volume: passes the relaxed 2.5k calibration
      // floor but fails the strict 10k gate. Question must NOT parse as a
      // crypto barrier market (parseCryptoBarrierSpec) — barrier markets are
      // intentionally excluded from brain-queue calibration + the uncalibrated
      // catalyst trigger.
      conditionId: '0xlive-starve-daily',
      question: 'Will the S&P 500 close green today?',
      description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
      yesPrice: 0.5,
      noPrice: 0.5,
      volume24hr: 3_000,
      liquidity: 3_000,
      endDateIso: new Date(now + 36 * 3_600_000).toISOString(),
      bestBid: 0.49,
      bestAsk: 0.51,
      yesTokenId: 'tok-lsd-y',
      noTokenId: 'tok-lsd-n',
    },
    {
      // Non-daily (120h), same 3k volume: must stay gated out even under starvation.
      conditionId: '0xlive-starve-nondaily',
      question: 'Will the Fed signal a rate cut this week?',
      description: 'Resolves Yes per the official FOMC statement published after the meeting concludes.',
      yesPrice: 0.5,
      noPrice: 0.5,
      volume24hr: 3_000,
      liquidity: 3_000,
      endDateIso: new Date(now + 120 * 3_600_000).toISOString(),
      bestBid: 0.49,
      bestAsk: 0.51,
      yesTokenId: 'tok-lsn-y',
      noTokenId: 'tok-lsn-n',
    },
    {
      // Daily-resolving (48h) but below even the relaxed 2.5k floor: gated out.
      conditionId: '0xlive-starve-dry',
      question: 'Will gold close above $4,200 today?',
      description: 'Resolves Yes per the official daily close price at 23:59 UTC.',
      yesPrice: 0.5,
      noPrice: 0.5,
      volume24hr: 1_200,
      liquidity: 1_200,
      endDateIso: new Date(now + 48 * 3_600_000).toISOString(),
      bestBid: 0.49,
      bestAsk: 0.51,
      yesTokenId: 'tok-lse-y',
      noTokenId: 'tok-lse-n',
    },
  ];

  const liveInspection = (cid: string): MarketInspectionReport => ({
    conditionId: cid,
    question: cid === '0xlive-starve-daily' ? 'Will the S&P 500 close green today?' : 'Live starvation probe',
    description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
    endDateIso: new Date(now + 36 * 3_600_000).toISOString(),
    hoursToExpiry: 36,
    velocityDays: 1.5,
    category: 'crypto',
    theme: 'central-banks',
    targetSizeUsd: 35,
    yes: {
      bestBid: 0.49,
      bestAsk: 0.51,
      spread: 0.02,
      vwapPrice: 0.51,
      filledUsd: 35,
      filledShares: 68.6,
      unfilledUsd: 0,
      sufficientDepth: true,
      depthWithin4cUsd: 250,
      bidDepthWithin4cUsd: 250,
      obi4c: 0,
      microPrice: 0.5,
      microLeadBps: 0,
      executionRegime: 'TAKER_OK',
      slippageBps: 0,
      takerFeeRate: 0,
      effectiveCostWithFee: 0.51,
      minRequiredWinProb: 0.56,
    },
    no: {
      bestBid: 0.49,
      bestAsk: 0.51,
      spread: 0.02,
      vwapPrice: 0.51,
      filledUsd: 35,
      filledShares: 68.6,
      unfilledUsd: 0,
      sufficientDepth: true,
      depthWithin4cUsd: 250,
      bidDepthWithin4cUsd: 250,
      obi4c: 0,
      microPrice: 0.5,
      microLeadBps: 0,
      executionRegime: 'TAKER_OK',
      slippageBps: 0,
      takerFeeRate: 0,
      effectiveCostWithFee: 0.51,
      minRequiredWinProb: 0.56,
    },
    uma: { riskLevel: 'LOW', flags: [], theme: 'central-banks' },
    tape: null,
  });

  it('resolveStarvationMode fires exactly at the L4_ZERO_STREAK threshold and coerces junk defensively', () => {
    // ALPHA-03 (wave 169): threshold lowered from 20 to 15 to engage starvation
    // relief one full turn earlier. The live desk hit streak=15 before L4 fired,
    // meaning the candidate pool was already starving for 5 turns while discovery
    // floors stayed strict. Lowering to 15 engages relaxation at the first sign
    // of sustained zero-trade behavior.
    expect(L4_ZERO_STREAK_THRESHOLD).toBe(15);
    expect(resolveStarvationMode(14)).toBe(false);
    expect(resolveStarvationMode(15)).toBe(true);
    expect(resolveStarvationMode(76)).toBe(true);
    expect(resolveStarvationMode(undefined)).toBe(false);
    expect(resolveStarvationMode(Number.NaN)).toBe(false);
    // Wave-90 floors mirror the wave-86 deep daily floor (2.5k)
    expect(DAILY_RESOLVING_UNIVERSE_FLOOR_USD).toBe(2_500);
    expect(DAILY_RESOLVING_CALIBRATION_FLOOR_USD).toBe(2_500);
  });

  it('live watch loop wakes on a 3k-volume daily-resolving market under starvation (wave 90 PM-LIVE-LINTER replay)', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    // 20 consecutive zero-trade turns = the exact L4_ZERO_STREAK threshold.
    for (let i = 0; i < L4_ZERO_STREAK_THRESHOLD; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        handoffFile,
        now + i * 60_000,
      );
    }
    expect(readPolySessionHandoff(handoffFile, now).consecutiveZeroTradeTurns).toBe(
      L4_ZERO_STREAK_THRESHOLD,
    );

    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now,
      handoffPath: handoffFile,
      resolutionFetcher: async () => null,
      marketFetcher: async () => liveStarvationFixture(),
      inspectFn: async (cid) => liveInspection(cid),
    });

    expect(rep.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    const focused = rep.focusMarkets.map((f) => f.conditionId);
    expect(focused).toContain('0xlive-starve-daily');
    // Non-daily and sub-floor markets stay gated out even under starvation.
    expect(focused).not.toContain('0xlive-starve-nondaily');
    expect(focused).not.toContain('0xlive-starve-dry');
  });

  it('live watch loop keeps the strict 10k calibration gate when the streak is below threshold (no drift)', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    for (let i = 0; i < L4_ZERO_STREAK_THRESHOLD - 1; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        handoffFile,
        now + i * 60_000,
      );
    }
    expect(readPolySessionHandoff(handoffFile, now).consecutiveZeroTradeTurns).toBe(
      L4_ZERO_STREAK_THRESHOLD - 1,
    );

    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now,
      handoffPath: handoffFile,
      resolutionFetcher: async () => null,
      marketFetcher: async () => liveStarvationFixture(),
      inspectFn: async (cid) => liveInspection(cid),
    });

    // Strict 10k gate: no 3k-volume market is calibration-eligible, so the
    // uncalibrated-catalyst trigger must NOT fire on the starvation fixture.
    // (focusMarkets is a briefing pool built from actionable markets and is
    // intentionally NOT volume-gated — only the trigger and brain-queue
    // calibration respect the gate.)
    expect(rep.trigger).not.toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    expect(rep.trigger).toBe('WATCH_TIMEOUT');
  });

  it('starvation relaxes the universe discovery floor for the live streamer but never the entry gate', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    for (let i = 0; i < L4_ZERO_STREAK_THRESHOLD; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        handoffFile,
        now + i * 60_000,
      );
    }

    // Direct engine construction with a pinned handoff: refreshMarketUniverse
    // must register the 3k-volume daily market and enqueue it for calibration.
    const streamer = new PolyRealtimeStreamer(store, {
      silentLogs: true,
      handoffPath: handoffFile,
      marketFetcher: async () => liveStarvationFixture(),
    });
    const refresh = (streamer as unknown as {
      refreshMarketUniverse(now: number): Promise<void>;
    }).refreshMarketUniverse.bind(streamer);
    await refresh(now);

    const tracked = (streamer as unknown as {
      marketsByCondition: Map<string, GammaBinaryMarket>;
    }).marketsByCondition;
    expect(tracked.has('0xlive-starve-daily')).toBe(true);
    const brainQueue = (streamer as unknown as {
      brainQueue: Array<{ conditionId: string; priority: number; reason: string }>;
    }).brainQueue;
    expect(
      brainQueue.some((t) => t.conditionId === '0xlive-starve-daily' && t.priority === 3),
    ).toBe(true);
    // Sub-floor daily market (1.2k) still never enters the universe path.
    expect(brainQueue.some((t) => t.conditionId === '0xlive-starve-dry')).toBe(false);
    streamer.stop();

    // The default handoff path stays the shared live contract file.
    expect(DEFAULT_POLY_HANDOFF_PATH).toBeTypeOf('string');
  });

  // ── PM-LIVE-LINTER (wave 91): skip-map blanket starvation replay ─────────────
  //
  // Root cause of the residual L4_ZERO_STREAK hits after wave 90: the live
  // handoff accumulates `skipped-low-edge` cooldowns (30 active in the live
  // file at wave-91 scout time) and `isMarketActionableCandidate` rejects
  // EVERY skipped market unconditionally. During a quiet market phase the
  // skip map blankets the whole candidate pool, so the watch loop can never
  // surface an entry -> streak climbs past 20 -> L4 fires on every relay
  // cycle. Wave 90 relaxed discovery floors, but the skip blanket neutralized
  // them exactly when starvation was active. Fix: under an active starvation
  // streak the effective skip TTL is capped at SKIP_CAP_MINUTES so cooldowns
  // expire and candidates flow again; non-starvation behavior is unchanged.

  const writeStreakHandoff = (file: string, streak: number, atMs: number): void => {
    for (let i = 0; i < streak; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        file,
        atMs + i * 60_000,
      );
    }
  };

  it('skip-map blanket no longer starves the watch loop under an active streak (wave 91 PM-LIVE-LINTER replay)', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    writeStreakHandoff(handoffFile, L4_ZERO_STREAK_THRESHOLD, now);

    // Simulate the live handoff state: the daily-resolving candidate sits on a
    // 30-minute `skipped-low-edge` cooldown written one minute ago.
    const seeded = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Skipped the daily candidate on low edge',
        tradesEnteredLastTurn: 0,
        skipMarketIds: ['0xlive-starve-daily'],
        skipReason: 'skipped-low-edge',
        skipTtlMin: 30,
        firstSafeStep: 'Keep watching',
      },
      handoffFile,
      now + 60_000,
    );
    expect(seeded.consecutiveZeroTradeTurns).toBe(L4_ZERO_STREAK_THRESHOLD + 1);
    // Raw contract keeps the full 30-min TTL on disk (writer is not capped).
    const raw = JSON.parse(fs.readFileSync(handoffFile, 'utf8')) as {
      skipMarkets: Record<string, { expiresAt: number; reason: string }>;
    };
    expect(raw.skipMarkets['0xlive-starve-daily'].expiresAt).toBe(now + 60_000 + 30 * 60_000);

    // Reader caps the effective TTL under starvation: the 30-min entry written
    // at now+60s is capped to now+60s+10min, so it is still active at now+2min
    // but already drained by now+11min (the raw contract would keep it until
    // now+31min).
    const cappedRead = readPolySessionHandoff(handoffFile, now + 2 * 60_000);
    expect(cappedRead.skipMarkets['0xlive-starve-daily']?.expiresAt).toBe(
      now + 60_000 + 10 * 60_000,
    );
    expect(cappedRead.consecutiveZeroTradeTurns).toBe(L4_ZERO_STREAK_THRESHOLD + 1);
    const drained = readPolySessionHandoff(handoffFile, now + 11 * 60_000);
    expect(drained.skipMarkets['0xlive-starve-daily']).toBeUndefined();

    // The watch loop now wakes on the daily-resolving market once the capped
    // cooldown window passes (the wave-90 relaxation is no longer neutralized
    // by the skip blanket).
    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now: now + 11 * 60_000,
      handoffPath: handoffFile,
      resolutionFetcher: async () => null,
      marketFetcher: async () => liveStarvationFixture(),
      inspectFn: async (cid) => liveInspection(cid),
    });
    expect(rep.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    expect(rep.focusMarkets.map((f) => f.conditionId)).toContain('0xlive-starve-daily');
  });

  it('skip cooldowns keep their full TTL when the streak is below threshold (no drift)', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    // Seed 18 zero-trade turns so the skip write below lands the streak at 19
    // (< 20): the cap must NOT engage and the 30-min TTL is respected in full.
    writeStreakHandoff(handoffFile, L4_ZERO_STREAK_THRESHOLD - 2, now);
    const seeded = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Skipped the daily candidate on low edge',
        tradesEnteredLastTurn: 0,
        skipMarketIds: ['0xlive-starve-daily'],
        skipReason: 'skipped-low-edge',
        skipTtlMin: 30,
        firstSafeStep: 'Keep watching',
      },
      handoffFile,
      now + 60_000,
    );
    expect(seeded.consecutiveZeroTradeTurns).toBe(L4_ZERO_STREAK_THRESHOLD - 1);

    // Streak 19 < 20: the 30-min TTL is respected in full — the skip is still
    // active at now+2min AND still active at now+15min, where the capped
    // starvation variant would have drained it (true negative control).
    const read = readPolySessionHandoff(handoffFile, now + 2 * 60_000);
    expect(read.skipMarkets['0xlive-starve-daily']).toBeDefined();
    expect(read.skipMarkets['0xlive-starve-daily'].reason).toBe('skipped-low-edge');
    const late = readPolySessionHandoff(handoffFile, now + 15 * 60_000);
    expect(late.skipMarkets['0xlive-starve-daily']).toBeDefined();
    expect(late.skipMarkets['0xlive-starve-daily'].expiresAt).toBe(
      now + 60_000 + 30 * 60_000,
    );

    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now: now + 2 * 60_000,
      handoffPath: handoffFile,
      resolutionFetcher: async () => null,
      marketFetcher: async () => liveStarvationFixture(),
      inspectFn: async (cid) => liveInspection(cid),
    });
    expect(rep.trigger).toBe('WATCH_TIMEOUT');
  });

  // ── PM-LIVE-LINTER (wave 93): skip-cap clock slide at live relay cadence ─────
  //
  // Residual root cause after wave 91: the starvation skip cap was anchored to
  // the handoff FILE's `updatedAtMs`, but the live relay rewrites the file every
  // ~1.3 min (median linter inter-arrival) and re-extends every re-skipped
  // `skipped-low-edge` entry to now+30min on each write. The file anchor slides
  // forward with every rewrite, so the effective cap (`updatedAtMs+10min`) is
  // always ~9 min in the future at read time — the blanket NEVER drains at the
  // real cadence. Wave-93 repro: a skip written at T was still active at T+11min
  // after 8 re-skips at 1.3min cadence (streak climbed to 29, L4 fired every
  // cycle). Fix: anchor the cap to each entry's OWN first-write clock
  // (`writtenAtMs`), stamped once and never slid by re-skips, so every cooldown
  // drains exactly STARVATION_SKIP_CAP_MINUTES after its first write.

  it('re-skip at live relay cadence does not slide the starvation cap clock (wave 93 PM-LIVE-LINTER replay)', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    // Streak reaches the L4 threshold -> starvation active for the reader cap.
    writeStreakHandoff(handoffFile, L4_ZERO_STREAK_THRESHOLD, now);

    // First skip at `now+60s`: the entry's first-write clock is stamped here.
    const firstSkipAt = now + 60_000;
    const skipWrite = (atMs: number) =>
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: 'Skipped the daily candidate on low edge',
          tradesEnteredLastTurn: 0,
          skipMarketIds: ['0xlive-starve-daily'],
          skipReason: 'skipped-low-edge',
          skipTtlMin: 30,
          firstSafeStep: 'Keep watching',
        },
        handoffFile,
        atMs,
      );
    skipWrite(firstSkipAt);

    // Live relay cadence: quiet cycles rewrite the handoff every ~1.3 min and
    // re-skip the SAME market. The on-disk TTL re-extends each time, but the
    // first-write clock must NOT slide. The 8th re-skip lands at +10.67min —
    // AFTER the +10min drain point — which is the case that re-introduced
    // sliding under a drain-aware reset; preserve-forever keeps it drained.
    const cadenceMs = 80_000; // 1.33 min ≈ live linter median inter-arrival
    for (let c = 1; c <= 8; c += 1) {
      skipWrite(firstSkipAt + c * cadenceMs);
    }

    // Raw contract: full 30-min TTL re-extended to the LAST re-skip, but the
    // first-write clock is pinned to the original skip time and the file anchor
    // has slid ~10.7 min past it (the wave-91 cap would key off this slid value).
    const lastRewriteAt = firstSkipAt + 8 * cadenceMs;
    const raw = JSON.parse(fs.readFileSync(handoffFile, 'utf8')) as {
      skipMarkets: Record<string, { expiresAt: number; writtenAtMs?: number; reason: string }>;
      updatedAtMs: number;
    };
    expect(raw.skipMarkets['0xlive-starve-daily'].expiresAt).toBe(lastRewriteAt + 30 * 60_000);
    expect(raw.skipMarkets['0xlive-starve-daily'].writtenAtMs).toBe(firstSkipAt);
    expect(raw.updatedAtMs).toBe(lastRewriteAt);

    // Reader caps to the ENTRY's first-write clock: drained 11 min after the
    // first skip (cap = firstSkipAt + 10min), even though the file was rewritten
    // only 0.33 min ago. Under the wave-91 file-anchored cap this read would
    // still show the skip active (file cap = lastRewriteAt + 10min = +20.67min),
    // which is exactly the regression this test pins.
    const readAt = firstSkipAt + 11 * 60_000;
    const drained = readPolySessionHandoff(handoffFile, readAt);
    expect(drained.skipMarkets['0xlive-starve-daily']).toBeUndefined();

    // And the watch loop wakes on the daily-resolving market: candidates flow
    // again instead of being blanketed out (the wave-90 relaxation is no longer
    // neutralized by a permanently-active skip map).
    const rep = await runRealtimeWatchSensor(store, {
      timeoutSec: 5,
      topK: 1,
      enableNews: false,
      noWs: true,
      now: readAt,
      handoffPath: handoffFile,
      resolutionFetcher: async () => null,
      marketFetcher: async () => liveStarvationFixture(),
      inspectFn: async (cid) => liveInspection(cid),
    });
    expect(rep.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    expect(rep.focusMarkets.map((f) => f.conditionId)).toContain('0xlive-starve-daily');
  });

  it('legacy skip entry without writtenAtMs fails open to the file anchor (wave 93 backward compat)', () => {
    // Pre-wave-93 handoff files carry skip entries with NO `writtenAtMs` field.
    // The reader must preserve the pre-wave-93 behavior for them: cap anchored
    // to the FILE's `updatedAtMs` (fail-open), never crash or drain early.
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    writeStreakHandoff(handoffFile, L4_ZERO_STREAK_THRESHOLD, now);
    const fileWriteAt = now + (L4_ZERO_STREAK_THRESHOLD - 1) * 60_000;
    const raw = JSON.parse(fs.readFileSync(handoffFile, 'utf8')) as {
      skipMarkets?: Record<string, unknown>;
    };
    raw.skipMarkets = {
      '0xlegacy-entry': { expiresAt: fileWriteAt + 30 * 60_000, reason: 'skipped-low-edge' },
    };
    fs.writeFileSync(handoffFile, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

    // File-anchored cap: effective expiry = fileWriteAt + 10min (pre-wave-93).
    const capped = readPolySessionHandoff(handoffFile, fileWriteAt + 5 * 60_000);
    expect(capped.skipMarkets['0xlegacy-entry']?.expiresAt).toBe(fileWriteAt + 10 * 60_000);
    // Drains at the file anchor + cap window, exactly as before wave 93.
    const drained = readPolySessionHandoff(handoffFile, fileWriteAt + 11 * 60_000);
    expect(drained.skipMarkets['0xlegacy-entry']).toBeUndefined();
  });

  it('Gamma universe fetch floor drops 8k->2.5k only under starvation (fetch-level pin)', async () => {
    // Pins the engine-universe ternary that marketFetcher-injection tests bypass:
    // with NO marketFetcher, refreshMarketUniverse must call fetchLiquidBinaryMarkets
    // with the relaxed 2.5k floors under starvation and the strict 8k/4k floors otherwise.
    const gammaRaw = {
      conditionId: '0xgamma-floor-3k',
      question: 'Will the S&P 500 close green today?',
      description: 'Resolves Yes per the official daily close.',
      outcomes: '["Yes", "No"]',
      outcomePrices: '["0.5", "0.5"]',
      volume24hr: 3_000,
      liquidity: 3_000,
      spread: 0.02,
      endDate: new Date(now + 36 * 3_600_000).toISOString(),
      clobTokenIds: '["tok-gf-y", "tok-gf-n"]',
      bestBid: 0.49,
      bestAsk: 0.51,
    };
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => [gammaRaw],
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const refreshOf = (streamer: PolyRealtimeStreamer) =>
      (streamer as unknown as { refreshMarketUniverse(now: number): Promise<void> })
        .refreshMarketUniverse.bind(streamer);
    const trackedOf = (streamer: PolyRealtimeStreamer) =>
      (streamer as unknown as { marketsByCondition: Map<string, unknown> }).marketsByCondition;

    // Starvation active (streak 20): the 2.5k fetch floor admits the 3k market.
    const starveHandoff = path.join(tmpDir, 'starve-floor.json');
    for (let i = 0; i < L4_ZERO_STREAK_THRESHOLD; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        starveHandoff,
        now + i * 60_000,
      );
    }
    const starved = new PolyRealtimeStreamer(store, { silentLogs: true, handoffPath: starveHandoff });
    await refreshOf(starved)(now);
    expect(trackedOf(starved).has('0xgamma-floor-3k')).toBe(true);
    starved.stop();

    // No handoff file (streak 0): the strict 8k floor rejects the same 3k market.
    const strict = new PolyRealtimeStreamer(store, {
      silentLogs: true,
      handoffPath: path.join(tmpDir, 'strict-floor.json'),
    });
    await refreshOf(strict)(now);
    expect(trackedOf(strict).has('0xgamma-floor-3k')).toBe(false);
    strict.stop();

    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);
  });

  // ── PM-LIVE-LINTER (wave 107): universe-cap starvation priority ──────────────
  //
  // Residual root cause after waves 90/91/93: `refreshMarketUniverse` sorts the
  // tracked universe by RAW `volume24hr` and slices to `maxMarkets` (default
  // 60/80). Under an active starvation streak the relaxed 2.5k discovery floor
  // admits many low-volume daily-resolving (24h..72h) markets, but they sort
  // BELOW the high-volume non-daily markets, so the `maxMarkets` cap evicts
  // exactly the daily-resolving candidates the starvation relaxation was meant
  // to surface — the wave-90 relaxation is neutralized at the universe-cap stage
  // and the zero-trade streak keeps climbing (49 L4_ZERO_STREAK hits / 24h).
  // Fix: under starvation the universe sort prioritizes daily-resolving markets
  // so they survive the cap. Discovery-side only — entry-gate edge floors, UMA
  // traps and `poly-risk-guard.cjs` are untouched; non-starvation sort is
  // byte-identical to the prior raw-volume order.

  it('isDailyResolvingMarket flags the 24h..72h band and fails closed on missing/junk dates', () => {
    const base = Date.UTC(2026, 11, 11, 10, 0, 0);
    expect(isDailyResolvingMarket(new Date(base + 24 * 3_600_000).toISOString(), base)).toBe(true);
    expect(isDailyResolvingMarket(new Date(base + 48 * 3_600_000).toISOString(), base)).toBe(true);
    expect(isDailyResolvingMarket(new Date(base + 72 * 3_600_000).toISOString(), base)).toBe(true);
    // Boundaries: just outside the band are NOT daily-resolving.
    expect(isDailyResolvingMarket(new Date(base + 23 * 3_600_000).toISOString(), base)).toBe(false);
    expect(isDailyResolvingMarket(new Date(base + 73 * 3_600_000).toISOString(), base)).toBe(false);
    expect(isDailyResolvingMarket(new Date(base + 6 * 3_600_000).toISOString(), base)).toBe(false);
    // Fail-closed on missing / unparseable dates.
    expect(isDailyResolvingMarket(null, base)).toBe(false);
    expect(isDailyResolvingMarket('not-a-date', base)).toBe(false);
  });

  it('compareUniverseStarvationPriority is byte-identical to raw-volume sort when starvation is off', () => {
    const base = Date.UTC(2026, 11, 11, 10, 0, 0);
    const daily = { volume24hr: 3_000, endDateIso: new Date(base + 36 * 3_600_000).toISOString() };
    const big = { volume24hr: 500_000, endDateIso: new Date(base + 200 * 3_600_000).toISOString() };
    // Non-starvation: pure volume order, daily market stays BELOW the big market.
    expect(compareUniverseStarvationPriority(daily, big, base, false)).toBeGreaterThan(0);
    expect(compareUniverseStarvationPriority(big, daily, base, false)).toBeLessThan(0);
    // Equal volume -> 0 (stable tie).
    const a = { volume24hr: 9_000, endDateIso: null };
    const b = { volume24hr: 9_000, endDateIso: new Date(base + 36 * 3_600_000).toISOString() };
    expect(compareUniverseStarvationPriority(a, b, base, false)).toBe(0);
  });

  it('compareUniverseStarvationPriority floats daily-resolving markets above high-volume non-daily under starvation', () => {
    const base = Date.UTC(2026, 11, 11, 10, 0, 0);
    const daily = { volume24hr: 3_000, endDateIso: new Date(base + 36 * 3_600_000).toISOString() };
    const big = { volume24hr: 500_000, endDateIso: new Date(base + 200 * 3_600_000).toISOString() };
    // Starvation: the 3k daily market sorts ABOVE the 500k non-daily market.
    expect(compareUniverseStarvationPriority(daily, big, base, true)).toBeLessThan(0);
    expect(compareUniverseStarvationPriority(big, daily, base, true)).toBeGreaterThan(0);
    // Two daily markets keep their relative volume order.
    const dailyHi = { volume24hr: 9_000, endDateIso: new Date(base + 30 * 3_600_000).toISOString() };
    const dailyLo = { volume24hr: 3_000, endDateIso: new Date(base + 60 * 3_600_000).toISOString() };
    expect(compareUniverseStarvationPriority(dailyHi, dailyLo, base, true)).toBeLessThan(0);
    // Two non-daily markets keep their relative volume order.
    const nonDailyHi = { volume24hr: 500_000, endDateIso: new Date(base + 200 * 3_600_000).toISOString() };
    const nonDailyLo = { volume24hr: 100_000, endDateIso: new Date(base + 300 * 3_600_000).toISOString() };
    expect(compareUniverseStarvationPriority(nonDailyHi, nonDailyLo, base, true)).toBeLessThan(0);
  });

  it('universe cap keeps a low-volume daily-resolving market under starvation but evicts it when starvation is off (wave 107 PM-LIVE-LINTER replay)', async () => {
    // Build a universe where the daily-resolving 3k market would be evicted by
    // the maxMarkets cap under a raw-volume sort (many high-volume non-daily
    // markets ahead of it). Under starvation the daily market must survive.
    const mkGamma = (cid: string, vol: number, hoursToExpiry: number): GammaBinaryMarket => ({
      conditionId: cid,
      question: `Will ${cid} resolve by the official source?`,
      description: 'Resolves Yes per the official published source at expiry.',
      yesPrice: 0.5,
      noPrice: 0.5,
      volume24hr: vol,
      liquidity: Math.max(2_500, vol * 0.8),
      endDateIso: new Date(now + hoursToExpiry * 3_600_000).toISOString(),
      bestBid: 0.49,
      bestAsk: 0.51,
      yesTokenId: `tok-${cid}-y`,
      noTokenId: `tok-${cid}-n`,
    });
    // 5 high-volume non-daily markets + 1 low-volume daily-resolving market.
    const universe: GammaBinaryMarket[] = [
      mkGamma('0xcap-nondaily-1', 500_000, 200),
      mkGamma('0xcap-nondaily-2', 400_000, 220),
      mkGamma('0xcap-nondaily-3', 300_000, 240),
      mkGamma('0xcap-nondaily-4', 200_000, 260),
      mkGamma('0xcap-nondaily-5', 100_000, 280),
      mkGamma('0xcap-daily-3k', 3_000, 36),
    ];

    const refreshOf = (streamer: PolyRealtimeStreamer) =>
      (streamer as unknown as { refreshMarketUniverse(now: number): Promise<void> })
        .refreshMarketUniverse.bind(streamer);
    const trackedOf = (streamer: PolyRealtimeStreamer) =>
      (streamer as unknown as { marketsByCondition: Map<string, unknown> }).marketsByCondition;

    // Starvation active (streak 20) + maxMarkets=5: the daily 3k market is
    // prioritized above the 5 non-daily markets, so it survives the cap.
    const starveHandoff = path.join(tmpDir, 'cap-starve.json');
    for (let i = 0; i < L4_ZERO_STREAK_THRESHOLD; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        starveHandoff,
        now + i * 60_000,
      );
    }
    const starved = new PolyRealtimeStreamer(store, {
      silentLogs: true,
      handoffPath: starveHandoff,
      maxMarkets: 5,
      marketFetcher: async () => universe,
    });
    await refreshOf(starved)(now);
    expect(trackedOf(starved).has('0xcap-daily-3k')).toBe(true);
    starved.stop();

    // No handoff file (streak 0) + maxMarkets=5: raw-volume sort evicts the 3k
    // daily market (5 higher-volume non-daily markets fill the cap first).
    const strict = new PolyRealtimeStreamer(store, {
      silentLogs: true,
      handoffPath: path.join(tmpDir, 'cap-strict.json'),
      maxMarkets: 5,
      marketFetcher: async () => universe,
    });
    await refreshOf(strict)(now);
    expect(trackedOf(strict).has('0xcap-daily-3k')).toBe(false);
    strict.stop();
  });

  // ── PM-LIVE-LINTER (wave 108): watch-window ranking starvation priority ─────
  //
  // Root cause of the residual L4_ZERO_STREAK hits after waves 90/91/93/107:
  // `scoreTrackedCatalyst` is volume-dominated (log10(volume24hr) x 0.5) and
  // BOTH the uncalibrated-catalyst trigger sort and `rankWatchMarkets`' final
  // tier ordered candidates purely by it. A low-volume daily-resolving
  // (24h..72h) market that survived the wave-107 universe cap still ranked
  // BELOW every high-volume non-daily market, so the topK focus pick and the
  // uncalibrated trigger never surfaced it -> no fair value -> Bot 1 never
  // fired on it -> the streak climbed past 20 -> L4 fired. Fix:
  // `compareWatchStarvationPriority` puts daily-resolving markets first within
  // the catalyst tier while starvation is active. Discovery-side only —
  // entry-gate edge floors, UMA traps, longshot guards and
  // `poly-risk-guard.cjs` invariants are untouched.

  const mkTracked = (cid: string, vol: number, hoursToExpiry: number, theme = 'us-fiscal'): TrackedMarket => ({
    conditionId: cid,
    question: `Will ${cid} resolve by the official source?`,
    description: 'Resolves Yes per the official published source at expiry.',
    endDateIso: new Date(now + hoursToExpiry * 3_600_000).toISOString(),
    yesTokenId: `tok-${cid}-y`,
    noTokenId: `tok-${cid}-n`,
    theme,
    volume24hr: vol,
    liquidity: Math.max(2_500, vol * 0.8),
    yesBestBid: 0.49,
    yesBestAsk: 0.51,
    noBestBid: 0.49,
    noBestAsk: 0.51,
    lastMid: 0.5,
    lastUpdateAt: now,
    midHistory: [{ ts: now, mid: 0.5 }],
    barrierSpec: null,
    headlines: [],
  });

  it('compareWatchStarvationPriority is byte-identical to the score sort when starvation is off and daily-first when on', () => {
    const daily = { catalystScore: 1.0, endDateIso: new Date(now + 36 * 3_600_000).toISOString() };
    const bigNondaily = { catalystScore: 5.0, endDateIso: new Date(now + 120 * 3_600_000).toISOString() };

    // Starvation off: pure catalyst-score order (byte-identical to the prior sort).
    expect(compareWatchStarvationPriority(bigNondaily, daily, now, false)).toBeLessThan(0);
    expect(compareWatchStarvationPriority(daily, bigNondaily, now, false)).toBeGreaterThan(0);
    expect(compareWatchStarvationPriority(daily, { ...daily }, now, false)).toBe(0);

    // Starvation on: the daily-resolving market ranks first regardless of score.
    expect(compareWatchStarvationPriority(bigNondaily, daily, now, true)).toBeGreaterThan(0);
    expect(compareWatchStarvationPriority(daily, bigNondaily, now, true)).toBeLessThan(0);

    // Within the same daily class the score-descending order is preserved.
    const dailyHi = { catalystScore: 2.0, endDateIso: daily.endDateIso };
    const dailyLo = { catalystScore: 1.0, endDateIso: daily.endDateIso };
    expect(compareWatchStarvationPriority(dailyLo, dailyHi, now, true)).toBeGreaterThan(0);
    // Equal daily scores tie at 0 under starvation too (completes the matrix).
    expect(compareWatchStarvationPriority(daily, { ...daily }, now, true)).toBe(0);
    // Non-finite scores clamp to 0 instead of poisoning the sort with NaN.
    expect(
      compareWatchStarvationPriority({ catalystScore: Number.NaN, endDateIso: daily.endDateIso }, daily, now, true),
    ).toBeGreaterThan(0);
    expect(compareWatchStarvationPriority({ catalystScore: Number.NaN, endDateIso: null }, { catalystScore: 0, endDateIso: null }, now, false)).toBe(0);

    // Fails closed: missing/unparseable endDateIso is NOT daily-resolving.
    const junk = { catalystScore: 1.0, endDateIso: 'not-a-date' };
    expect(compareWatchStarvationPriority(junk, daily, now, true)).toBeGreaterThan(0);
    expect(
      compareWatchStarvationPriority({ catalystScore: 1.0, endDateIso: null }, daily, now, true),
    ).toBeGreaterThan(0);
  });

  it('rankWatchMarkets surfaces a low-volume daily-resolving market under starvation but keeps the volume order when off (wave 108 replay)', () => {
    const bigNondaily = mkTracked('0xw108-nondaily', 500_000, 120);
    const smallDaily = mkTracked('0xw108-daily', 3_000, 36, 'central-banks');
    const fairValues = new Map<string, never>();

    // Starvation active: the 3k daily-resolving market outranks the 500k
    // non-daily market in the catalyst tier (both uncalibrated, both uncapped).
    const starved = rankWatchMarkets([bigNondaily, smallDaily], [], new Set(), fairValues, true, now);
    expect(starved[0].conditionId).toBe('0xw108-daily');
    expect(starved[1].conditionId).toBe('0xw108-nondaily');

    // Default (starvation off): byte-identical to the prior volume-dominated order.
    const strict = rankWatchMarkets([bigNondaily, smallDaily], [], new Set(), fairValues);
    expect(strict[0].conditionId).toBe('0xw108-nondaily');
    const legacy = rankWatchMarkets([bigNondaily, smallDaily], [], new Set(), fairValues, false, now);
    expect(legacy[0].conditionId).toBe('0xw108-nondaily');

    // Triggered markets keep the trigger-first tier even under starvation.
    const triggered = rankWatchMarkets([bigNondaily, smallDaily], ['0xw108-nondaily'], new Set(), fairValues, true, now);
    expect(triggered[0].conditionId).toBe('0xw108-nondaily');
  });

  it('live watch loop focuses the daily-resolving market over a high-volume non-daily market under starvation (wave 108 PM-LIVE-LINTER replay)', async () => {
    const handoffFile = path.join(tmpDir, 'poly-next-input.json');
    for (let i = 0; i < L4_ZERO_STREAK_THRESHOLD; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        handoffFile,
        now + i * 60_000,
      );
    }
    expect(readPolySessionHandoff(handoffFile, now).consecutiveZeroTradeTurns).toBe(
      L4_ZERO_STREAK_THRESHOLD,
    );

    const w108Fixture = (): GammaBinaryMarket[] => [
      {
        // High-volume non-daily (120h): passes the strict 10k gate and would
        // dominate the volume-driven catalyst score pre-wave-108.
        conditionId: '0xlive-w108-nondaily',
        question: 'Will the Fed signal a rate cut this week?',
        description: 'Resolves Yes per the official FOMC statement published after the meeting concludes.',
        yesPrice: 0.5,
        noPrice: 0.5,
        volume24hr: 500_000,
        liquidity: 400_000,
        endDateIso: new Date(now + 120 * 3_600_000).toISOString(),
        bestBid: 0.49,
        bestAsk: 0.51,
        yesTokenId: 'tok-w108-n-y',
        noTokenId: 'tok-w108-n-n',
      },
      {
        // Low-volume daily-resolving (36h): passes the relaxed 2.5k calibration
        // floor under starvation. Question must NOT parse as a crypto barrier.
        conditionId: '0xlive-w108-daily',
        question: 'Will the S&P 500 close green today?',
        description: 'Resolves Yes per the official daily close price published by major exchanges at 23:59 UTC.',
        yesPrice: 0.5,
        noPrice: 0.5,
        volume24hr: 3_000,
        liquidity: 3_000,
        endDateIso: new Date(now + 36 * 3_600_000).toISOString(),
        bestBid: 0.49,
        bestAsk: 0.51,
        yesTokenId: 'tok-w108-d-y',
        noTokenId: 'tok-w108-d-n',
      },
    ];

    const runWindow = (hPath: string) =>
      runRealtimeWatchSensor(store, {
        timeoutSec: 5,
        topK: 1,
        enableNews: false,
        noWs: true,
        now,
        handoffPath: hPath,
        resolutionFetcher: async () => null,
        marketFetcher: async () => w108Fixture(),
        inspectFn: async (cid) => liveInspection(cid),
      });

    // Starvation active (streak 20): the uncalibrated trigger and the topK
    // focus pick both surface the 3k daily-resolving market first.
    const starved = await runWindow(handoffFile);
    expect(starved.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    expect(starved.focusMarkets[0]?.conditionId).toBe('0xlive-w108-daily');

    // No handoff file (streak 0): the 3k daily market fails the strict 10k
    // calibration gate, so the trigger fires on the high-volume non-daily
    // market — the wave-108 priority never engages without starvation.
    const strict = await runWindow(path.join(tmpDir, 'w108-strict.json'));
    expect(strict.trigger).toBe('UNCALIBRATED_OR_NEWS_CATALYST');
    expect(strict.focusMarkets[0]?.conditionId).toBe('0xlive-w108-nondaily');
  });
});

// ─── PM-LIVE-LINTER (wave 109): skipped-low-edge drain-cap latch ─────────────
//
// Root cause of the residual L4_ZERO_STREAK hits after waves 90/91/93/107/108.
// The wave-91 drain cap is gated on the INSTANTANEOUS streak
// (`resolveStarvationMode(streak) >= 20`) with ZERO hysteresis, so the relief
// chatters OFF the moment a single trade lands. The live handoff proves the
// oscillation: all 55 of its skip entries carry `reason: 'skipped-low-edge'` —
// exactly the reason the cap drains — while the streak sits at 16, just UNDER
// the threshold of 20. With the cap disengaged those skips keep their full
// 30-minute TTL, the blanket re-blocks the whole candidate pool, no entry can
// fire, and the streak climbs back past 20. The relief was gated on the very
// signal it exists to cure. Fix: the writer latches the relief for one
// STARVATION_SKIP_CAP_MINUTES window past the last streak-active write, so a
// recovered desk keeps its candidates flowing instead of re-blanketing itself.
// Strictly a relief EXTENSION — no edge floor, UMA trap or longshot guard is
// touched, and risk-based skips keep their full TTL either way.

describe('PM-LIVE-LINTER wave 109: skipped-low-edge drain-cap latch', () => {
  let tmpDir: string;
  const now = Date.parse('2026-12-13T09:00:00.000Z');

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-w109-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const CAP_MS = STARVATION_SKIP_CAP_MINUTES * 60_000;

  /** Drive the streak to `target` consecutive zero-trade turns, one write per minute. */
  const driveStreak = (file: string, target: number): void => {
    for (let i = 0; i < target; i += 1) {
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          firstSafeStep: 'Keep watching',
        },
        file,
        now + i * 60_000,
      );
    }
  };

  it('resolveSkipReliefActive latches only while the stamped window is open', () => {
    // Active streak short-circuits to true regardless of the latch.
    expect(resolveSkipReliefActive(true, undefined, now)).toBe(true);
    expect(resolveSkipReliefActive(true, now - 10 * CAP_MS, now)).toBe(true);
    // No latch at all -> pre-wave-109 behavior (gate is the streak alone).
    expect(resolveSkipReliefActive(false, undefined, now)).toBe(false);
    // Latch open -> relief stays engaged past the streak reset.
    expect(resolveSkipReliefActive(false, now + 1, now)).toBe(true);
    // Latch exactly at `now` is expired (strictly-greater boundary).
    expect(resolveSkipReliefActive(false, now, now)).toBe(false);
    expect(resolveSkipReliefActive(false, now - 1, now)).toBe(false);
    // EVERGREEN-INVARIANT: non-finite latches fail closed to "not latched".
    expect(resolveSkipReliefActive(false, Number.NaN, now)).toBe(false);
    expect(resolveSkipReliefActive(false, Number.POSITIVE_INFINITY, now)).toBe(false);
    expect(resolveSkipReliefActive(false, Number.NEGATIVE_INFINITY, now)).toBe(false);
  });

  it('writer stamps the latch on every streak-active write and carries it forward', () => {
    const file = path.join(tmpDir, 'latch.json');
    driveStreak(file, L4_ZERO_STREAK_THRESHOLD);

    // Last streak-active write landed at now + (threshold-1) min, so the latch
    // covers one full cap-window past it.
    const starved = readPolySessionHandoff(file, now);
    expect(starved.consecutiveZeroTradeTurns).toBe(L4_ZERO_STREAK_THRESHOLD);
    expect(starved.skipReliefUntilMs).toBe(now + (L4_ZERO_STREAK_THRESHOLD - 1) * 60_000 + CAP_MS);

    // A quiet write BELOW the threshold must NOT extend the latch — it carries
    // the prior window forward unchanged (no sliding-clock regression).
    const quiet = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Quiet turn, streak reset by a trade',
        tradesEnteredLastTurn: 1,
        firstSafeStep: 'Keep watching',
      },
      file,
      now + L4_ZERO_STREAK_THRESHOLD * 60_000,
    );
    expect(quiet.consecutiveZeroTradeTurns).toBe(0);
    expect(quiet.skipReliefUntilMs).toBe(now + (L4_ZERO_STREAK_THRESHOLD - 1) * 60_000 + CAP_MS);
  });

  it('drain cap survives the first trade after a starvation run (wave 109 oscillation replay)', () => {
    const file = path.join(tmpDir, 'oscillation.json');
    driveStreak(file, L4_ZERO_STREAK_THRESHOLD);

    // A `skipped-low-edge` cooldown written one minute past the streak run, at
    // the live 30-minute TTL.
    const skipAt = now + L4_ZERO_STREAK_THRESHOLD * 60_000;
    const cid = '0xlive-w109-daily';
    writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Skipped the daily candidate on low edge',
        tradesEnteredLastTurn: 0,
        skipMarketIds: [cid],
        skipReason: 'skipped-low-edge',
        skipTtlMin: 30,
        firstSafeStep: 'Keep watching',
      },
      file,
      skipAt,
    );
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      skipMarkets: Record<string, { expiresAt: number; reason: string }>;
    };
    expect(raw.skipMarkets[cid].expiresAt).toBe(skipAt + 30 * 60_000);

    // THE REGRESSION: a single trade lands, resetting the streak to 0. Pre-wave-
    // 109 the cap would switch OFF here and the skip would snap back to its raw
    // 30-minute TTL, re-blanketing the candidate pool. The latch keeps it capped.
    const tradedAt = skipAt + 60_000;
    const traded = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Entered the daily candidate',
        tradesEnteredLastTurn: 1,
        firstSafeStep: 'Keep watching',
      },
      file,
      tradedAt,
    );
    expect(traded.consecutiveZeroTradeTurns).toBe(0);

    // 4 minutes after the trade the streak is still 0, but the latch is open:
    // the skip is capped to writtenAt + 10min, NOT the raw 30min expiry.
    const capped = readPolySessionHandoff(file, tradedAt + 4 * 60_000);
    expect(capped.consecutiveZeroTradeTurns).toBe(0);
    expect(capped.skipMarkets[cid]?.expiresAt).toBe(skipAt + CAP_MS);
    expect(capped.skipMarkets[cid]?.expiresAt).toBeLessThan(raw.skipMarkets[cid].expiresAt);

    // Once the latch window closes the cap disengages and the raw TTL applies
    // again — the relief is a bounded extension, never a permanent override.
    // This skip write is itself streak-active (streak 21 >= 20) so it re-stamped
    // the latch to skipAt + CAP_MS; reading exactly at that boundary releases.
    const released = readPolySessionHandoff(file, skipAt + 10 * 60_000);
    expect(released.skipMarkets[cid]?.expiresAt).toBe(raw.skipMarkets[cid].expiresAt);
  });

  it('drained low-edge skips do not resurrect when the latch closes (review M1)', () => {
    const file = path.join(tmpDir, 'resurrect.json');
    const drained = '0xlive-w109-drained';
    const risk = '0xlive-w109-risk';
    // The blanket must be written EARLIER in the streak than its last write, or
    // the drain time (writtenAt + CAP) and the latch expiry (last streak-active
    // write + CAP) coincide and there is no window to observe. Here the blanket
    // lands at streak 20 (now+19min) while the streak keeps running to 25
    // (now+24min), so the latch stays open until now+34min — five minutes past
    // the entry's now+29min drain.
    const blanketAt = now + 19 * 60_000;
    for (let i = 0; i < 25; i += 1) {
      const at = now + i * 60_000;
      const isBlanket = at === blanketAt;
      writePolySessionHandoff(
        {
          lastMode: 'watch',
          lastSummary: `Zero-trade turn ${i + 1}`,
          tradesEnteredLastTurn: 0,
          ...(isBlanket ? { skipMarketIds: [drained, risk], skipTtlMin: 30 } : {}),
          skipReason: isBlanket ? 'skipped-low-edge' : undefined,
          firstSafeStep: 'Keep watching',
        },
        file,
        at,
      );
    }
    // Re-tag the risk entry so it keeps a full TTL through the prune.
    const seeded = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      skipMarkets: Record<string, { reason: string; writtenAtMs: number }>;
    };
    seeded.skipMarkets[risk] = { ...seeded.skipMarkets[drained], reason: 'skipped-uma-trap' };
    fs.writeFileSync(file, `${JSON.stringify(seeded, null, 2)}\n`, 'utf8');

    // A trade lands 1 minute after the entry drained. The latch is still open
    // (until now+34min), so the writer must NOT carry the drained entry forward
    // — otherwise it resurrects at its raw 30-minute TTL the instant the latch
    // closes and re-blocks the pool a second time per oscillation cycle.
    const afterDrain = blanketAt + 11 * 60_000;
    const written = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Entered a trade after the blanket drained',
        tradesEnteredLastTurn: 1,
        firstSafeStep: 'Keep watching',
      },
      file,
      afterDrain,
    );
    expect(written.skipMarkets[drained]).toBeUndefined();
    // The risk-based skip survives the prune untouched.
    expect(written.skipMarkets[risk]?.reason).toBe('skipped-uma-trap');
    expect(written.skipMarkets[risk]?.expiresAt).toBe(blanketAt + 30 * 60_000);

    // And it stays gone well past the latch window — no resurrection.
    const late = readPolySessionHandoff(file, afterDrain + 30 * 60_000);
    expect(late.skipMarkets[drained]).toBeUndefined();

    // A non-relieved desk never prunes: with no streak and no latch the drained
    // low-edge entry keeps its raw on-disk TTL (pre-wave-109 contract).
    const legacyFile = path.join(tmpDir, 'resurrect-legacy.json');
    fs.writeFileSync(
      legacyFile,
      `${JSON.stringify({
        updatedAt: new Date(blanketAt).toISOString(),
        updatedAtMs: blanketAt,
        sessionSeq: 4,
        lastMode: 'watch',
        lastSummary: 'Quiet desk, no streak',
        tradesEnteredLastTurn: 0,
        consecutiveZeroTradeTurns: 2,
        recommendedNextMode: 'watch',
        watchPositions: [],
        skipMarkets: {
          [drained]: {
            expiresAt: blanketAt + 30 * 60_000,
            writtenAtMs: blanketAt,
            reason: 'skipped-low-edge',
          },
        },
        firstSafeStep: 'Keep watching',
      })}\n`,
      'utf8',
    );
    const kept = writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'Quiet turn on a non-starved desk',
        tradesEnteredLastTurn: 0,
        firstSafeStep: 'Keep watching',
      },
      legacyFile,
      afterDrain,
    );
    expect(kept.skipMarkets[drained]?.expiresAt).toBe(blanketAt + 30 * 60_000);
  });

  it('latched relief never shortens a risk-based skip', () => {
    const file = path.join(tmpDir, 'risk-skip.json');
    driveStreak(file, L4_ZERO_STREAK_THRESHOLD);
    const skipAt = now + L4_ZERO_STREAK_THRESHOLD * 60_000;
    const cid = '0xlive-w109-uma';
    writePolySessionHandoff(
      {
        lastMode: 'watch',
        lastSummary: 'UMA trap veto',
        tradesEnteredLastTurn: 0,
        skipMarketIds: [cid],
        skipReason: 'skipped-uma-trap',
        skipTtlMin: 30,
        firstSafeStep: 'Keep watching',
      },
      file,
      skipAt,
    );
    // Streak is active AND the latch is open — a risk skip keeps its full TTL.
    const read = readPolySessionHandoff(file, skipAt + 60_000);
    expect(read.skipMarkets[cid]?.expiresAt).toBe(skipAt + 30 * 60_000);
  });

  it('legacy handoff without a latch keeps byte-identical pre-wave-109 behavior', () => {
    const file = path.join(tmpDir, 'legacy.json');
    const skipAt = now;
    const cid = '0xlive-w109-legacy';
    fs.writeFileSync(
      file,
      `${JSON.stringify(
        {
          updatedAt: new Date(skipAt).toISOString(),
          updatedAtMs: skipAt,
          sessionSeq: 7,
          lastMode: 'watch',
          lastSummary: 'Legacy handoff written before the wave-109 latch existed',
          tradesEnteredLastTurn: 0,
          consecutiveZeroTradeTurns: 3,
          recommendedNextMode: 'watch',
          watchPositions: [],
          skipMarkets: {
            [cid]: { expiresAt: skipAt + 30 * 60_000, reason: 'skipped-low-edge' },
          },
          firstSafeStep: 'Keep watching',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    // Streak 3 < 20 and no latch: the raw TTL is untouched.
    const read = readPolySessionHandoff(file, skipAt + 60_000);
    expect(read.skipReliefUntilMs).toBeUndefined();
    expect(read.skipMarkets[cid]?.expiresAt).toBe(skipAt + 30 * 60_000);

    // A non-finite latch on disk fails closed the same way.
    const poison = path.join(tmpDir, 'legacy-nan.json');
    fs.writeFileSync(
      poison,
      `${JSON.stringify({
        updatedAt: new Date(skipAt).toISOString(),
        updatedAtMs: skipAt,
        sessionSeq: 7,
        lastMode: 'watch',
        lastSummary: 'Legacy handoff with a corrupt latch',
        tradesEnteredLastTurn: 0,
        consecutiveZeroTradeTurns: 3,
        skipReliefUntilMs: Number.NaN,
        recommendedNextMode: 'watch',
        watchPositions: [],
        skipMarkets: {
          [cid]: { expiresAt: skipAt + 30 * 60_000, reason: 'skipped-low-edge' },
        },
        firstSafeStep: 'Keep watching',
      })}\n`,
      'utf8',
    );
    const poisoned = readPolySessionHandoff(poison, skipAt + 60_000);
    expect(poisoned.skipReliefUntilMs).toBeUndefined();
    expect(poisoned.skipMarkets[cid]?.expiresAt).toBe(skipAt + 30 * 60_000);
  });
});
