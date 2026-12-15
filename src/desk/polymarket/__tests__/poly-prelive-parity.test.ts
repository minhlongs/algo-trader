import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GraduationEvaluation } from '../../paper-recorder/poly-graduation-gate';
import { ZERO_BUILDER_CODE, type ClobV2OrderIntent, type ClobV2SignedOrder } from '../clob-v2-order-surface';
import { PolyAutoRedeemWorker } from '../poly-auto-redeem-worker';
import { PolyExecutionRouter } from '../poly-execution-router';
import {
  fetchPolymarketGeoblockStatus,
  LiveClobPostOnlyAdapter,
} from '../poly-live-clob-post-only-adapter';
import { PolyLiveOrdersStore } from '../poly-live-orders-store';
import { createPolyDaemonExecutionRuntime } from '../poly-live-daemon-wiring';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'poly-prelive-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PASSING_GRADUATION: GraduationEvaluation = {
  passed: true,
  passedCount: 7,
  totalGates: 7,
  resolvedN: 60,
  summary: '7/7 PASS',
  gates: [],
} as unknown as GraduationEvaluation;

function makeSignedOrder(intent: ClobV2OrderIntent): ClobV2SignedOrder {
  const sharesMicro = Math.round(intent.size * 1e6);
  const collMicro = Math.round(intent.size * intent.price * 1e6);
  return {
    order: {
      tokenId: intent.tokenId,
      side: intent.side,
      price: intent.price,
      size: intent.size,
      tickSize: intent.tickSize,
      orderType: 'GTC',
      postOnly: true,
      builderCode: ZERO_BUILDER_CODE,
    },
    signature: '0xdeadbeef',
    signedMessage: {
      salt: '1',
      maker: '0x1111111111111111111111111111111111111111',
      signer: '0x1111111111111111111111111111111111111111',
      taker: '0x0000000000000000000000000000000000000000',
      tokenId: intent.tokenId,
      makerAmount: String(intent.side === 'BUY' ? collMicro : sharesMicro),
      takerAmount: String(intent.side === 'BUY' ? sharesMicro : collMicro),
      expiration: '0',
      nonce: '0',
      feeRateBps: '0',
      side: intent.side === 'BUY' ? 0 : 1,
      signatureType: 0,
      builder: ZERO_BUILDER_CODE,
    },
  };
}

