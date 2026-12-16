import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateCausalTripwireLadder, USD_TICKS_PER_DOLLAR } from '../../guard-core';
import { createCashclawProgram } from '../../cli/cashclaw-cli';
import {
  buildDoorInputFromReports,
  buildSolanaTripwireRules,
  evaluateSolanaDoor,
  filterNonPoolTopHolders,
  JupiterQuotePaperExecutor,
  loadSolanaGuardConfig,
  Qwen4OnChainVelocityPulse,
  SolanaGuardDesk,
  SolanaGuardLedger,
  SolanaRpcWatcher,
  XaiSearchPulseAdapter,
  type ClosedTrade,
  type DexScreenerPair,
  type FetchLike,
  type OnChainSnapshot,
  type OpenPosition,
  type RugCheckReport,
} from '../index';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solana-guard-test-'));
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

function makeJsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makePassingReportAndPair(nowMs: number): {
  report: RugCheckReport;
  pair: DexScreenerPair;
} {
  const report: RugCheckReport = {
    mint: 'So11111111111111111111111111111111111111112',
    creator: 'CreatorWallet111111111111111111111111111111',
    mintAuthority: null,
    freezeAuthority: null,
    tokenMeta: { mutable: false, symbol: 'TEST' },
    risks: [],
    graphInsidersDetected: 0,
    lpLockedPct: 95,
    devHoldPct: 2.5,
    topHolders: [
      { address: 'PoolAmmAccount1', owner: 'RaydiumAmm', pct: 45 },
      { address: 'LockerAccount1', owner: 'StreamflowLocker', pct: 20 },
      { address: 'Holder1', owner: 'User1', pct: 8 },
      { address: 'Holder2', owner: 'User2', pct: 7 },
      { address: 'Holder3', owner: 'User3', pct: 5 },
    ],
    knownAccounts: {
      PoolAmmAccount1: { name: 'Raydium Pool', type: 'AMM' },
      StreamflowLocker: { name: 'Streamflow', type: 'LOCKER' },
    },
  };

  const pair: DexScreenerPair = {
    chainId: 'solana',
    baseToken: { address: report.mint, symbol: 'TEST' },
    priceUsd: '0.01',
    liquidity: { usd: 60_000 },
    volume: { h24: 120_000, h1: 15_000 },
    txns: { h1: { buys: 40, sells: 20 } },
    fdv: 500_000,
    pairCreatedAt: nowMs - 2 * 3_600_000,
  };

  return { report, pair };
}

