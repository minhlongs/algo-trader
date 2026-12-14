import { describe, it, expect } from 'vitest';
import { evaluateGraduationGates, type GraduationTradeInput } from '../../paper-recorder/poly-graduation-gate';
import {
  ZERO_BUILDER_CODE,
  ZERO_METADATA_BYTES32,
  type ClobV2SignedOrder,
} from '../clob-v2-order-surface';
import { LiveClobPostOnlyAdapter } from '../poly-live-clob-post-only-adapter';

function makeSignedOrder(
  overrides: {
    tokenId?: string;
    side?: 'BUY' | 'SELL';
    price?: number;
    size?: number;
    makerAmount?: string;
    takerAmount?: string;
    builder?: string;
    postOnly?: boolean;
  } = {},
): ClobV2SignedOrder {
  const tokenId = overrides.tokenId ?? 'tok-1';
  const side = overrides.side ?? 'BUY';
  const price = overrides.price ?? 0.55;
  const size = overrides.size ?? 20;
  const collateralMicro = String(Math.round(price * size * 1e6));
  const sharesMicro = String(Math.round(size * 1e6));
  const maker = '0x1111111111111111111111111111111111111111';
  return {
    order: {
      tokenId,
      side,
      price,
      size,
      tickSize: 0.01,
      orderType: 'GTC',
      postOnly: overrides.postOnly ?? true,
      expiration: 0,
    },
    signedMessage: {
      salt: '123456789',
      maker,
      signer: maker,
      tokenId,
      makerAmount: overrides.makerAmount ?? (side === 'BUY' ? collateralMicro : sharesMicro),
      takerAmount: overrides.takerAmount ?? (side === 'BUY' ? sharesMicro : collateralMicro),
      side: side === 'BUY' ? 0 : 1,
      signatureType: 0,
      timestamp: '1797200000',
      metadata: ZERO_METADATA_BYTES32,
      builder: overrides.builder ?? ZERO_BUILDER_CODE,
    },
    signature: '0xdeadbeef',
    maker,
    signer: maker,
    orderHash: '0xabcdef',
  };
}

function makeGraduatedEval() {
  const base = Date.parse('2026-12-14T10:00:00Z');
  const trades: GraduationTradeInput[] = Array.from({ length: 50 }, (_, i) => {
    const outcome = (i % 5 === 0 ? 0 : 1) as 0 | 1;
    return {
      mode: 'active',
      status: 'closed',
      strategy: i % 2 === 0 ? 'weather-metar' : 'cross-venue-price-transfer',
      created_at: base + i * 60_000,
      closed_at: base + (i + 1) * 60_000,
      pnl: outcome === 1 ? 8 : -10,
      clv_bps: 90,
      est_prob: outcome === 1 ? 0.85 : 0.35,
      entry_price: 0.55,
      side: 'YES',
      resolved_outcome: outcome,
    };
  });
  return evaluateGraduationGates(trades, { cleanEpochSinceMs: base });
}

