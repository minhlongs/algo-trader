/**
 * Polymarket CLOB V2 — HTTP transport payload serializer (`orderToJsonV2` parity)
 * and feature-flagged parallel `POST /orders` batch transport.
 *
 * Keeps transport-only fields (`owner`, `orderType`, `postOnly`, `deferExec`,
 * `expiration`) strictly separated from the 11-field EIP-712 signed `Order`
 * struct in `clob-v2-order-signing.ts` (#272).
 */

import type { ClobV2OrderType } from './clob-v2-venue-constants';
import type { ClobV2SignedOrder } from './clob-v2-order-signing';

export interface ClobV2TransportOptions {
  /** L2 CLOB API key owner identifier. */
  owner: string;
  orderType?: ClobV2OrderType;
  postOnly?: boolean;
  deferExec?: boolean;
}

export interface ClobV2TransportPayload {
  deferExec: boolean;
  postOnly: boolean;
  order: {
    salt: number;
    maker: string;
    signer: string;
    taker?: undefined;
    tokenId: string;
    makerAmount: string;
    takerAmount: string;
    side: 'BUY' | 'SELL';
    signatureType: number;
    timestamp: string;
    expiration: string;
    metadata: string;
    builder: string;
    signature: string;
  };
  owner: string;
  orderType: ClobV2OrderType;
}

/**
 * Serializes a signed CLOB V2 order into the exact JSON body expected by `POST /order`,
 * matching `@polymarket/clob-client-v2`'s `orderToJsonV2`.
 */
export function buildClobV2TransportPayload(
  signed: ClobV2SignedOrder,
  options: ClobV2TransportOptions,
): ClobV2TransportPayload {
  const rawSalt = signed.signedMessage.salt;
  if (!/^\d+$/.test(rawSalt) || BigInt(rawSalt) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Unsafe V2 transport salt integer: ${rawSalt}`);
  }
  const saltNumber = Number(rawSalt);
  const expirationStr = (signed.order.expiration ?? 0).toString();
  return {
    deferExec: options.deferExec ?? false,
    postOnly: options.postOnly ?? signed.order.postOnly ?? false,
    order: {
      salt: saltNumber,
      maker: signed.signedMessage.maker,
      signer: signed.signedMessage.signer,
      taker: undefined,
      tokenId: signed.signedMessage.tokenId,
      makerAmount: signed.signedMessage.makerAmount,
      takerAmount: signed.signedMessage.takerAmount,
      side: signed.signedMessage.side === 0 ? 'BUY' : 'SELL',
      signatureType: signed.signedMessage.signatureType,
      timestamp: signed.signedMessage.timestamp,
      expiration: expirationStr,
      metadata: signed.signedMessage.metadata,
      builder: signed.signedMessage.builder,
      signature: signed.signature,
    },
    owner: options.owner,
    orderType: options.orderType ?? signed.order.orderType,
  };
}

// ── Parallel POST /orders Batch Transport ────────────────────────────────────

export type ClobV2BatchLegStatus = 'MATCHED' | 'LIVE' | 'DELAYED' | 'REJECTED' | 'ERROR';

export interface ClobV2BatchLegResult {
  index: number;
  orderId: string | null;
  status: ClobV2BatchLegStatus;
  errorMsg?: string;
}

export interface ClobV2BatchSubmitOptions {
  /** Explicit opt-in flag — defaults to false (paper-safe guard). */
  enableBatchSubmission?: boolean;
  /** CLOB API base URL (e.g. https://clob.polymarket.com). */
  baseUrl?: string;
  /** Optional L2 auth headers to attach to the POST /orders request. */
  headers?: Record<string, string>;
  /** Request timeout in ms (default 5000). */
  timeoutMs?: number;
  /** Injectable fetch implementation for deterministic testing. */
  fetchImpl?: typeof fetch;
}

export interface ClobV2BatchSubmitResult {
  submitted: boolean;
  status: 'SUBMITTED' | 'BATCH_DISABLED_PAPER_SAFE' | 'HTTP_ERROR' | 'TIMEOUT' | 'EMPTY_BATCH';
  httpStatus?: number;
  results: ClobV2BatchLegResult[];
  error?: string;
}

interface RawBatchItem {
  orderID?: string;
  orderId?: string;
  id?: string;
  status?: string;
  success?: boolean;
  errorMsg?: string;
  error?: string;
}

function normalizeBatchLegStatus(raw: RawBatchItem): ClobV2BatchLegStatus {
  const s = (raw.status ?? '').toUpperCase();
  if (s === 'MATCHED' || s === 'FILLED') return 'MATCHED';
  if (s === 'LIVE' || s === 'OPEN') return 'LIVE';
  if (s === 'DELAYED' || s === 'PENDING') return 'DELAYED';
  if (s === 'REJECTED' || s === 'CANCELED' || s === 'CANCELLED' || raw.success === false) {
    return 'REJECTED';
  }
  return raw.errorMsg || raw.error ? 'ERROR' : 'LIVE';
}

/**
 * Submit a batch of CLOB V2 transport payloads to `POST /orders` in parallel.
 *
 * Guarded by `options.enableBatchSubmission === true` (default `false`):
 * when disabled, returns `BATCH_DISABLED_PAPER_SAFE` without making any network call.
 */
export async function postOrdersBatch(
  orders: ClobV2TransportPayload[],
  options: ClobV2BatchSubmitOptions = {},
): Promise<ClobV2BatchSubmitResult> {
  if (options.enableBatchSubmission !== true) {
    return {
      submitted: false,
      status: 'BATCH_DISABLED_PAPER_SAFE',
      results: [],
      error: 'BATCH_DISABLED_PAPER_SAFE: enableBatchSubmission must be explicitly true',
    };
  }

  if (orders.length === 0) {
    return {
      submitted: false,
      status: 'EMPTY_BATCH',
      results: [],
    };
  }

  const baseUrl = (options.baseUrl ?? 'https://clob.polymarket.com').replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 5000;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(orders),
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        submitted: false,
        status: 'HTTP_ERROR',
        httpStatus: response.status,
        results: orders.map((_, index) => ({
          index,
          orderId: null,
          status: 'ERROR',
          errorMsg: `HTTP ${response.status}`,
        })),
        error: `CLOB batch submission failed with HTTP ${response.status}`,
      };
    }

    const body = (await response.json()) as RawBatchItem[] | { results?: RawBatchItem[] };
    const items: RawBatchItem[] = Array.isArray(body)
      ? body
      : Array.isArray(body.results)
        ? body.results
        : [];

    const results: ClobV2BatchLegResult[] = orders.map((_, index) => {
      const raw = items[index];
      if (!raw) {
        return {
          index,
          orderId: null,
          status: 'ERROR',
          errorMsg: 'Missing leg response from batch endpoint',
        };
      }
      return {
        index,
        orderId: raw.orderID ?? raw.orderId ?? raw.id ?? null,
        status: normalizeBatchLegStatus(raw),
        ...(raw.errorMsg || raw.error ? { errorMsg: raw.errorMsg ?? raw.error } : {}),
      };
    });

    return {
      submitted: true,
      status: 'SUBMITTED',
      httpStatus: response.status,
      results,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      submitted: false,
      status: isAbort ? 'TIMEOUT' : 'HTTP_ERROR',
      results: orders.map((_, index) => ({
        index,
        orderId: null,
        status: 'ERROR',
        errorMsg: isAbort ? `Timed out after ${timeoutMs}ms` : 'Batch transport error',
      })),
      error: isAbort ? `Batch request timed out after ${timeoutMs}ms` : 'Batch transport error',
    };
  } finally {
    clearTimeout(timer);
  }
}