describe('Solana Guard (Layer 2)', () => {
  it('1. 17 fail-closed door checks: filters AMM/LOCKER, rejects missing creator, skips missing numeric field', () => {
    const config = loadSolanaGuardConfig(undefined, {});
    const nowMs = Date.now();
    const { report, pair } = makePassingReportAndPair(nowMs);

    const filtered = filterNonPoolTopHolders(
      report.topHolders ?? [],
      report.knownAccounts ?? {},
    );
    expect(filtered.map((h) => h.address)).toEqual(['Holder1', 'Holder2', 'Holder3']);

    const passingInput = buildDoorInputFromReports(report, pair, nowMs);
    expect(passingInput.top10HoldPct).toBe(20);
    const passResult = evaluateSolanaDoor(passingInput, config);
    expect(passResult.passed).toBe(true);
    expect(passResult.verdict).toBe('PASS');
    expect(passResult.results).toHaveLength(17);

    // Missing creator -> SKIP_MISSING_DATA (fail-closed)
    const noCreatorInput = buildDoorInputFromReports(
      { ...report, creator: null },
      pair,
      nowMs,
    );
    const noCreatorResult = evaluateSolanaDoor(noCreatorInput, config);
    expect(noCreatorResult.passed).toBe(false);
    expect(noCreatorResult.verdict).toBe('SKIP_MISSING_DATA');
    expect(noCreatorResult.failedRules.some((r) => r.id === 'creatorExists')).toBe(true);

    // Missing numeric field (liquidityUsd) -> SKIP_MISSING_DATA
    const missingNumeric = evaluateSolanaDoor(
      { ...passingInput, liquidityUsd: undefined },
      config,
    );
    expect(missingNumeric.passed).toBe(false);
    expect(missingNumeric.verdict).toBe('SKIP_MISSING_DATA');
    expect(missingNumeric.failedRules.some((r) => r.id === 'liquidityUsd')).toBe(true);
  });

  it('2. RPC 429 exponential backoff retry + closed account (null) counted as 0 triggering top10_exit', async () => {
    let calls = 0;
    const fetchMock: FetchLike = async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
      if (calls <= 2) {
        return makeJsonResponse({ error: 'rate limited' }, 429);
      }
      if (body.method === 'getTokenAccountsByOwner') {
        return makeJsonResponse({
          result: {
            value: [
              {
                pubkey: 'DevAta',
                account: {
                  data: { parsed: { info: { tokenAmount: { amount: '1000' } } } },
                },
              },
            ],
          },
        });
      }
      if (body.method === 'getMultipleAccounts') {
        // First account closed (null -> 0), second unchanged (500)
        return makeJsonResponse({
          result: {
            value: [
              null,
              {
                data: { parsed: { info: { tokenAmount: { amount: '500' } } } },
              },
            ],
          },
        });
      }
      return makeJsonResponse({}, 404);
    };

    const watcher = new SolanaRpcWatcher({
      rpcUrl: 'https://custom-rpc.example',
      fetchFn: fetchMock,
      maxRetries: 3,
      baseBackoffMs: 1,
    });

    const entrySnapshot: OnChainSnapshot = {
      mint: 'Mint111',
      creator: 'Creator111',
      capturedAt: new Date().toISOString(),
      devBalanceRaw: '1000',
      devEntryPct: 2,
      topHolderAccounts: ['TopAcct1', 'TopAcct2'],
      topHolderBalancesRaw: { TopAcct1: '500', TopAcct2: '500' },
      top10TotalRaw: '1000',
    };

    const diff = await watcher.pollSnapshotDiff(entrySnapshot);
    expect(calls).toBe(4); // 2x 429 + 1x getTokenAccountsByOwner + 1x getMultipleAccounts
    expect(diff.closedTopHolderAccounts).toEqual(['TopAcct1']);
    expect(diff.top10TotalRaw).toBe('500');
    expect(diff.top10DropPct).toBe(50);

    const config = loadSolanaGuardConfig(undefined, {});
    const rules = buildSolanaTripwireRules(config);
    const ladder = evaluateCausalTripwireLadder(
      {
        position: {
          id: 'p1',
          mint: 'Mint111',
          symbol: 'TEST',
          mode: 'paper',
          openedAt: new Date().toISOString(),
          entryPriceUsd: 0.01,
          screenEntryPriceUsd: 0.01,
          notionalUsd: 25,
          remainingNotionalUsd: 25,
          tokenAmount: 2500,
          entryLiquidityUsd: 60_000,
          entryPriorityFeeUsd: 0.075,
          snapshot: entrySnapshot,
        },
        diff,
        currentPriceUsd: 0.01,
        currentLiquidityUsd: 60_000,
        nowMs: Date.now(),
      },
      rules,
    );
    expect(ladder.triggered).toBe(true);
    expect(ladder.reason).toBe('top10_exit');
    expect(ladder.action).toBe('SELL_ALL');
  });

  it('3. Concurrent ledger write race: closing position while pulse updates -> zero resurrection', async () => {
    const dir = await makeTempDir();
    const ledger = new SolanaGuardLedger(dir);
    const pos: OpenPosition = {
      id: 'pos_1',
      mint: 'MintRace111',
      symbol: 'RACE',
      mode: 'paper',
      openedAt: new Date().toISOString(),
      entryPriceUsd: 0.01,
      screenEntryPriceUsd: 0.01,
      notionalUsd: 25,
      remainingNotionalUsd: 25,
      tokenAmount: 2500,
      entryLiquidityUsd: 50_000,
      entryPriorityFeeUsd: 0.075,
      snapshot: {
        mint: 'MintRace111',
        creator: 'Dev1',
        capturedAt: new Date().toISOString(),
        devBalanceRaw: '100',
        devEntryPct: 1,
        topHolderAccounts: [],
        topHolderBalancesRaw: {},
        top10TotalRaw: '0',
      },
    };
    await ledger.addOpenPosition(pos);

    const trade: ClosedTrade = {
      id: 'trd_1',
      positionId: pos.id,
      mint: pos.mint,
      symbol: pos.symbol,
      mode: 'paper',
      openedAt: pos.openedAt,
      closedAt: new Date().toISOString(),
      exitReason: 'dev_sold',
      exitAction: 'SELL_ALL',
      entryPriceUsd: 0.01,
      exitPriceUsd: 0.009,
      notionalUsd: 25,
      grossPnlUsd: -2.5,
      netPnlUsd: -2.65,
      priorityFeesUsd: 0.15,
    };

    await Promise.all([
      ledger.closePosition(pos.mint, trade),
      ledger.updatePositionPulse(pos.mint, {
        label: 'steady',
        provider: 'qwen4-onchain',
        costUsd: 0,
        degraded: false,
        summary: 'steady',
        checkedAt: new Date().toISOString(),
      }),
    ]);

    // Explicitly verify pulse update after close is a no-op
    const updatedAfterClose = await ledger.updatePositionPulse(pos.mint, {
      label: 'surging',
      provider: 'qwen4-onchain',
      costUsd: 0,
      degraded: false,
      summary: 'surging',
      checkedAt: new Date().toISOString(),
    });
    expect(updatedAfterClose).toBe(false);

    const open = await ledger.getOpenPositions();
    expect(open).toHaveLength(0);
  });

  it('4. Jupiter Quote paper executor applies slippage, reaction delay, and priority fee (fill worse than screen)', async () => {
    const config = loadSolanaGuardConfig(undefined, {});
    const fetchMock: FetchLike = async (url) => {
      const parsed = new URL(String(url));
      const inputMint = parsed.searchParams.get('inputMint');
      if (inputMint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v') {
        // BUY: $25 USDC -> 2450 tokens (screen $0.01 would be 2500 tokens)
        return makeJsonResponse({
          inAmount: '25000000',
          outAmount: String(2450 * 1_000_000),
          priceImpactPct: '0.02',
        });
      }
      // SELL: 2450 tokens -> $24.00 USDC before reaction delay & priority fee
      return makeJsonResponse({
        inAmount: String(2450 * 1_000_000),
        outAmount: String(24_000_000),
        priceImpactPct: '0.02',
      });
    };

    const executor = new JupiterQuotePaperExecutor({
      fetchFn: fetchMock,
      solPriceUsd: 150,
    });

    const buyFill = await executor.simulateBuy({
      mint: 'MintJup111',
      ticketUsd: 25,
      screenPriceUsd: 0.01,
      config,
    });
    expect(buyFill.effectivePriceUsd).toBeGreaterThan(0.01);
    expect(buyFill.priorityFeeSol).toBe(config.priorityFeeSol);
    expect(buyFill.priceImpactPct).toBeCloseTo(2, 4);

    const sellFill = await executor.simulateSell({
      mint: 'MintJup111',
      tokenAmount: buyFill.tokenAmount,
      screenPriceUsd: 0.01,
      config,
    });
    expect(sellFill.reactionDelaySlippagePct).toBeGreaterThan(0);
    expect(sellFill.effectivePriceUsd).toBeLessThan(0.01);
    expect(sellFill.notionalUsd).toBeLessThan(24);
  });

  it('5. Causal tripwire priority: dev_sold fires before price_stop; dev_sold NOT armed when devEntryPct < 0.5%', () => {
    const config = loadSolanaGuardConfig(undefined, {});
    const rules = buildSolanaTripwireRules(config);

    const basePos: OpenPosition = {
      id: 'p_trip',
      mint: 'MintTrip',
      symbol: 'TRIP',
      mode: 'paper',
      openedAt: new Date().toISOString(),
      entryPriceUsd: 1.0,
      screenEntryPriceUsd: 1.0,
      notionalUsd: 25,
      remainingNotionalUsd: 25,
      tokenAmount: 25,
      entryLiquidityUsd: 50_000,
      entryPriorityFeeUsd: 0.075,
      snapshot: {
        mint: 'MintTrip',
        creator: 'Dev1',
        capturedAt: new Date().toISOString(),
        devBalanceRaw: '1000',
        devEntryPct: 2.0,
        topHolderAccounts: [],
        topHolderBalancesRaw: {},
        top10TotalRaw: '0',
      },
    };

    // Both dev_sold (30% drop) AND price_stop (50% drawdown) triggered -> dev_sold wins
    const devWins = evaluateCausalTripwireLadder(
      {
        position: basePos,
        diff: {
          mint: 'MintTrip',
          polledAt: new Date().toISOString(),
          devBalanceRaw: '700',
          devDropPct: 30,
          top10TotalRaw: '0',
          top10DropPct: 0,
          closedTopHolderAccounts: [],
        },
        currentPriceUsd: 0.5,
        currentLiquidityUsd: 50_000,
        nowMs: Date.now(),
      },
      rules,
    );
    expect(devWins.reason).toBe('dev_sold');

    // When devEntryPct < 0.5%, dev_sold is NOT armed -> falls through to price_stop
    const unarmedPos: OpenPosition = {
      ...basePos,
      snapshot: { ...basePos.snapshot, devEntryPct: 0.2 },
    };
    const priceWins = evaluateCausalTripwireLadder(
      {
        position: unarmedPos,
        diff: {
          mint: 'MintTrip',
          polledAt: new Date().toISOString(),
          devBalanceRaw: '0',
          devDropPct: 100,
          top10TotalRaw: '0',
          top10DropPct: 0,
          closedTopHolderAccounts: [],
        },
        currentPriceUsd: 0.5,
        currentLiquidityUsd: 50_000,
        nowMs: Date.now(),
      },
      rules,
    );
    expect(priceWins.reason).toBe('price_stop');
  });

  it('6. XaiSearchPulseAdapter enforces daily budget cap & tick cost logging; Qwen4 fails open on timeout', async () => {
    const dir = await makeTempDir();
    const ledger = new SolanaGuardLedger(dir);
    const config = loadSolanaGuardConfig(undefined, {
      DAILY_XAI_BUDGET_USD: '0.03',
    });

    // Qwen4 timeout -> fail-open steady ($0/day)
    const qwenTimeoutFetch: FetchLike = async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    };
    const qwen = new Qwen4OnChainVelocityPulse({
      config,
      fetchFn: qwenTimeoutFetch,
    });
    const qwenResult = await qwen.evaluatePulse({ mint: 'MintQ' });
    expect(qwenResult.label).toBe('steady');
    expect(qwenResult.costUsd).toBe(0);
    expect(qwenResult.degraded).toBe(true);

    // xAI adapter: 1st call succeeds and logs 0.025 USD in ticks; 2nd call hits budget cap and falls back to Qwen
    const xaiFetch = vi.fn<FetchLike>(async () =>
      makeJsonResponse({
        choices: [{ message: { content: 'fading' } }],
        usage: { cost_in_usd_ticks: 0.025 * USD_TICKS_PER_DOLLAR },
      }),
    );

    const xai = new XaiSearchPulseAdapter({
      apiKey: 'test-xai-key',
      config,
      costLedger: ledger.costLedger,
      fallback: qwen,
      fetchFn: xaiFetch,
      estimatedCallUsd: 0.01,
    });

    const first = await xai.evaluatePulse({ mint: 'MintX' });
    expect(first.provider).toBe('xai-search');
    expect(first.label).toBe('fading');
    expect(first.costUsd).toBeCloseTo(0.025, 6);
    expect(xaiFetch).toHaveBeenCalledTimes(1);

    // 0.025 + 0.01 > 0.03 budget -> blocked before calling xAI, falls back to Qwen
    const second = await xai.evaluatePulse({ mint: 'MintX' });
    expect(second.provider).toBe('qwen4-onchain');
    expect(second.costUsd).toBe(0);
    expect(xaiFetch).toHaveBeenCalledTimes(1);
  });

  it('7. REA scorecard computes median postExit1hReturnPct & N/150 gate; CLI registers solana command', async () => {
    const dir = await makeTempDir();
    const desk = new SolanaGuardDesk({ dataDir: dir });

    await desk.ledger.appendDoorCheck({
      timestamp: new Date().toISOString(),
      mint: 'M1',
      passed: true,
      verdict: 'PASS',
      failedRuleIds: [],
      input: { mint: 'M1' },
    });
    await desk.ledger.appendDoorCheck({
      timestamp: new Date().toISOString(),
      mint: 'M2',
      passed: false,
      verdict: 'REJECT',
      failedRuleIds: ['lpLockedPct'],
      input: { mint: 'M2' },
    });

    const t1: ClosedTrade = {
      id: 'trd_a',
      positionId: 'p_a',
      mint: 'M1',
      symbol: 'T1',
      mode: 'paper',
      openedAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      exitReason: 'dev_sold',
      exitAction: 'SELL_ALL',
      entryPriceUsd: 1.0,
      exitPriceUsd: 0.9,
      notionalUsd: 25,
      grossPnlUsd: -2.5,
      netPnlUsd: -2.65,
      priorityFeesUsd: 0.15,
    };
    const t2: ClosedTrade = {
      ...t1,
      id: 'trd_b',
      positionId: 'p_b',
      mint: 'M2',
      exitReason: 'top10_exit',
      exitPriceUsd: 1.0,
      netPnlUsd: 5.0,
    };

    await desk.ledger.appendClosedTrade(t1);
    await desk.ledger.appendClosedTrade(t2);
    // t1 dropped -50% 1h after exit (0.9 -> 0.45); t2 dropped -30% (1.0 -> 0.7) -> median -40%
    await desk.ledger.recordPostExit1hReturn('trd_a', 0.45);
    await desk.ledger.recordPostExit1hReturn('trd_b', 0.7);

    const scorecard = await desk.report();
    expect(scorecard.screenedCount).toBe(2);
    expect(scorecard.doorPassCount).toBe(1);
    expect(scorecard.doorPassRatePct).toBe(50);
    expect(scorecard.reaGateProgress).toBe('2 / 150');
    expect(scorecard.reaGateReached).toBe(false);
    expect(scorecard.medianStructuralPostExit1hReturnPct).toBeCloseTo(-40, 4);
    expect(scorecard.netJupiterPnlUsd).toBeCloseTo(2.35, 4);

    const program = createCashclawProgram();
    const solanaCmd = program.commands.find((c) => c.name() === 'solana');
    expect(solanaCmd).toBeDefined();
    const subNames = (solanaCmd?.commands ?? []).map((c) => c.name());
    expect(subNames).toEqual(
      expect.arrayContaining([
        'scan',
        'enter',
        'watch',
        'report',
        'track-add',
        'track-close',
      ]),
    );
  });

  it('8. Regression: honeypot sellsH1 === 0 rejected, empty/NaN topHolders fail closed, nested token authority supported', () => {
    const config = loadSolanaGuardConfig(undefined, {});
    const nowMs = Date.now();
    const { report, pair } = makePassingReportAndPair(nowMs);

    // Honeypot: buys=50, sells=0 -> buySellRatioH1 must be 0 and REJECT
    const honeypotPair: DexScreenerPair = {
      ...pair,
      txns: { h1: { buys: 50, sells: 0 } },
    };
    const honeypotInput = buildDoorInputFromReports(report, honeypotPair, nowMs);
    expect(honeypotInput.buySellRatioH1).toBe(0);
    const honeypotGate = evaluateSolanaDoor(honeypotInput, config);
    expect(honeypotGate.passed).toBe(false);
    expect(honeypotGate.verdict).toBe('REJECT');
    expect(honeypotGate.failedRules.some((r) => r.id === 'buySellRatioH1')).toBe(true);

    // Empty filteredTopHolders (all AMM/LOCKER) -> top10HoldPct = null -> SKIP_MISSING_DATA
    const emptyHoldersReport: RugCheckReport = {
      ...report,
      topHolders: [
        { address: 'PoolAmmAccount1', owner: 'RaydiumAmm', pct: 45 },
      ],
    };
    const emptyHoldersInput = buildDoorInputFromReports(emptyHoldersReport, pair, nowMs);
    expect(emptyHoldersInput.top10HoldPct).toBeNull();
    const emptyHoldersGate = evaluateSolanaDoor(emptyHoldersInput, config);
    expect(emptyHoldersGate.verdict).toBe('SKIP_MISSING_DATA');
    expect(emptyHoldersGate.failedRules.some((r) => r.id === 'top10HoldPct')).toBe(true);

    // NaN pct in topHolders -> top10HoldPct = null -> SKIP_MISSING_DATA
    const nanHoldersReport: RugCheckReport = {
      ...report,
      topHolders: [
        { address: 'Holder1', owner: 'User1', pct: Number.NaN },
      ],
    };
    const nanHoldersInput = buildDoorInputFromReports(nanHoldersReport, pair, nowMs);
    expect(nanHoldersInput.top10HoldPct).toBeNull();
    const nanHoldersGate = evaluateSolanaDoor(nanHoldersInput, config);
    expect(nanHoldersGate.verdict).toBe('SKIP_MISSING_DATA');

    // Nested RugCheck report.token.mintAuthority / freezeAuthority
    const nestedReport = {
      ...report,
      mintAuthority: undefined,
      freezeAuthority: undefined,
      token: {
        mintAuthority: null,
        freezeAuthority: null,
      },
    } as RugCheckReport;
    const nestedInput = buildDoorInputFromReports(nestedReport, pair, nowMs);
    expect(nestedInput.mintAuthorityRevoked).toBe(true);
    expect(nestedInput.freezeAuthorityRevoked).toBe(true);
    expect(evaluateSolanaDoor(nestedInput, config).passed).toBe(true);

    // Nested active mintAuthority -> REJECT
    const nestedActiveReport = {
      ...report,
      mintAuthority: undefined,
      freezeAuthority: undefined,
      token: {
        mintAuthority: 'ActiveAuth111',
        freezeAuthority: null,
      },
    } as RugCheckReport;
    const nestedActiveInput = buildDoorInputFromReports(nestedActiveReport, pair, nowMs);
    expect(nestedActiveInput.mintAuthorityRevoked).toBe(false);
    expect(evaluateSolanaDoor(nestedActiveInput, config).verdict).toBe('REJECT');
  });

  it('9. Regression: watchTick throttles pulse calls and skips pulse on structural exit', async () => {
    const dir = await makeTempDir();
    const config = loadSolanaGuardConfig(undefined, {});
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');

    const basePos: OpenPosition = {
      id: 'pos_pulse',
      mint: 'MintPulse111',
      symbol: 'PLS',
      mode: 'paper',
      openedAt: new Date(nowMs - 60_000).toISOString(),
      entryPriceUsd: 1.0,
      screenEntryPriceUsd: 1.0,
      notionalUsd: 25,
      remainingNotionalUsd: 25,
      tokenAmount: 25,
      entryLiquidityUsd: 50_000,
      entryPriorityFeeUsd: 0.1,
      snapshot: {
        mint: 'MintPulse111',
        creator: 'Dev1',
        capturedAt: new Date(nowMs - 60_000).toISOString(),
        devBalanceRaw: '1000',
        devEntryPct: 2.0,
        topHolderAccounts: [],
        topHolderBalancesRaw: {},
        top10TotalRaw: '0',
      },
    };

    let devDropPct = 0;
    const rpcWatcher = {
      warnIfPublicRpcOverloaded: vi.fn(),
      pollSnapshotDiff: vi.fn(async () => ({
        mint: basePos.mint,
        polledAt: new Date(nowMs).toISOString(),
        devBalanceRaw: devDropPct > 0 ? '500' : '1000',
        devDropPct,
        top10TotalRaw: '0',
        top10DropPct: 0,
        closedTopHolderAccounts: [],
      })),
    } as unknown as SolanaRpcWatcher;

    const pulseProvider = {
      name: 'mock-pulse',
      evaluatePulse: vi.fn(async () => ({
        label: 'steady' as const,
        provider: 'qwen4-onchain' as const,
        costUsd: 0,
        degraded: false,
        summary: 'steady',
        checkedAt: new Date(nowMs).toISOString(),
      })),
    };

    const paperExecutor = {
      simulateSell: vi.fn(async () => ({
        side: 'SELL' as const,
        mint: basePos.mint,
        screenPriceUsd: 1.0,
        effectivePriceUsd: 0.98,
        tokenAmount: 25,
        notionalUsd: 24.4,
        priceImpactPct: 1,
        reactionDelaySlippagePct: 2,
        priorityFeeSol: 0.0005,
        priorityFeeUsd: 0.075,
        quotedAt: new Date(nowMs).toISOString(),
      })),
    } as unknown as JupiterQuotePaperExecutor;

    const fetchMock: FetchLike = async () =>
      makeJsonResponse({
        pairs: [
          {
            chainId: 'solana',
            priceUsd: '1.0',
            liquidity: { usd: 50_000 },
            volume: { h1: 10_000 },
          },
        ],
      });

    const desk = new SolanaGuardDesk({
      dataDir: dir,
      config,
      fetchFn: fetchMock,
      rpcWatcher,
      paperExecutor,
      pulseProvider,
      pulseIntervalMs: 60 * 60 * 1000,
    });
    await desk.ledger.addOpenPosition(basePos);

    // First tick: pulse is due -> called once
    await desk.watchTick(nowMs);
    expect(pulseProvider.evaluatePulse).toHaveBeenCalledTimes(1);

    // Second tick 15s later: throttled -> still 1 call
    await desk.watchTick(nowMs + 15_000);
    expect(pulseProvider.evaluatePulse).toHaveBeenCalledTimes(1);

    // Third tick 2h later with dev_sold triggered -> structural-first skips pulse completely
    devDropPct = 40;
    const events = await desk.watchTick(nowMs + 2 * 60 * 60 * 1000);
    expect(pulseProvider.evaluatePulse).toHaveBeenCalledTimes(1);
    expect(events[0]?.ladder.reason).toBe('dev_sold');
    expect(events[0]?.closedTrade?.exitAction).toBe('SELL_ALL');
  });

  it('10. Regression: watchTick isolates RPC errors and falls back when Jupiter simulateSell fails', async () => {
    const dir = await makeTempDir();
    const config = loadSolanaGuardConfig(undefined, {});
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');

    const makePos = (mint: string): OpenPosition => ({
      id: `pos_${mint}`,
      mint,
      symbol: mint,
      mode: 'paper',
      openedAt: new Date(nowMs - 60_000).toISOString(),
      entryPriceUsd: 1.0,
      screenEntryPriceUsd: 1.0,
      notionalUsd: 25,
      remainingNotionalUsd: 25,
      tokenAmount: 25,
      entryLiquidityUsd: 50_000,
      entryPriorityFeeUsd: 0.1,
      snapshot: {
        mint,
        creator: 'Dev1',
        capturedAt: new Date(nowMs - 60_000).toISOString(),
        devBalanceRaw: '1000',
        devEntryPct: 2.0,
        topHolderAccounts: [],
        topHolderBalancesRaw: {},
        top10TotalRaw: '0',
      },
    });

    const rpcWatcher = {
      warnIfPublicRpcOverloaded: vi.fn(),
      pollSnapshotDiff: vi.fn(async (snap: OnChainSnapshot) => {
        if (snap.mint === 'MintBadRpc') {
          throw new Error('RPC 503 unavailable');
        }
        return {
          mint: snap.mint,
          polledAt: new Date(nowMs).toISOString(),
          devBalanceRaw: '500',
          devDropPct: 50,
          top10TotalRaw: '0',
          top10DropPct: 0,
          closedTopHolderAccounts: [],
        };
      }),
    } as unknown as SolanaRpcWatcher;

    const paperExecutor = {
      simulateSell: vi.fn(async () => {
        throw new Error('Jupiter quote HTTP 500');
      }),
    } as unknown as JupiterQuotePaperExecutor;

    const fetchMock: FetchLike = async () =>
      makeJsonResponse({
        pairs: [{ chainId: 'solana', priceUsd: '1.0', liquidity: { usd: 50_000 } }],
      });

    const desk = new SolanaGuardDesk({
      dataDir: dir,
      config,
      fetchFn: fetchMock,
      rpcWatcher,
      paperExecutor,
    });
    await desk.ledger.addOpenPosition(makePos('MintBadRpc'));
    await desk.ledger.addOpenPosition(makePos('MintGoodExit'));

    const events = await desk.watchTick(nowMs);
    expect(events).toHaveLength(1);
    expect(events[0]?.mint).toBe('MintGoodExit');
    expect(events[0]?.closedTrade?.exitReason).toBe('dev_sold');
    expect(events[0]?.closedTrade?.exitPriceUsd).toBeCloseTo(0.98, 6);
  });

  it('11. Regression: SELL_HALF deducts half entryPriorityFeeUsd and halves remaining entryPriorityFeeUsd', async () => {
    const dir = await makeTempDir();
    const config = loadSolanaGuardConfig(undefined, {});
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');

    const pos: OpenPosition = {
      id: 'pos_half',
      mint: 'MintHalf111',
      symbol: 'HALF',
      mode: 'paper',
      openedAt: new Date(nowMs - 60_000).toISOString(),
      entryPriceUsd: 1.0,
      screenEntryPriceUsd: 1.0,
      notionalUsd: 20,
      remainingNotionalUsd: 20,
      tokenAmount: 20,
      entryLiquidityUsd: 50_000,
      entryPriorityFeeUsd: 1.0,
      snapshot: {
        mint: 'MintHalf111',
        creator: 'Dev1',
        capturedAt: new Date(nowMs - 60_000).toISOString(),
        devBalanceRaw: '1000',
        devEntryPct: 2.0,
        topHolderAccounts: [],
        topHolderBalancesRaw: {},
        top10TotalRaw: '0',
      },
    };

    const rpcWatcher = {
      warnIfPublicRpcOverloaded: vi.fn(),
      pollSnapshotDiff: vi.fn(async () => ({
        mint: pos.mint,
        polledAt: new Date(nowMs).toISOString(),
        devBalanceRaw: '1000',
        devDropPct: 0,
        top10TotalRaw: '0',
        top10DropPct: 0,
        closedTopHolderAccounts: [],
      })),
    } as unknown as SolanaRpcWatcher;

    const pulseProvider = {
      name: 'mock-fading',
      evaluatePulse: vi.fn(async () => ({
        label: 'fading' as const,
        provider: 'qwen4-onchain' as const,
        costUsd: 0,
        degraded: false,
        summary: 'fading',
        checkedAt: new Date(nowMs).toISOString(),
      })),
    };

    const paperExecutor = {
      simulateSell: vi.fn(async () => ({
        side: 'SELL' as const,
        mint: pos.mint,
        screenPriceUsd: 1.0,
        effectivePriceUsd: 1.0,
        tokenAmount: 10,
        notionalUsd: 10,
        priceImpactPct: 0,
        reactionDelaySlippagePct: 0,
        priorityFeeSol: 0.0005,
        priorityFeeUsd: 0.1,
        quotedAt: new Date(nowMs).toISOString(),
      })),
    } as unknown as JupiterQuotePaperExecutor;

    const fetchMock: FetchLike = async () =>
      makeJsonResponse({
        pairs: [{ chainId: 'solana', priceUsd: '1.0', liquidity: { usd: 50_000 } }],
      });

    const desk = new SolanaGuardDesk({
      dataDir: dir,
      config,
      fetchFn: fetchMock,
      rpcWatcher,
      paperExecutor,
      pulseProvider,
      pulseIntervalMs: 0,
    });
    await desk.ledger.addOpenPosition(pos);

    const events = await desk.watchTick(nowMs);
    expect(events[0]?.ladder.action).toBe('SELL_HALF');
    // grossPnl = 10 - 10 = 0; allocatedEntryFee = 1.0 / 2 = 0.5 -> netPnl = -0.5
    expect(events[0]?.closedTrade?.netPnlUsd).toBeCloseTo(-0.5, 6);
    expect(events[0]?.closedTrade?.priorityFeesUsd).toBeCloseTo(0.6, 6);

    const remaining = await desk.ledger.getOpenPositions();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.entryPriorityFeeUsd).toBeCloseTo(0.5, 6);
    expect(remaining[0]?.halfSold).toBe(true);
  });
});
