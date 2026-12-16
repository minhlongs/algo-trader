/**
 * Comprehensive Pillar B Test Suite:
 *   1. Constrained JS MILP (A^T z >= b, mutual exclusion, implication, matched size_YES == size_NO, CLOB V2 fees)
 *   2. Offline Qwen 3-check human-gated dependency screener
 *   3. Feature-flagged parallel POST /orders batch transport
 *   4. Polygon CTF ABI log decoder (OrderFilled, PositionSplit, PositionsMerge) & offline-safe env handling
 */

import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';

import {
  solveILP,
  solveCombinatorialMilp,
  type CombinatorialMilpProblem,
} from '../integer-programming-solver';
import {
  computeEdge,
  computeClobV2BinaryFee,
  detectCrossMarketArbitrage,
  DEFAULT_CLOB_V2_FEE_SCHEDULE,
} from '../cross-market-arbitrage-detector';
import {
  screenMarketDependencies,
  filterApprovedDependencies,
  type ScreenerMarket,
} from '../qwen-dependency-screener';
import {
  postOrdersBatch,
  type ClobV2TransportPayload,
} from '../../polymarket/clob-v2-order-transport';
import {
  CTF_EVENT_ABI,
  DEFAULT_CTF_EVENT_CONTRACTS,
  POLYGON_CTF_CONTRACT_ADDRESS,
  POLYGON_CTF_EXCHANGE_ADDRESS,
  POLYGON_NEGRISK_CTF_EXCHANGE_ADDRESS,
  CtfEventListener,
  decodeCtfLog,
} from '../../polymarket/ctf-event-listener';
import type { ILPSolverConfig, MarketOpportunity } from '../../../shared/types/ilp-types';
import type { DependencyGraph } from '../../../shared/types/semantic-relationships';

// ── 1. Constrained MILP & Matched-Leg LP Tests ───────────────────────────────

