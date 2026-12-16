import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiCostLedger,
  AtomicJsonStore,
  evaluateCausalTripwireLadder,
  evaluateFailClosedGate,
  ticksToUsd,
  TRIPWIRE_PRIORITY_ORDER,
  USD_TICKS_PER_DOLLAR,
  type GateRule,
  type TripwireRule,
} from '../index';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'guard-core-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('evaluateFailClosedGate', () => {
  interface SampleInput {
    liquidityUsd?: number | null;
    tokenSymbol?: string | null;
    devHoldPct?: number;
    brokenGetter?: () => number;
  }

  it('passes when all rules extract valid values and evaluate true', () => {
    const rules: GateRule<SampleInput>[] = [
      {
        id: 'min-liq',
        description: 'Minimum liquidity >= 30k',
        extractValue: (i) => i.liquidityUsd,
        evaluate: (i) => ({
          pass: (i.liquidityUsd ?? 0) >= 30_000,
          detail: `liq=${i.liquidityUsd}`,
        }),
      },
      {
        id: 'max-dev',
        description: 'Dev hold <= 5%',
        extractValue: (i) => i.devHoldPct,
        evaluate: (i) => (i.devHoldPct ?? 100) <= 5,
      },
    ];

    const res = evaluateFailClosedGate(
      { liquidityUsd: 45_000, devHoldPct: 2.5 },
      rules,
    );

    expect(res.passed).toBe(true);
    expect(res.verdict).toBe('PASS');
    expect(res.failedRules).toHaveLength(0);
    expect(res.results).toHaveLength(2);
  });

  it('rejects normally when data is present but fails predicate', () => {
    const rules: GateRule<SampleInput>[] = [
      {
        id: 'min-liq',
        description: 'Minimum liquidity >= 30k',
        extractValue: (i) => i.liquidityUsd,
        evaluate: (i) => (i.liquidityUsd ?? 0) >= 30_000,
      },
      {
        id: 'max-dev',
        description: 'Dev hold <= 5%',
        extractValue: (i) => i.devHoldPct,
        evaluate: (i) => (i.devHoldPct ?? 100) <= 5,
      },
    ];

    const res = evaluateFailClosedGate(
      { liquidityUsd: 10_000, devHoldPct: 12 },
      rules,
    );

    expect(res.passed).toBe(false);
    expect(res.verdict).toBe('REJECT');
    expect(res.failedRules).toHaveLength(2);
    expect(res.results).toHaveLength(2);
  });

  it('fails closed with SKIP_MISSING_DATA on null, undefined, empty string, NaN, and thrown extractor', () => {
    const rules: GateRule<SampleInput>[] = [
      {
        id: 'null-val',
        description: 'Null value',
        extractValue: (i) => i.liquidityUsd,
        evaluate: () => true,
      },
      {
        id: 'undef-val',
        description: 'Undefined value',
        extractValue: (i) => i.devHoldPct,
        evaluate: () => true,
      },
      {
        id: 'empty-str',
        description: 'Empty string',
        extractValue: (i) => i.tokenSymbol,
        evaluate: () => true,
      },
      {
        id: 'nan-val',
        description: 'NaN value',
        extractValue: () => Number.NaN,
        evaluate: () => true,
      },
      {
        id: 'thrown-extractor',
        description: 'Thrown extractor',
        extractValue: (i) => i.brokenGetter?.(),
        evaluate: () => true,
      },
    ];

    const res = evaluateFailClosedGate(
      {
        liquidityUsd: null,
        devHoldPct: undefined,
        tokenSymbol: '',
        brokenGetter: () => {
          throw new Error('RPC timeout');
        },
      },
      rules,
    );

    expect(res.passed).toBe(false);
    expect(res.verdict).toBe('SKIP_MISSING_DATA');
    expect(res.failedRules).toHaveLength(5);
    for (const failed of res.failedRules) {
      expect(failed.status).toBe('SKIP_MISSING_DATA');
      expect(failed.passed).toBe(false);
    }
    expect(res.failedRules[4].detail).toContain('RPC timeout');
  });

  it('respects stopOnFirstFailure option', () => {
    const rules: GateRule<SampleInput>[] = [
      {
        id: 'r1',
        description: 'Rule 1 fails',
        extractValue: () => 1,
        evaluate: () => false,
      },
      {
        id: 'r2',
        description: 'Rule 2 should not run',
        extractValue: () => 2,
        evaluate: () => true,
      },
    ];

    const res = evaluateFailClosedGate({}, rules, { stopOnFirstFailure: true });
    expect(res.passed).toBe(false);
    expect(res.results).toHaveLength(1);
    expect(res.failedRules).toHaveLength(1);
  });

  it('fails closed with SKIP_MISSING_DATA on Infinity and -Infinity', () => {
    const rules: GateRule<SampleInput>[] = [
      {
        id: 'pos-inf',
        description: 'Positive Infinity',
        extractValue: () => Number.POSITIVE_INFINITY,
        evaluate: () => true,
      },
      {
        id: 'neg-inf',
        description: 'Negative Infinity',
        extractValue: () => Number.NEGATIVE_INFINITY,
        evaluate: () => true,
      },
    ];

    const res = evaluateFailClosedGate({}, rules);
    expect(res.passed).toBe(false);
    expect(res.verdict).toBe('SKIP_MISSING_DATA');
    expect(res.failedRules).toHaveLength(2);
    expect(res.failedRules.every((r) => r.status === 'SKIP_MISSING_DATA')).toBe(
      true,
    );
  });
});

