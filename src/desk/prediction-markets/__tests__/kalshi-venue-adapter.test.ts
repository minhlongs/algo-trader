import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  KALSHI_CAPABILITIES,
  POLYMARKET_CAPABILITIES,
  KalshiVenueAdapter,
  buildComplementaryBinaryBook,
  calculateKalshiFeeUsdc,
  signKalshiRequest,
  verifyKalshiSignature,
} from '../index';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('Binary venue capabilities', () => {
  it('distinguishes on-chain Polymarket settlement from off-chain Kalshi settlement', () => {
    expect(POLYMARKET_CAPABILITIES.venue).toBe('polymarket');
    expect(POLYMARKET_CAPABILITIES.onChainSettlement).toBe(true);
    expect(POLYMARKET_CAPABILITIES.priceTick).toBe(0.01);

    expect(KALSHI_CAPABILITIES.venue).toBe('kalshi');
    expect(KALSHI_CAPABILITIES.onChainSettlement).toBe(false);
    expect(KALSHI_CAPABILITIES.priceTick).toBe(0.01);
    expect(KALSHI_CAPABILITIES.minOrderSize).toBe(1);
  });
});

describe('Kalshi RSA-PSS SHA-256 signer', () => {
  it('signs and verifies round-trip while stripping query strings', () => {
    const timestampMs = 1765900000000;
    const headers = signKalshiRequest({
      apiKeyId: 'test-key-id',
      privateKeyPem: privateKey,
      method: 'get',
      path: '/trade-api/v2/portfolio/orders?status=resting&limit=50',
      timestampMs,
    });

    expect(headers['KALSHI-ACCESS-KEY']).toBe('test-key-id');
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe(String(timestampMs));
    expect(headers['KALSHI-ACCESS-SIGNATURE'].length).toBeGreaterThan(20);

    const validWithoutQuery = verifyKalshiSignature({
      publicKeyPem: publicKey,
      method: 'GET',
      path: '/trade-api/v2/portfolio/orders',
      timestampMs,
      signatureBase64: headers['KALSHI-ACCESS-SIGNATURE'],
    });
    expect(validWithoutQuery).toBe(true);

    const validWithDifferentQuery = verifyKalshiSignature({
      publicKeyPem: publicKey,
      method: 'GET',
      path: '/trade-api/v2/portfolio/orders?cursor=abc',
      timestampMs,
      signatureBase64: headers['KALSHI-ACCESS-SIGNATURE'],
    });
    expect(validWithDifferentQuery).toBe(true);
  });

  it('rejects tampered method, path, or timestamp', () => {
    const timestampMs = 1765900000000;
    const headers = signKalshiRequest({
      apiKeyId: 'test-key-id',
      privateKeyPem: privateKey,
      method: 'POST',
      path: '/trade-api/v2/portfolio/orders',
      timestampMs,
    });

    expect(
      verifyKalshiSignature({
        publicKeyPem: publicKey,
        method: 'DELETE',
        path: '/trade-api/v2/portfolio/orders',
        timestampMs,
        signatureBase64: headers['KALSHI-ACCESS-SIGNATURE'],
      }),
    ).toBe(false);

    expect(
      verifyKalshiSignature({
        publicKeyPem: publicKey,
        method: 'POST',
        path: '/trade-api/v2/portfolio/orders',
        timestampMs: timestampMs + 1,
        signatureBase64: headers['KALSHI-ACCESS-SIGNATURE'],
      }),
    ).toBe(false);
  });

  it('fails closed on missing credentials or invalid timestamp', () => {
    expect(() =>
      signKalshiRequest({ apiKeyId: '', privateKeyPem: privateKey, method: 'GET', path: '/x' }),
    ).toThrow(/apiKeyId/);
    expect(() =>
      signKalshiRequest({ apiKeyId: 'k', privateKeyPem: '', method: 'GET', path: '/x' }),
    ).toThrow(/privateKeyPem/);
    expect(() =>
      signKalshiRequest({
        apiKeyId: 'k',
        privateKeyPem: privateKey,
        method: 'GET',
        path: '/x',
        timestampMs: Number.NaN,
      }),
    ).toThrow(/timestampMs/);
    expect(() =>
      signKalshiRequest({
        apiKeyId: 'k',
        privateKeyPem: privateKey,
        method: 'GET',
        path: 'trade-api/v2/portfolio/orders',
      }),
    ).toThrow(/request path must start with \//);
  });
});

describe('Complementary binary orderbook normalization', () => {
  it('derives sorted YES asks from NO bids and NO asks from YES bids', () => {
    const book = buildComplementaryBinaryBook(
      [
        { price: 0.42, size: 10 },
        { price: 0.45, size: 25 },
        { price: 0, size: 5 },
      ],
      [
        { price: 0.53, size: 15 },
        { price: 0.50, size: 30 },
        { price: 1, size: 8 },
      ],
    );

    expect(book.yesBids).toEqual([
      { price: 0.45, size: 25 },
      { price: 0.42, size: 10 },
    ]);
    expect(book.yesAsks).toEqual([
      { price: 0.47, size: 15 },
      { price: 0.5, size: 30 },
    ]);
    expect(book.noBids).toEqual([
      { price: 0.53, size: 15 },
      { price: 0.5, size: 30 },
    ]);
    expect(book.noAsks).toEqual([
      { price: 0.55, size: 25 },
      { price: 0.58, size: 10 },
    ]);
  });

  it('normalizes Kalshi cents orderbook via getOrderBook', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          orderbook: {
            yes: [
              [42, 10],
              [45, 25],
            ],
            no: [
              [53, 15],
              [50, 30],
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const adapter = new KalshiVenueAdapter({ fetchFn: mockFetch, nowFn: () => 1765900000000 });
    const book = await adapter.getOrderBook('KXBTC-26DEC');

    expect(book.venue).toBe('kalshi');
    expect(book.instrumentId).toBe('KXBTC-26DEC');
    expect(book.yesBids).toEqual([
      { price: 0.45, size: 25 },
      { price: 0.42, size: 10 },
    ]);
    expect(book.yesAsks).toEqual([
      { price: 0.47, size: 15 },
      { price: 0.5, size: 30 },
    ]);
  });
});

describe('Kalshi parabolic fee calculator', () => {
  it('computes taker and maker fees accurately across edge probabilities', () => {
    // 0.07 * 10 * 0.5 * 0.5 = 0.175 -> ceil to cent = 0.18
    expect(calculateKalshiFeeUsdc(10, 0.5, false)).toBe(0.18);
    // 0.0175 * 10 * 0.5 * 0.5 = 0.04375 -> ceil to cent = 0.05
    expect(calculateKalshiFeeUsdc(10, 0.5, true)).toBe(0.05);
    // 0.07 * 10 * 0.1 * 0.9 = 0.063 -> ceil to cent = 0.07
    expect(calculateKalshiFeeUsdc(10, 0.1, false)).toBe(0.07);
    expect(calculateKalshiFeeUsdc(10, 0.9, false)).toBe(0.07);
    // IEEE-754 exact cent boundaries (avoid 7.000000000000001 -> 8 cent overcharge)
    expect(calculateKalshiFeeUsdc(4, 0.5, false)).toBe(0.07);
    expect(calculateKalshiFeeUsdc(8, 0.5, false)).toBe(0.14);
    // 0 contracts -> 0 fee
    expect(calculateKalshiFeeUsdc(0, 0.5, false)).toBe(0);
    expect(calculateKalshiFeeUsdc(10, 0, false)).toBe(0);
    expect(calculateKalshiFeeUsdc(10, 1, false)).toBe(0);
  });
});

describe('KalshiVenueAdapter execution modes', () => {
  it('defaults to paper mode and supports submit/cancel lifecycle', async () => {
    const adapter = new KalshiVenueAdapter({ nowFn: () => 1765900000000 });
    expect(adapter.getCapabilities().onChainSettlement).toBe(false);

    const ack = await adapter.submitOrder({
      instrumentId: 'PRES-2028-DEM',
      outcome: 'yes',
      side: 'buy',
      price: 0.5,
      quantity: 10,
      clientOrderId: 'cid-1',
    });

    expect(ack.status).toBe('accepted');
    expect(ack.orderId).toBe('kalshi-paper-1');
    expect(ack.feeUsdc).toBe(0.18);
    expect(ack.remainingQuantity).toBe(10);

    const cancelled = await adapter.cancelOrder(ack.orderId);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.remainingQuantity).toBe(0);

    const missing = await adapter.cancelOrder('unknown-id');
    expect(missing.status).toBe('rejected');
  });

  it('fails closed in live mode when credentials are missing or kill switch is active', async () => {
    const noCreds = new KalshiVenueAdapter({ mode: 'live' });
    await expect(
      noCreds.submitOrder({
        instrumentId: 'PRES-2028-DEM',
        outcome: 'yes',
        side: 'buy',
        price: 0.5,
        quantity: 1,
      }),
    ).rejects.toThrow(/missing API credentials/);

    const killed = new KalshiVenueAdapter({
      mode: 'live',
      apiKeyId: 'key-1',
      privateKeyPem: privateKey,
      isKillSwitchActive: () => true,
    });
    await expect(
      killed.submitOrder({
        instrumentId: 'PRES-2028-DEM',
        outcome: 'yes',
        side: 'buy',
        price: 0.5,
        quantity: 1,
      }),
    ).rejects.toThrow(/kill switch active/);
  });

  it('signs and dispatches exact REST payload in live mode when authorized', async () => {
    const timestampMs = 1765900000000;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            order: {
              order_id: 'kalshi-ord-42',
              client_order_id: 'cid-live-1',
              status: 'resting',
              remaining_count: 5,
              fill_count: 0,
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ order: { order_id: 'kalshi-ord-42' } }), { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = new KalshiVenueAdapter({
      mode: 'live',
      apiKeyId: 'live-key-id',
      privateKeyPem: privateKey,
      fetchFn: mockFetch,
      isKillSwitchActive: () => false,
      nowFn: () => timestampMs,
    });

    const ack = await adapter.submitOrder({
      instrumentId: 'KXBTC-26DEC',
      outcome: 'yes',
      side: 'buy',
      price: 0.55,
      quantity: 5,
      clientOrderId: 'cid-live-1',
    });

    expect(ack.orderId).toBe('kalshi-ord-42');
    expect(ack.status).toBe('accepted');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.elections.kalshi.com/trade-api/v2/portfolio/orders');
    expect(calls[0].init?.method).toBe('POST');

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers['KALSHI-ACCESS-KEY']).toBe('live-key-id');
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe(String(timestampMs));
    expect(
      verifyKalshiSignature({
        publicKeyPem: publicKey,
        method: 'POST',
        path: '/trade-api/v2/portfolio/orders',
        timestampMs,
        signatureBase64: headers['KALSHI-ACCESS-SIGNATURE'],
      }),
    ).toBe(true);

    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      ticker: 'KXBTC-26DEC',
      action: 'buy',
      side: 'yes',
      count: 5,
      type: 'limit',
      yes_price: 55,
      client_order_id: 'cid-live-1',
    });

    const cancelAck = await adapter.cancelOrder('kalshi-ord-42');
    expect(cancelAck.status).toBe('cancelled');
    expect(calls[1].url).toBe(
      'https://api.elections.kalshi.com/trade-api/v2/portfolio/orders/kalshi-ord-42',
    );
    expect(calls[1].init?.method).toBe('DELETE');
  });

  it('forwards post_only and mapped time_in_force in live POST body', async () => {
    const calls: Array<{ init?: RequestInit }> = [];
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ init });
      return new Response(
        JSON.stringify({ order: { order_id: 'kalshi-ord-99', status: 'resting', remaining_count: 2, fill_count: 0 } }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const adapter = new KalshiVenueAdapter({
      mode: 'live',
      apiKeyId: 'live-key-id',
      privateKeyPem: privateKey,
      fetchFn: mockFetch,
      nowFn: () => 1765900000000,
    });

    await adapter.submitOrder({
      instrumentId: 'KXBTC-26DEC',
      outcome: 'no',
      side: 'sell',
      price: 0.45,
      quantity: 2,
      postOnly: true,
      timeInForce: 'fok',
    });

    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      ticker: 'KXBTC-26DEC',
      action: 'sell',
      side: 'no',
      count: 2,
      type: 'limit',
      no_price: 45,
      post_only: true,
      time_in_force: 'fill_or_kill',
    });
  });

  it('rejects sub-cent prices that round to 0 or 100 cents', async () => {
    const adapter = new KalshiVenueAdapter();
    await expect(
      adapter.submitOrder({
        instrumentId: 'KXBTC-26DEC',
        outcome: 'yes',
        side: 'buy',
        price: 0.001,
        quantity: 1,
      }),
    ).rejects.toThrow(/rounds outside \[1, 99\] cents/);

    await expect(
      adapter.submitOrder({
        instrumentId: 'KXBTC-26DEC',
        outcome: 'yes',
        side: 'buy',
        price: 0.999,
        quantity: 1,
      }),
    ).rejects.toThrow(/rounds outside \[1, 99\] cents/);
  });

  it('rejects path-traversal and empty IDs before invoking fetchFn', async () => {
    const mockFetch = vi.fn() as unknown as typeof fetch;
    const adapter = new KalshiVenueAdapter({
      mode: 'live',
      apiKeyId: 'live-key-id',
      privateKeyPem: privateKey,
      fetchFn: mockFetch,
    });

    await expect(adapter.getOrderBook('..')).rejects.toThrow(/invalid instrumentId/);
    await expect(adapter.getOrderBook('')).rejects.toThrow(/invalid instrumentId/);
    await expect(adapter.cancelOrder('..')).rejects.toThrow(/invalid orderId/);
    await expect(adapter.cancelOrder('')).rejects.toThrow(/invalid orderId/);
    await expect(adapter.cancelOrder('a/b')).rejects.toThrow(/invalid orderId/);
    await expect(
      adapter.submitOrder({ instrumentId: '../bad', outcome: 'yes', side: 'buy', price: 0.5, quantity: 1 }),
    ).rejects.toThrow(/invalid instrumentId/);
    await expect(
      adapter.submitOrder({ instrumentId: 'KXBTC-26DEC', outcome: 'yes', side: 'buy', price: 0.5, quantity: 1.5 }),
    ).rejects.toThrow(/positive integer/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('maps Kalshi statuses strictly, throws on missing live order_id, and handles 204 DELETE cleanly', async () => {
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body)) as { client_order_id?: string };
      if (body.client_order_id === 'missing-id') {
        return new Response(JSON.stringify({ order: { status: 'resting' } }), { status: 201 });
      }
      if (body.client_order_id === 'canceled-status') {
        return new Response(
          JSON.stringify({ order: { order_id: 'ord-c', status: 'canceled', remaining_count: 0, fill_count: 0 } }),
          { status: 201 },
        );
      }
      return new Response(
        JSON.stringify({ order: { order_id: 'ord-f', status: 'executed', remaining_count: 0, fill_count: 3 } }),
        { status: 201 },
      );
    }) as unknown as typeof fetch;

    const adapter = new KalshiVenueAdapter({
      mode: 'live',
      apiKeyId: 'live-key-id',
      privateKeyPem: privateKey,
      fetchFn: mockFetch,
      isKillSwitchActive: () => false,
      nowFn: () => 1765900000000,
    });

    const filled = await adapter.submitOrder({
      instrumentId: 'KXBTC-26DEC', outcome: 'yes', side: 'buy', price: 0.5, quantity: 3, clientOrderId: 'filled',
    });
    expect(filled.status).toBe('filled');

    const canceled = await adapter.submitOrder({
      instrumentId: 'KXBTC-26DEC', outcome: 'yes', side: 'buy', price: 0.5, quantity: 3, clientOrderId: 'canceled-status',
    });
    expect(canceled.status).toBe('cancelled');

    await expect(
      adapter.submitOrder({
        instrumentId: 'KXBTC-26DEC', outcome: 'yes', side: 'buy', price: 0.5, quantity: 3, clientOrderId: 'missing-id',
      }),
    ).rejects.toThrow(/missing order_id/);

    const delAck = await adapter.cancelOrder('ord-f');
    expect(delAck.status).toBe('cancelled');
  });
});