describe('Pillar B — Constrained JS MILP & Matched-Leg Arbitrage', () => {
  it('enforces matched share counts (yesSize/yesPrice === noSize/noPrice) and exact 1x profit in solveILP', () => {
    const market: MarketOpportunity = {
      marketId: 'M_BIN_1',
      question: 'Will BTC close above $100k?',
      yesPrice: 0.42,
      noPrice: 0.48,
      expectedEdge: 0.10,
      liquidity: 120,
    };

    const config: ILPSolverConfig = {
      budgetUsdc: 1000,
      maxMarketExposureFraction: 0.25,
      minEdgeThreshold: 0.02,
      feeRate: 0,
      timeoutMs: 500,
    };

    const result = solveILP([market], config);
    expect(result.feasible).toBe(true);
    expect(result.positions).toHaveLength(2);

    const yesLeg = result.positions.find(p => p.side === 'YES');
    const noLeg = result.positions.find(p => p.side === 'NO');
    expect(yesLeg).toBeDefined();
    expect(noLeg).toBeDefined();
    const yesShares = yesLeg!.size / market.yesPrice;
    const noShares = noLeg!.size / market.noPrice;
    expect(yesShares).toBeCloseTo(noShares, 6);
    // Combined YES + NO capped by liquidity (120)
    expect(yesLeg!.size + noLeg!.size).toBeCloseTo(120, 4);
    // Exact 1x profit = Q * netEdge
    expect(result.totalExpectedProfit).toBeCloseTo(yesShares * market.expectedEdge, 5);
  });

  it('enforces equal share counts and exact 1x profit for asymmetric prices (0.20 / 0.75)', () => {
    const market: MarketOpportunity = {
      marketId: 'M_ASYM',
      question: 'Asymmetric binary market?',
      yesPrice: 0.20,
      noPrice: 0.75,
      expectedEdge: 0.05,
      liquidity: 190,
    };
    const config: ILPSolverConfig = {
      budgetUsdc: 1000,
      maxMarketExposureFraction: 0.5,
      minEdgeThreshold: 0.01,
      feeRate: 0,
      timeoutMs: 500,
    };

    const result = solveILP([market], config);
    expect(result.feasible).toBe(true);
    const yesLeg = result.positions.find(p => p.side === 'YES')!;
    const noLeg = result.positions.find(p => p.side === 'NO')!;
    // Total USDC = 190, priceSum = 0.95 -> Q = 200 shares -> yesSize = $40, noSize = $150
    expect(yesLeg.size).toBeCloseTo(40, 4);
    expect(noLeg.size).toBeCloseTo(150, 4);
    expect(yesLeg.size / market.yesPrice).toBeCloseTo(noLeg.size / market.noPrice, 6);
    // Exact 1x profit = 200 shares * $0.05 = $10 (NOT $20)
    expect(result.totalExpectedProfit).toBeCloseTo(10, 5);
  });

  it('solves Duke vs Cornell mutual exclusion combinatorial MILP (sum(z_group) <= 1)', () => {
    // Duke wins (z_duke_yes) and Cornell wins (z_cornell_yes) cannot both be 1
    const problem: CombinatorialMilpProblem = {
      markets: [
        { marketId: 'duke', conditionIds: ['duke_yes', 'duke_no'] },
        { marketId: 'cornell', conditionIds: ['cornell_yes', 'cornell_no'] },
      ],
      objective: {
        duke_yes: 0.70,
        duke_no: 0.0,
        cornell_yes: 0.65,
        cornell_no: 0.0,
      },
      logicalConstraints: [
        { type: 'MUTUAL_EXCLUSION', conditionIds: ['duke_yes', 'cornell_yes'] },
      ],
    };

    const res = solveCombinatorialMilp(problem);
    expect(res.feasible).toBe(true);
    // Cannot pick both duke_yes and cornell_yes; picks higher-value duke_yes
    expect(res.assignment.duke_yes + res.assignment.cornell_yes).toBeLessThanOrEqual(1);
    expect(res.assignment.duke_yes).toBe(1);
    expect(res.assignment.duke_no).toBe(0);
    expect(res.assignment.cornell_yes).toBe(0);
    expect(res.assignment.cornell_no).toBe(1);
    expect(res.objectiveValue).toBeCloseTo(0.70, 5);
  });

  it('solves PA Trump vs Republican +5% implication MILP (z_child <= z_parent)', () => {
    // "Trump wins PA by 5%+" (child) IMPLIES "Republican wins PA" (parent)
    // Even if rep_no has high reward, picking trump_5plus forces rep_yes = 1
    const problem: CombinatorialMilpProblem = {
      markets: [
        { marketId: 'pa_trump_5plus', conditionIds: ['trump_5plus_yes', 'trump_5plus_no'] },
        { marketId: 'pa_rep', conditionIds: ['rep_yes', 'rep_no'] },
      ],
      objective: {
        trump_5plus_yes: 0.90,
        trump_5plus_no: 0.0,
        rep_yes: 0.10,
        rep_no: 0.50,
      },
      logicalConstraints: [
        { type: 'IMPLICATION', child: 'trump_5plus_yes', parent: 'rep_yes' },
      ],
    };

    const res = solveCombinatorialMilp(problem);
    expect(res.feasible).toBe(true);
    // Implication holds: trump_5plus_yes <= rep_yes
    expect(res.assignment.trump_5plus_yes).toBeLessThanOrEqual(res.assignment.rep_yes);
    expect(res.assignment.trump_5plus_yes).toBe(1);
    expect(res.assignment.rep_yes).toBe(1);
    expect(res.assignment.rep_no).toBe(0);
    expect(res.objectiveValue).toBeCloseTo(1.0, 5);
  });

  it('uses 2026 CLOB V2 parabolic fees instead of flat 2% in cross-market detector', () => {
    // At extreme prices (0.05 / 0.90), parabolic fee is much smaller than flat 0.02
    const extremeFee = computeClobV2BinaryFee(0.05, 0.90, DEFAULT_CLOB_V2_FEE_SCHEDULE);
    const midFee = computeClobV2BinaryFee(0.50, 0.50, DEFAULT_CLOB_V2_FEE_SCHEDULE);
    expect(extremeFee).toBeLessThan(midFee);
    expect(extremeFee).toBeLessThan(0.01);
    expect(midFee).toBeCloseTo(0.02, 6);

    const edge = computeEdge({
      marketId: 'M_PARABOLIC',
      question: 'Extreme price binary market',
      yesPrice: 0.05,
      noPrice: 0.90,
      liquidity: 500,
    });
    expect(edge).toBeCloseTo(0.05 - extremeFee, 6);

    const emptyGraph: DependencyGraph = {
      relationships: [],
      marketCount: 1,
      updatedAt: Date.now(),
    };
    const detected = detectCrossMarketArbitrage(
      [
        {
          marketId: 'M_PARABOLIC',
          question: 'Extreme price binary market',
          yesPrice: 0.05,
          noPrice: 0.90,
          liquidity: 500,
        },
      ],
      emptyGraph,
      { budgetUsdc: 500, minEdgeThreshold: 0.02 },
    );

    expect(detected.basket).not.toBeNull();
    expect(detected.basket!.positions).toHaveLength(2);
    const yesPos = detected.basket!.positions.find(p => p.side === 'YES');
    const noPos = detected.basket!.positions.find(p => p.side === 'NO');
    expect(yesPos!.size / 0.05).toBeCloseTo(noPos!.size / 0.90, 6);
  });
});

