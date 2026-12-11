import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { runWesternAlphaScan, type RawGammaEvent } from '../poly-western-alpha';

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
});
