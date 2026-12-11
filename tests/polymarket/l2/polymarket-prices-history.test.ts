import { describe, it, expect, vi } from 'vitest';
import {
  DATA_API_BASE,
  createPolymarketDataApiClient,
} from '../../../src/desk/polymarket/polymarket-data-api-client';
import { TOKEN, fakeFetch, jsonResponse } from './polymarket-data-api-fixtures';

describe('createPolymarketDataApiClient · fetchPricesHistory', () => {
  it('requests the Data API v2 prices-history endpoint by token_id with interval and bucket_seconds', async () => {
    const { fetchImpl, calls } = fakeFetch({
      data: [{ timestamp: 1_794_437_958, price: 0.36, resolution_seconds: 60 }],
    });
    const client = createPolymarketDataApiClient({ fetchImpl });

    await client.fetchPricesHistory({ tokenId: TOKEN, interval: '1d', fidelity: 1 });

    const url = new URL(calls[0]);
    expect(`${url.origin}${url.pathname}`).toBe(`${DATA_API_BASE}/v2/prices-history`);
    expect(url.searchParams.get('token_id')).toBe(TOKEN);
    expect(url.searchParams.get('interval')).toBe('1d');
    expect(url.searchParams.get('bucket_seconds')).toBe('60');
  });

  it('returns source-labelled points in epoch milliseconds, ascending by time', async () => {
    const { fetchImpl } = fakeFetch({
      data: [
        { timestamp: 1_794_438_620, price: 0.335 },
        { timestamp: 1_794_437_958, price: 0.36 },
      ],
    });
    const client = createPolymarketDataApiClient({ fetchImpl });

    const points = await client.fetchPricesHistory({ tokenId: TOKEN });

    expect(points).toEqual([
      { source: 'prices-history', t: 1_794_437_958_000, tokenId: TOKEN, price: 0.36 },
      { source: 'prices-history', t: 1_794_438_620_000, tokenId: TOKEN, price: 0.335 },
    ]);
  });

  it('defaults to interval 1d and bucket_seconds 60 (fidelity 1 minute)', async () => {
    const { fetchImpl, calls } = fakeFetch({ data: [] });
    const client = createPolymarketDataApiClient({ fetchImpl });

    await client.fetchPricesHistory({ tokenId: TOKEN });

    const url = new URL(calls[0]);
    expect(url.searchParams.get('interval')).toBe('1d');
    expect(url.searchParams.get('bucket_seconds')).toBe('60');
  });

  it('returns an empty array for a token with no history', async () => {
    const { fetchImpl } = fakeFetch({ data: [] });
    const client = createPolymarketDataApiClient({ fetchImpl });

    await expect(client.fetchPricesHistory({ tokenId: TOKEN })).resolves.toEqual([]);
  });

  it('throws a status + body carrying error on non-2xx', async () => {
    const { fetchImpl } = fakeFetch({ error: 'bad token' }, 400);
    const client = createPolymarketDataApiClient({ fetchImpl });

    await expect(client.fetchPricesHistory({ tokenId: TOKEN })).rejects.toMatchObject({
      name: 'PolymarketDataApiError',
      status: 400,
    });
    await expect(client.fetchPricesHistory({ tokenId: TOKEN })).rejects.toThrow(/bad token/);
  });

  it('throws on a payload missing the history array', async () => {
    const { fetchImpl } = fakeFetch({ points: [] });
    const client = createPolymarketDataApiClient({ fetchImpl });

    await expect(client.fetchPricesHistory({ tokenId: TOKEN })).rejects.toThrow(/prices-history/);
  });

  it('supports bucketSeconds, limit, legacy history fallback, pagination cursor, and rejects invalid numeric params', async () => {
    const calls: string[] = [];
    let callIdx = 0;
    const pagedFetch: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      callIdx += 1;
      if (callIdx === 1) {
        return jsonResponse({
          data: [{ timestamp: 1_794_438_620, price: 0.42 }, { timestamp: -5, price: 0.5 }, { timestamp: 1_794_438_621, price: 1.5 }],
          pagination: { has_more: true, next_cursor: 'cur-2' },
        });
      }
      return jsonResponse({
        data: [{ timestamp: 1_794_437_958_000, price: 0.36 }],
        pagination: { has_more: false, next_cursor: null },
      });
    });

    const client = createPolymarketDataApiClient({ fetchImpl: pagedFetch });
    const rows = await client.fetchPricesHistory({ tokenId: TOKEN, bucketSeconds: 300 });
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!).searchParams.get('bucket_seconds')).toBe('300');
    expect(new URL(calls[1]!).searchParams.get('cursor')).toBe('cur-2');
    expect(rows).toEqual([
      { source: 'prices-history', t: 1_794_437_958_000, tokenId: TOKEN, price: 0.36 },
      { source: 'prices-history', t: 1_794_438_620_000, tokenId: TOKEN, price: 0.42 },
    ]);

    const legacyClient = createPolymarketDataApiClient({
      fetchImpl: fakeFetch({ history: [{ t: 1_794_437_000, p: 0.51 }] }).fetchImpl,
    });
    await expect(legacyClient.fetchPricesHistory({ tokenId: TOKEN, limit: 1 })).resolves.toEqual([
      { source: 'prices-history', t: 1_794_437_000_000, tokenId: TOKEN, price: 0.51 },
    ]);

    await expect(legacyClient.fetchPricesHistory({ tokenId: TOKEN, fidelity: 0 })).rejects.toThrow(RangeError);
    await expect(legacyClient.fetchPricesHistory({ tokenId: TOKEN, bucketSeconds: Number.NaN })).rejects.toThrow(RangeError);
    await expect(legacyClient.fetchPricesHistory({ tokenId: TOKEN, limit: 0.5 })).rejects.toThrow(RangeError);
  });
});