describe('evaluateCausalTripwireLadder', () => {
  interface LadderCtx {
    devDumped: boolean;
    lpDropped: boolean;
    pulseDead: boolean;
    priceStop: boolean;
    timeExpired: boolean;
  }

  it('enforces canonical priority order even when rules are passed out of order and stops on first trigger', () => {
    const evalOrder: string[] = [];
    const rules: TripwireRule<LadderCtx>[] = [
      {
        id: 'time',
        priority: 'TIME_STOP',
        action: 'SELL_ALL',
        reason: 'Max hold exceeded',
        evaluate: (c) => {
          evalOrder.push('TIME_STOP');
          return c.timeExpired;
        },
      },
      {
        id: 'price',
        priority: 'PRICE_STOP',
        action: 'SELL_ALL',
        reason: 'Price stop hit',
        evaluate: (c) => {
          evalOrder.push('PRICE_STOP');
          return c.priceStop;
        },
      },
      {
        id: 'liq',
        priority: 'LIQUIDITY',
        action: 'SELL_ALL',
        reason: 'LP drained',
        evaluate: (c) => {
          evalOrder.push('LIQUIDITY');
          return { triggered: c.lpDropped, detail: 'LP -42%' };
        },
      },
      {
        id: 'pulse',
        priority: 'ATTENTION_PULSE',
        action: 'SELL_HALF',
        reason: 'Attention faded',
        evaluate: (c) => {
          evalOrder.push('ATTENTION_PULSE');
          return c.pulseDead;
        },
      },
      {
        id: 'dev',
        priority: 'STRUCTURAL_ONCHAIN',
        action: 'SELL_ALL',
        reason: 'Dev wallet dumped',
        evaluate: (c) => {
          evalOrder.push('STRUCTURAL_ONCHAIN');
          return c.devDumped;
        },
      },
    ];

    expect(TRIPWIRE_PRIORITY_ORDER).toEqual([
      'STRUCTURAL_ONCHAIN',
      'LIQUIDITY',
      'ATTENTION_PULSE',
      'PRICE_STOP',
      'TIME_STOP',
    ]);

    const res = evaluateCausalTripwireLadder(
      {
        devDumped: false,
        lpDropped: true,
        pulseDead: true,
        priceStop: true,
        timeExpired: true,
      },
      rules,
    );

    expect(res.triggered).toBe(true);
    expect(res.priority).toBe('LIQUIDITY');
    expect(res.action).toBe('SELL_ALL');
    expect(res.reason).toBe('LP drained');
    expect(res.detail).toBe('LP -42%');
    expect(res.evaluatedCount).toBe(2);
    expect(evalOrder).toEqual(['STRUCTURAL_ONCHAIN', 'LIQUIDITY']);
  });

  it('returns HOLD when no tripwire triggers', () => {
    const rules: TripwireRule<LadderCtx>[] = [
      {
        id: 'dev',
        priority: 'STRUCTURAL_ONCHAIN',
        action: 'SELL_ALL',
        reason: 'Dev dump',
        evaluate: (c) => c.devDumped,
      },
    ];

    const res = evaluateCausalTripwireLadder(
      {
        devDumped: false,
        lpDropped: false,
        pulseDead: false,
        priceStop: false,
        timeExpired: false,
      },
      rules,
    );

    expect(res).toEqual({
      triggered: false,
      action: 'HOLD',
      evaluatedCount: 1,
    });
  });
});