describe('Sprint 3 (95% -> 100%): LiveClobPostOnlyAdapter Fail-Closed Gates & 3 Chaos Drills', () => {
  it('blocks live orders fail-closed when LIVE_TRADING_ENABLED=false OR graduation N < 50', async () => {
    let transportCalls = 0;
    const paperLocked = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: false,
      owner: 'owner-1',
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => { transportCalls += 1; return { ok: true, orderId: 'o1' }; },
      cancelAllTransport: async () => ({ ok: true }),
    });
    const r1 = await paperLocked.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 11, signedOrder: makeSignedOrder(),
    });
    expect(r1.accepted).toBe(false);
    expect(r1.reason).toContain('PAPER_MODE_LOCKED');
    expect(transportCalls).toBe(0);

    const ungraduated = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      graduationProvider: () => evaluateGraduationGates([]),
      submitTransport: async () => { transportCalls += 1; return { ok: true, orderId: 'o2' }; },
      cancelAllTransport: async () => ({ ok: true }),
    });
    const r2 = await ungraduated.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 11, signedOrder: makeSignedOrder(),
    });
    expect(r2.accepted).toBe(false);
    expect(r2.reason).toContain('GRADUATION_LOCKED');
    expect(transportCalls).toBe(0);
  });

  it('enforces BUY & SELL postOnly crossing checks, Canary stake cap ($15), signedOrder integrity, and NaN option safety', async () => {
    const adapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      maxCanaryStakeUsd: Number.NaN, // must fall back to 15, NOT disable cap
      maxDailyLossUsd: Number.NaN,
      maxDriftShares: Number.NaN,
      graduationProvider: makeGraduatedEval,
      submitTransport: async (payload) => ({ ok: payload.postOnly === true && payload.orderType === 'GTC', orderId: 'ord-1' }),
      cancelAllTransport: async () => ({ ok: true }),
    });

    // BUY crossing
    const crossingBuy = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.58, bestAsk: 0.58, sizeUsd: 11, signedOrder: makeSignedOrder(),
    });
    expect(crossingBuy.accepted).toBe(false);
    expect(crossingBuy.reason).toContain('POST_ONLY_WOULD_CROSS');

    // SELL crossing (limitPrice <= bestBid)
    const crossingSell = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'SELL', limitPrice: 0.50, bestBid: 0.52, bestAsk: 0.55, sizeUsd: 10,
      signedOrder: makeSignedOrder({ side: 'SELL', price: 0.50, size: 20 }),
    });
    expect(crossingSell.accepted).toBe(false);
    expect(crossingSell.reason).toContain('POST_ONLY_WOULD_CROSS');

    // Valid passive SELL (limitPrice > bestBid)
    const validSell = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'SELL', limitPrice: 0.55, bestBid: 0.52, sizeUsd: 11,
      signedOrder: makeSignedOrder({ side: 'SELL', price: 0.55, size: 20 }),
    });
    expect(validSell.accepted).toBe(true);

    // Oversized stake blocked even when maxCanaryStakeUsd was NaN
    const oversized = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 20, signedOrder: makeSignedOrder(),
    });
    expect(oversized.accepted).toBe(false);
    expect(oversized.reason).toContain('CANARY_STAKE_CAP');

    // Tampered signedOrder (mismatched makerAmount = $1000) rejected fail-closed
    const tampered = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 11,
      signedOrder: makeSignedOrder({ makerAmount: '1000000000' }),
    });
    expect(tampered.accepted).toBe(false);
    expect(tampered.reason).toContain('SIGNED_ORDER_MISMATCH');

    // Valid passive BUY
    const ok = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 11, signedOrder: makeSignedOrder(),
    });
    expect(ok.accepted).toBe(true);
    expect(ok.orderId).toBe('ord-1');
    expect(ok.payload?.postOnly).toBe(true);
    expect(ok.payload?.orderType).toBe('GTC');
  });

  it('Chaos Drill 1 (Network Drop): Dead-Man Switch triggers cancelAll < 30s on timeout OR 2 missed heartbeats', async () => {
    let now = 1_000_000;
    const cancelReasons: string[] = [];
    const adapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      deadmanTimeoutMs: 25_000,
      nowMs: () => now,
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => ({ ok: true, orderId: 'o1' }),
      cancelAllTransport: async (reason) => { cancelReasons.push(reason); return { ok: true, cancelledCount: 3 }; },
    });

    now += 26_000; // 26s without heartbeat (< 30s SLA)
    const dm = await adapter.checkDeadManSwitch(now);
    expect(dm.triggered).toBe(true);
    expect(dm.cancelledAll).toBe(true);
    expect(dm.halted).toBe(true);
    expect(dm.heartbeatAgeMs).toBeLessThan(30_000);
    expect(cancelReasons[0]).toContain('DEADMAN_HEARTBEAT_TIMEOUT');

    const blocked = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 11, signedOrder: makeSignedOrder(),
    });
    expect(blocked.accepted).toBe(false);
    expect(blocked.reason).toContain('ADAPTER_HALTED');

    // Separate adapter verifying 2 consecutive missed heartbeats also trigger Dead-Man Switch
    const adapter2 = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      maxMissedHeartbeats: 2,
      nowMs: () => now,
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => ({ ok: true, orderId: 'o1' }),
      cancelAllTransport: async () => ({ ok: true }),
    });
    expect((await adapter2.recordHeartbeatMiss(now)).triggered).toBe(false);
    const miss2 = await adapter2.recordHeartbeatMiss(now);
    expect(miss2.triggered).toBe(true);
    expect(miss2.reason).toContain('DEADMAN_MISSED_HEARTBEATS');
  });

  it('Chaos Drill 2 (Position Drift): Reconciliation mismatch or fetch failure auto-halts and fires cancelAll', async () => {
    const cancelReasons: string[] = [];
    const adapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => ({ ok: true, orderId: 'o1' }),
      cancelAllTransport: async (reason) => { cancelReasons.push(reason); return { ok: true }; },
      fetchExchangePositions: async () => ({ 'tok-1': 20, 'tok-rogue': 15 }),
    });

    const rec = await adapter.reconcileWithExchange({ 'tok-1': 20 });
    expect(rec.ok).toBe(false);
    expect(rec.halted).toBe(true);
    expect(rec.cancelledAll).toBe(true);
    expect(rec.mismatches).toHaveLength(1);
    expect(rec.mismatches[0]!.tokenId).toBe('tok-rogue');
    expect(cancelReasons[0]).toContain('RECONCILIATION_MISMATCH');

    const failingRec = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => ({ ok: true }),
      cancelAllTransport: async () => ({ ok: true }),
      fetchExchangePositions: async () => { throw new Error('exchange 503'); },
    });
    const recErr = await failingRec.reconcileWithExchange({ 'tok-1': 20 });
    expect(recErr.ok).toBe(false);
    expect(recErr.halted).toBe(true);
    expect(recErr.cancelledAll).toBe(true);
  });

  it('Chaos Drill 3 (Hard Daily-Loss Kill-Switch): Breaching -$25 daily loss or corrupt PnL halts and fires cancelAll', async () => {
    const cancelReasons: string[] = [];
    const adapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      maxDailyLossUsd: 25,
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => ({ ok: true, orderId: 'o1' }),
      cancelAllTransport: async (reason) => { cancelReasons.push(reason); return { ok: true }; },
    });

    const res = await adapter.updateDailyPnl(-18, -9); // -$27 <= -$25
    expect(res.halted).toBe(true);
    expect(res.cancelledAll).toBe(true);
    expect(cancelReasons[0]).toContain('DAILY_LOSS_LIMIT_BREACHED');

    const blocked = await adapter.submitPostOnlyMakerOrder({
      tokenId: 'tok-1', side: 'BUY', limitPrice: 0.55, bestAsk: 0.58, sizeUsd: 11, signedOrder: makeSignedOrder(),
    });
    expect(blocked.accepted).toBe(false);
    expect(blocked.reason).toContain('ADAPTER_HALTED');

    const corruptAdapter = new LiveClobPostOnlyAdapter({
      liveTradingEnabled: true,
      owner: 'owner-1',
      graduationProvider: makeGraduatedEval,
      submitTransport: async () => ({ ok: true }),
      cancelAllTransport: async () => ({ ok: true }),
    });
    const corrupt = await corruptAdapter.updateDailyPnl(Number.NaN, 0);
    expect(corrupt.halted).toBe(true);
    expect(corrupt.cancelledAll).toBe(true);
  });
});