// ── 2. Qwen 3-Check Human-Gated Dependency Screener Tests ────────────────────

describe('Pillar B — Qwen 3-Check Human-Gated Dependency Screener', () => {
  const marketA: ScreenerMarket = {
    marketId: 'pa_trump_5plus',
    question: 'Does Trump win PA by 5%+?',
    conditions: [
      { id: 'A_YES', label: 'Trump +5% YES', price: 0.62 },
      { id: 'A_NO', label: 'Trump +5% NO', price: 0.38 },
    ],
  };

  const marketB: ScreenerMarket = {
    marketId: 'pa_rep',
    question: 'Does Republican win PA?',
    conditions: [
      { id: 'B_YES', label: 'Republican YES', price: 0.50 },
      { id: 'B_NO', label: 'Republican NO', price: 0.50 },
    ],
  };

  it('passes all 3 checks for valid implication with >$0.05 arbitrage violation and enforces human approval gate', async () => {
    // Valid joint outcomes: (A_YES, B_YES), (A_NO, B_YES), (A_NO, B_NO) -> 3 < 4
    // A_YES implies B_YES, and p(A_YES)=0.62 > p(B_YES)=0.50 + fee + 0.05
    const mockLlm = vi.fn(async () =>
      JSON.stringify({
        validCombinations: [
          { A_YES: true, A_NO: false, B_YES: true, B_NO: false },
          { A_YES: false, A_NO: true, B_YES: true, B_NO: false },
          { A_YES: false, A_NO: true, B_YES: false, B_NO: true },
        ],
      }),
    );

    const manifest = await screenMarketDependencies([{ marketA, marketB }], {
      llmClient: mockLlm,
    });

    expect(manifest.requiresHumanApproval).toBe(true);
    expect(manifest.autoExecuteAllowed).toBe(false);
    expect(manifest.entries).toHaveLength(1);

    const entry = manifest.entries[0]!;
    expect(entry.checks.singleTruePerMarket).toBe(true);
    expect(entry.checks.dependencyExists).toBe(true);
    expect(entry.checks.arbitrageConditionMet).toBe(true);
    expect(entry.passedAllChecks).toBe(true);
    expect(entry.approved).toBe(false);

    // Human gate strictly rejects unapproved entries
    expect(filterApprovedDependencies(manifest)).toHaveLength(0);

    // Once explicitly approved by human, filterApprovedDependencies accepts it
    entry.approved = true;
    expect(filterApprovedDependencies(manifest)).toHaveLength(1);
  });

  it('rejects invalid multi-TRUE combinations (Check 1 failure)', async () => {
    const mockLlm = vi.fn(async () =>
      JSON.stringify({
        validCombinations: [
          { A_YES: true, A_NO: true, B_YES: true, B_NO: false },
        ],
      }),
    );

    const manifest = await screenMarketDependencies([{ marketA, marketB }], {
      llmClient: mockLlm,
    });

    const entry = manifest.entries[0]!;
    expect(entry.checks.singleTruePerMarket).toBe(false);
    expect(entry.passedAllChecks).toBe(false);

    // Even if someone forces approved=true, failed checks are still rejected
    entry.approved = true;
    expect(filterApprovedDependencies(manifest)).toHaveLength(0);
  });

  it('rejects independent n*m pairs (Check 2 failure)', async () => {
    const mockLlm = vi.fn(async () =>
      JSON.stringify({
        validCombinations: [
          { A_YES: true, A_NO: false, B_YES: true, B_NO: false },
          { A_YES: true, A_NO: false, B_YES: false, B_NO: true },
          { A_YES: false, A_NO: true, B_YES: true, B_NO: false },
          { A_YES: false, A_NO: true, B_YES: false, B_NO: true },
        ],
      }),
    );

    const manifest = await screenMarketDependencies([{ marketA, marketB }], {
      llmClient: mockLlm,
    });

    const entry = manifest.entries[0]!;
    expect(entry.checks.singleTruePerMarket).toBe(true);
    expect(entry.checks.dependencyExists).toBe(false);
    expect(entry.passedAllChecks).toBe(false);
  });
});