describe('ApiCostLedger', () => {
  it('converts ticks to USD accurately and enforces daily budget cap', async () => {
    expect(USD_TICKS_PER_DOLLAR).toBe(10_000_000_000);
    expect(ticksToUsd(10_000_000_000)).toBe(1);
    expect(ticksToUsd(250_000_000)).toBeCloseTo(0.025, 10);

    const dir = await makeTempDir();
    const ledger = new ApiCostLedger(path.join(dir, 'nested', 'costs.jsonl'));
    const dateIso = '2026-12-16';

    await ledger.recordTickCost({
      provider: 'xai',
      endpoint: '/v1/responses',
      costInUsdTicks: 15_000_000_000, // $1.50
      timestampIso: '2026-12-16T10:00:00.000Z',
    });
    await ledger.recordUsdCost({
      provider: 'helius',
      endpoint: '/v0/assets',
      costUsd: 0.4,
      timestampIso: '2026-12-16T10:05:00.000Z',
    });
    // Different day should not affect 2026-12-16
    await ledger.recordUsdCost({
      provider: 'xai',
      endpoint: '/v1/responses',
      costUsd: 5.0,
      timestampIso: '2026-12-15T23:59:00.000Z',
    });

    const dailySpend = await ledger.getDailySpendUsd(dateIso);
    expect(dailySpend).toBeCloseTo(1.9, 8);

    const summary = await ledger.getSummary(dateIso);
    expect(summary.date).toBe(dateIso);
    expect(summary.count).toBe(2);
    expect(summary.byProvider.xai).toBeCloseTo(1.5, 8);
    expect(summary.byProvider.helius).toBeCloseTo(0.4, 8);

    expect(await ledger.canSpend(0.05, 2.0, dateIso)).toBe(true);
    expect(await ledger.canSpend(0.15, 2.0, dateIso)).toBe(false);
  });
});

describe('AtomicJsonStore', () => {
  interface PositionState {
    counter: number;
    positions: Record<string, { status: 'OPEN' | 'CLOSED'; note?: string }>;
  }

  it('serializes 20 concurrent updates without corruption or position resurrection', async () => {
    const dir = await makeTempDir();
    const store = new AtomicJsonStore<PositionState>(
      path.join(dir, 'positions.json'),
      { retryDelayMs: 5, maxWaitMs: 10_000 },
    );

    const initial: PositionState = {
      counter: 0,
      positions: {
        pos1: { status: 'OPEN' },
      },
    };
    await store.write(initial);

    const updates: Promise<PositionState>[] = [];
    for (let i = 0; i < 19; i++) {
      updates.push(
        store.update(initial, async (current) => {
          const nextPositions = { ...current.positions };
          if (nextPositions.pos1 && nextPositions.pos1.status === 'OPEN') {
            nextPositions.pos1 = {
              ...nextPositions.pos1,
              note: `tick-${i}`,
            };
          }
          return {
            counter: current.counter + 1,
            positions: nextPositions,
          };
        }),
      );
    }

    // Concurrent closer: once closed, no other mutator may resurrect pos1
    updates.push(
      store.update(initial, (current) => ({
        counter: current.counter + 1,
        positions: {
          ...current.positions,
          pos1: { ...current.positions.pos1, status: 'CLOSED' },
        },
      })),
    );

    await Promise.all(updates);

    const finalState = await store.read(initial);
    expect(finalState.counter).toBe(20);
    expect(finalState.positions.pos1.status).toBe('CLOSED');
  });

  it('recovers from a stale lockfile', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'stale.json');
    const lockPath = `${filePath}.lock`;
    await fs.writeFile(lockPath, 'stale', 'utf8');
    const oldTime = new Date(Date.now() - 30_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    const store = new AtomicJsonStore<{ ok: boolean }>(filePath, {
      staleLockMs: 500,
      retryDelayMs: 5,
    });

    await store.write({ ok: true });
    expect(await store.read({ ok: false })).toEqual({ ok: true });
  });
});

describe('solana-guard-config.schema.json', () => {
  it('defines Draft 2020-12 schema with all 22 shared config defaults', async () => {
    const schemaPath = path.resolve(
      __dirname,
      '../../solana-guard/solana-guard-config.schema.json',
    );
    const raw = await fs.readFile(schemaPath, 'utf8');
    const schema = JSON.parse(raw) as {
      $schema: string;
      properties: Record<string, { default: unknown }>;
    };

    expect(schema.$schema).toBe(
      'https://json-schema.org/draft/2020-12/schema',
    );

    const expectedDefaults: Record<string, unknown> = {
      paperMode: true,
      ticketUsd: 25,
      dailyLossLimitUsd: 50,
      maxOpenPositions: 5,
      minLiquidityUsd: 30000,
      minAgeMinutes: 30,
      maxAgeHours: 48,
      maxDevHoldPct: 5,
      maxTop10HoldPct: 35,
      minLpLockedPct: 80,
      devSellArmMinPct: 0.5,
      devSellTriggerDropPct: 25,
      top10ExitTriggerDropPct: 20,
      lpDropTriggerPct: 30,
      priceStopLossPct: 30,
      timeStopHours: 24,
      pollIntervalSec: 15,
      reactionDelaySec: 15,
      priorityFeeSol: 0.0005,
      dailyXaiBudgetUsd: 2.0,
      qwenBaseUrl: 'http://127.0.0.1:8091/v1',
      qwenTimeoutMs: 4000,
    };

    for (const [key, expectedDefault] of Object.entries(expectedDefaults)) {
      expect(schema.properties[key]?.default).toBe(expectedDefault);
    }
  });
});