describe('PolyKit Pre-Live Execution Parity & Auto-Redeem', () => {
  it('fetchPolymarketGeoblockStatus fails closed on HTTP error or blocked=true', async () => {
    const okGeo = await fetchPolymarketGeoblockStatus(
      async () => new Response(JSON.stringify({ blocked: false, country: 'VN' }), { status: 200 }),
    );
    expect(okGeo.blocked).toBe(false);
    expect(okGeo.country).toBe('VN');

    const blockedGeo = await fetchPolymarketGeoblockStatus(
      async () => new Response(JSON.stringify({ blocked: true, country: 'US' }), { status: 200 }),
    );
    expect(blockedGeo.blocked).toBe(true);

    const errGeo = await fetchPolymarketGeoblockStatus(async () => {
      throw new Error('network down');
    });
    expect(errGeo.blocked).toBe(true);
    expect(errGeo.reason).toContain('GEOBLOCK_FETCH_ERROR');
  });

  it('LiveClobPostOnlyAdapter enforces per-market cap, total capital cap, geoblock, and USDC balance', async () => {
    const adapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: '0x1111111111111111111111111111111111111111',
      graduationProvider: () => PASSING_GRADUATION,
      maxCanaryStakeUsd: 20,
      maxPerMarketExposureUsd: 30,
      maxTotalDeployedCapitalUsd: 50,
      geoblockFetcher: async () => ({ blocked: false, country: 'VN', reason: 'ok' }),
      fetchAvailableUsdc: async () => 18,
      signOrder: async (intent) => makeSignedOrder(intent),
      submitTransport: async () => ({ ok: true, orderId: 'ord-1' }),
      cancelAllTransport: async () => ({ ok: true, cancelledCount: 0 }),
    });

    const mktCap = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
      currentMarketExposureUsd: 20,
    });
    expect(mktCap.accepted).toBe(false);
    expect(mktCap.reason).toContain('PER_MARKET_CAP');

    const totalCap = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
      currentTotalDeployedUsd: 40,
    });
    expect(totalCap.accepted).toBe(false);
    expect(totalCap.reason).toContain('TOTAL_CAPITAL_CAP');

    const usdcCap = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 20,
    });
    expect(usdcCap.accepted).toBe(false);
    expect(usdcCap.reason).toContain('INSUFFICIENT_USDC');

    const okRes = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
    });
    expect(okRes.accepted).toBe(true);
    expect(okRes.orderId).toBe('ord-1');
  });

  it('PolyLiveOrdersStore reconciles startup orders & blocks double-buys via PolyExecutionRouter', async () => {
    const dir = makeTempDir();
    const store = new PolyLiveOrdersStore(path.join(dir, 'live.db'));
    const killFlag = path.join(dir, 'KILL_ALL.flag');

    const adapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: '0x1111111111111111111111111111111111111111',
      graduationProvider: () => PASSING_GRADUATION,
      maxCanaryStakeUsd: 20,
      signOrder: async (intent) => makeSignedOrder(intent),
      submitTransport: async () => ({ ok: true, orderId: 'ex-ord-1' }),
      cancelAllTransport: async () => ({ ok: true, cancelledCount: 0 }),
    });

    const router = new PolyExecutionRouter({
      executionMode: 'live',
      globalKillFlagPath: killFlag,
      licenseCheck: () => ({ allowEntries: true, reason: 'ok' }),
      liveAdapter: adapter,
      liveOrdersStore: store,
      paperSubmit: async () => ({ accepted: true, reason: 'paper' }),
    });

    // Blocked before startup reconciliation
    const preRecon = await router.submitMakerOrder({
      conditionId: '0xcond1',
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
    });
    expect(preRecon.accepted).toBe(false);
    expect(preRecon.reason).toContain('STARTUP_RECONCILIATION_REQUIRED');

    // Clean startup reconciliation
    const recon = await store.reconcileOnStartup({
      fetchExchangeOpenOrders: async () => [],
      fetchOnChainBalances: async () => ({}),
      localPositions: {},
    });
    expect(recon.ok).toBe(true);
    router.markStartupReconciled(recon.ok);

    // First live order succeeds & persists to live_orders
    const first = await router.submitMakerOrder({
      conditionId: '0xcond1',
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
    });
    expect(first.accepted).toBe(true);
    expect(store.hasActiveOrderForCondition('0xcond1')).toBe(true);

    // Duplicate order on same conditionId is blocked fail-closed
    const dup = await router.submitMakerOrder({
      conditionId: '0xcond1',
      tokenId: 'tok-1',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
    });
    expect(dup.accepted).toBe(false);
    expect(dup.reason).toContain('DUPLICATE_LIVE_ORDER_BLOCKED');

    // Global KILL_ALL.flag blocks immediately
    fs.writeFileSync(killFlag, 'kill\n');
    const killed = await router.submitMakerOrder({
      conditionId: '0xcond2',
      tokenId: 'tok-2',
      side: 'BUY',
      limitPrice: 0.4,
      bestAsk: 0.42,
      sizeUsd: 15,
    });
    expect(killed.accepted).toBe(false);
    expect(killed.reason).toContain('GLOBAL_KILL_SWITCH_ACTIVE');
    store.close();
  });

  it('PolyAutoRedeemWorker defaults to dryRun, respects KILL_ALL.flag, and redeems when armed', async () => {
    const dir = makeTempDir();
    const killFlag = path.join(dir, 'KILL_ALL.flag');
    const positions = [
      { conditionId: '0xwin1', tokenId: 'tok-w1', winningShares: 25, estimatedPayoutUsd: 25 },
      { conditionId: '0xdust', tokenId: 'tok-d1', winningShares: 0.2, estimatedPayoutUsd: 0.2 },
    ];

    let submitCount = 0;
    const dryWorker = new PolyAutoRedeemWorker({
      dryRun: true,
      globalKillFlagPath: killFlag,
      listRedeemable: async () => positions,
      submitRedeem: async () => {
        submitCount += 1;
        return { ok: true, txHash: '0xtx1' };
      },
    });
    const dryReport = await dryWorker.runOnce();
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.redeemed).toBe(0);
    expect(dryReport.totalPayoutUsd).toBe(25);
    expect(submitCount).toBe(0);

    const liveWorker = new PolyAutoRedeemWorker({
      dryRun: false,
      globalKillFlagPath: killFlag,
      listRedeemable: async () => positions,
      submitRedeem: async () => {
        submitCount += 1;
        return { ok: true, txHash: '0xtx1' };
      },
    });
    const liveReport = await liveWorker.runOnce();
    expect(liveReport.redeemed).toBe(1);
    expect(liveReport.txHashes).toEqual(['0xtx1']);
    expect(submitCount).toBe(1);

    fs.writeFileSync(killFlag, 'kill\n');
    const killedReport = await liveWorker.runOnce();
    expect(killedReport.skippedReason).toContain('GLOBAL_KILL_SWITCH_ACTIVE');
    expect(killedReport.redeemed).toBe(0);
  });

  it('5. createPolyDaemonExecutionRuntime defaults to paper/dryRun and wires live startup reconcile + emergencyCancelAll', async () => {
    const dir = makeTempDir();
    const killFlag = path.join(dir, 'KILL_ALL.flag');

    const paperRt = createPolyDaemonExecutionRuntime({
      repoRoot: dir,
      executionMode: 'live',
      liveTradingEnabled: false, // 2-lock forces paper
      globalKillFlagPath: killFlag,
      licenseCheck: () => ({ allowEntries: true, reason: 'ok' }),
    });
    expect(paperRt.mode).toBe('paper');
    expect(paperRt.liveOrdersStore).toBeNull();
    expect(await paperRt.reconcileStartup()).toBeNull();
    const dryRedeem = await paperRt.runAutoRedeemPass();
    expect(dryRedeem.dryRun).toBe(true);
    paperRt.close();

    const liveDbPath = path.join(dir, 'live-orders.db');
    const unconfiguredRt = createPolyDaemonExecutionRuntime({
      repoRoot: dir,
      executionMode: 'live',
      liveTradingEnabled: true,
      globalKillFlagPath: killFlag,
      liveOrdersDbPath: liveDbPath,
      licenseCheck: () => ({ allowEntries: true, reason: 'ok' }),
    });
    try {
      const failClosedRec = await unconfiguredRt.reconcileStartup();
      expect(failClosedRec?.ok).toBe(false);
      expect(failClosedRec?.reason).toBe('RECONCILE_FETCHERS_UNCONFIGURED');
    } finally {
      unconfiguredRt.close();
    }

    const liveRt = createPolyDaemonExecutionRuntime({
      repoRoot: dir,
      executionMode: 'live',
      liveTradingEnabled: true,
      globalKillFlagPath: killFlag,
      liveOrdersDbPath: liveDbPath,
      licenseCheck: () => ({ allowEntries: true, reason: 'ok' }),
      fetchExchangeOpenOrders: async () => [],
      fetchOnChainBalances: async () => ({}),
    });
    try {
      expect(liveRt.mode).toBe('live');
      expect(liveRt.liveOrdersStore).not.toBeNull();
      const rec = await liveRt.reconcileStartup();
      expect(rec).not.toBeNull();
      expect(rec?.ok).toBe(true);
      expect(rec?.orphanedExchangeOrders).toEqual([]);
      const cancelRes = await liveRt.emergencyCancelAll('test_halt');
      expect(cancelRes.cancelledCount).toBe(0);
    } finally {
      liveRt.close();
    }
  });
});