// ── 3. Parallel POST /orders Batch Transport Tests ───────────────────────────

describe('Pillar B — CLOB V2 Parallel POST /orders Batch Transport', () => {
  const samplePayload: ClobV2TransportPayload = {
    deferExec: false,
    postOnly: false,
    owner: 'owner-key-1',
    orderType: 'GTC',
    order: {
      salt: 123456,
      maker: '0x1111111111111111111111111111111111111111',
      signer: '0x1111111111111111111111111111111111111111',
      tokenId: '1001',
      makerAmount: '50000000',
      takerAmount: '100000000',
      side: 'BUY',
      signatureType: 0,
      timestamp: '1700000000',
      expiration: '0',
      metadata: '0x',
      builder: '0x0000000000000000000000000000000000000000',
      signature: '0xdeadbeef',
    },
  };

  it('blocks batch submission by default with BATCH_DISABLED_PAPER_SAFE and makes zero HTTP calls', async () => {
    const fetchMock = vi.fn();
    const res = await postOrdersBatch([samplePayload, samplePayload], {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.submitted).toBe(false);
    expect(res.status).toBe('BATCH_DISABLED_PAPER_SAFE');
    expect(res.results).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submits parallel POST /orders batch when explicitly enabled and normalizes per-leg statuses', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { orderID: 'ord-yes-1', status: 'matched' },
        { orderID: 'ord-no-2', status: 'rejected', errorMsg: 'INSUFFICIENT_BALANCE' },
      ],
    }));

    const res = await postOrdersBatch([samplePayload, samplePayload], {
      enableBatchSubmission: true,
      baseUrl: 'https://clob.polymarket.com',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://clob.polymarket.com/orders');
    expect(init.method).toBe('POST');

    expect(res.submitted).toBe(true);
    expect(res.status).toBe('SUBMITTED');
    expect(res.results).toEqual([
      { index: 0, orderId: 'ord-yes-1', status: 'MATCHED' },
      { index: 1, orderId: 'ord-no-2', status: 'REJECTED', errorMsg: 'INSUFFICIENT_BALANCE' },
    ]);
  });
});

// ── 4. Polygon CTF Event Decoder & Offline-Safe Env Tests ────────────────────