describe('Cross-kit integration: guard-core reuse', () => {
  it('(a) Solana DevWatch exit ladder prioritizes dev sell over price/time stop', () => {
    interface SolanaPos {
      devDropPct: number;
      lpDropPct: number;
      drawdownPct: number;
      ageHours: number;
    }

    const ladder: TripwireRule<SolanaPos>[] = [
      {
        id: 'sol-time',
        priority: 'TIME_STOP',
        action: 'SELL_ALL',
        reason: '24h time stop',
        evaluate: (p) => p.ageHours >= 24,
      },
      {
        id: 'sol-price',
        priority: 'PRICE_STOP',
        action: 'SELL_ALL',
        reason: '30% stop loss',
        evaluate: (p) => p.drawdownPct >= 30,
      },
      {
        id: 'sol-dev',
        priority: 'STRUCTURAL_ONCHAIN',
        action: 'SELL_ALL',
        reason: 'Dev sold >= 25% of stack',
        evaluate: (p) => p.devDropPct >= 25,
      },
    ];

    const res = evaluateCausalTripwireLadder(
      { devDropPct: 31, lpDropPct: 5, drawdownPct: 35, ageHours: 26 },
      ladder,
    );

    expect(res.triggered).toBe(true);
    expect(res.priority).toBe('STRUCTURAL_ONCHAIN');
    expect(res.ruleId).toBe('sol-dev');
    expect(res.evaluatedCount).toBe(1);
  });

  it('(b) PolyKit event-group fail-closed gate blocks trade on missing clob liquidity', () => {
    interface PolyEventMarket {
      eventGroupId: string;
      yesMid?: number;
      orderbookDepthUsd?: number | null;
    }

    const polyGate: GateRule<PolyEventMarket>[] = [
      {
        id: 'poly-yes-mid',
        description: 'Valid YES midpoint price',
        extractValue: (m) => m.yesMid,
        evaluate: (m) => (m.yesMid ?? 0) > 0.05 && (m.yesMid ?? 1) < 0.95,
      },
      {
        id: 'poly-depth',
        description: 'Orderbook depth >= $500',
        extractValue: (m) => m.orderbookDepthUsd,
        evaluate: (m) => (m.orderbookDepthUsd ?? 0) >= 500,
      },
    ];

    const res = evaluateFailClosedGate(
      { eventGroupId: 'evt-election-01', yesMid: 0.62, orderbookDepthUsd: null },
      polyGate,
    );

    expect(res.passed).toBe(false);
    expect(res.verdict).toBe('SKIP_MISSING_DATA');
    expect(res.failedRules[0].id).toBe('poly-depth');
  });

  it('(c) HyperForestKit short-garbage stop ladder escalates squeeze/liquidity before time stop', () => {
    interface HyperShortPos {
      oiLiquidityDropPct: number;
      squeezeDrawdownPct: number;
      heldHours: number;
    }

    const hyperLadder: TripwireRule<HyperShortPos>[] = [
      {
        id: 'hf-time',
        priority: 'TIME_STOP',
        action: 'SELL_ALL',
        reason: 'Max short hold elapsed',
        evaluate: (p) => p.heldHours >= 72,
      },
      {
        id: 'hf-squeeze',
        priority: 'PRICE_STOP',
        action: 'SELL_HALF',
        reason: 'Short squeeze stop',
        evaluate: (p) => p.squeezeDrawdownPct >= 15,
      },
      {
        id: 'hf-liq',
        priority: 'LIQUIDITY',
        action: 'SELL_ALL',
        reason: 'Perp depth evaporated',
        evaluate: (p) => p.oiLiquidityDropPct >= 40,
      },
    ];

    const res = evaluateCausalTripwireLadder(
      { oiLiquidityDropPct: 45, squeezeDrawdownPct: 20, heldHours: 80 },
      hyperLadder,
    );

    expect(res.triggered).toBe(true);
    expect(res.priority).toBe('LIQUIDITY');
    expect(res.action).toBe('SELL_ALL');
    expect(res.evaluatedCount).toBe(1);
  });
});