describe('Pillar B — Polygon CTF Event Decoder', () => {
  const iface = new ethers.Interface(CTF_EVENT_ABI);

  it('exports the canonical Polygon CTF contract address', () => {
    expect(POLYGON_CTF_CONTRACT_ADDRESS).toBe('0x4D97DCd97eC945f40cF65F87097ACe5EA0476045');
  });

  it('decodes OrderFilled logs deterministically', () => {
    const orderHash = ethers.id('order-1');
    const maker = '0x1111111111111111111111111111111111111111';
    const taker = '0x2222222222222222222222222222222222222222';
    const encoded = iface.encodeEventLog('OrderFilled', [
      orderHash,
      maker,
      taker,
      101n,
      202n,
      50_000_000n,
      100_000_000n,
      250_000n,
    ]);

    const decoded = decodeCtfLog({
      topics: encoded.topics,
      data: encoded.data,
      blockNumber: 60_000_001,
    });

    expect(decoded).toEqual({
      eventName: 'OrderFilled',
      orderHash,
      maker,
      taker,
      makerAssetId: '101',
      takerAssetId: '202',
      makerAmountFilled: '50000000',
      takerAmountFilled: '100000000',
      fee: '250000',
      blockNumber: 60_000_001,
    });
  });

  it('decodes PositionSplit logs deterministically', () => {
    const stakeholder = '0x3333333333333333333333333333333333333333';
    const collateral = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
    const parentCollectionId = ethers.ZeroHash;
    const conditionId = ethers.id('condition-split-1');
    const encoded = iface.encodeEventLog('PositionSplit', [
      stakeholder,
      collateral,
      parentCollectionId,
      conditionId,
      [1n, 2n],
      10_000_000n,
    ]);

    const decoded = decodeCtfLog({ topics: encoded.topics, data: encoded.data });
    expect(decoded).toEqual({
      eventName: 'PositionSplit',
      stakeholder,
      collateralToken: collateral,
      parentCollectionId,
      conditionId,
      partition: ['1', '2'],
      amount: '10000000',
    });
  });

  it('decodes PositionsMerge logs deterministically', () => {
    const stakeholder = '0x4444444444444444444444444444444444444444';
    const collateral = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
    const parentCollectionId = ethers.ZeroHash;
    const conditionId = ethers.id('condition-merge-1');
    const encoded = iface.encodeEventLog('PositionsMerge', [
      stakeholder,
      collateral,
      parentCollectionId,
      conditionId,
      [1n, 2n],
      25_000_000n,
    ]);

    const decoded = decodeCtfLog({ topics: encoded.topics, data: encoded.data });
    expect(decoded).toEqual({
      eventName: 'PositionsMerge',
      stakeholder,
      collateralToken: collateral,
      parentCollectionId,
      conditionId,
      partition: ['1', '2'],
      amount: '25000000',
    });
  });

  it('returns null gracefully when ALCHEMY_POLYGON_RPC is unset (offline-safe)', () => {
    const listener = CtfEventListener.fromEnv(POLYGON_CTF_CONTRACT_ADDRESS, {});
    expect(listener).toBeNull();
  });

  it('passes multi-contract CTF + Exchange address array to provider.getLogs by default', async () => {
    const getLogs = vi.fn(async () => []);
    const mockProvider = { getLogs } as unknown as ethers.Provider;
    const listener = new CtfEventListener(mockProvider);
    await listener.pollCtfEvents(100, 200);

    expect(getLogs).toHaveBeenCalledTimes(1);
    const filterArg = getLogs.mock.calls[0]?.[0] as { address: string | string[] };
    expect(filterArg.address).toEqual([
      POLYGON_CTF_CONTRACT_ADDRESS,
      POLYGON_CTF_EXCHANGE_ADDRESS,
      POLYGON_NEGRISK_CTF_EXCHANGE_ADDRESS,
    ]);
    expect(DEFAULT_CTF_EVENT_CONTRACTS).toHaveLength(3);
  });
});
