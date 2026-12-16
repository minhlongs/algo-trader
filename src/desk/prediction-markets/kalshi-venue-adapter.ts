/** Capability-aware Kalshi venue adapter (fail-closed paper mode by default). */

import * as fs from 'fs';
import { fetchKalshiMarkets, kalshiFetch } from '../feeds/kalshi-price-client';
import { BASE_URL, DEFAULT_LIMIT, FETCH_TIMEOUT_MS, normalize, type KalshiMarketsResponse } from '../feeds/kalshi-price-types';
import { DEFAULT_GLOBAL_KILL_FLAG_PATH } from '../polymarket/poly-execution-router';
import {
  KALSHI_CAPABILITIES, buildComplementaryBinaryBook,
  type BinaryInstrument, type BinaryOrderAck, type BinaryOrderBook,
  type BinaryOrderRequest, type BinaryVenueAdapter, type BinaryVenueCapabilities,
} from './binary-venue-contract';
import { signKalshiRequest } from './kalshi-rsa-signer';
import {
  assertSafeId, calculateKalshiFeeUsdc, centsLevelsToProb,
  mapKalshiTimeInForce, toBinaryInstrument,
} from './kalshi-venue-helpers';

export { assertSafeId, calculateKalshiFeeUsdc };
export type KalshiExecutionMode = 'paper' | 'live';

export interface KalshiVenueAdapterOptions {
  mode?: KalshiExecutionMode;
  apiKeyId?: string;
  privateKeyPem?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  isKillSwitchActive?: () => boolean;
  nowFn?: () => number;
}

interface KalshiOrderBookResponse { orderbook?: { yes?: Array<[number, number]>; no?: Array<[number, number]> }; }
interface KalshiCreateOrderResponse {
  order?: { order_id?: string; client_order_id?: string; status?: string; remaining_count?: number; fill_count?: number };
}

function defaultKillSwitchCheck(): boolean {
  try { return fs.existsSync(DEFAULT_GLOBAL_KILL_FLAG_PATH); } catch { return true; }
}

function mapKalshiOrderStatus(status: string | undefined): BinaryOrderAck['status'] {
  if (status === 'executed') return 'filled';
  if (status === 'canceled') return 'cancelled';
  if (status === 'resting' || status === undefined) return 'accepted';
  throw new Error(`Kalshi live order response has unrecognized status: ${status}`);
}

export class KalshiVenueAdapter implements BinaryVenueAdapter {
  private readonly mode: KalshiExecutionMode;
  private readonly apiKeyId: string;
  private readonly privateKeyPem: string;
  private readonly baseUrl: string;
  private readonly fetchFn?: typeof fetch;
  private readonly isKillSwitchActive: () => boolean;
  private readonly nowFn: () => number;
  private readonly paperOrders = new Map<string, BinaryOrderAck>();
  private paperSeq = 0;

  constructor(options: KalshiVenueAdapterOptions = {}) {
    this.mode = options.mode ?? 'paper';
    this.apiKeyId = options.apiKeyId ?? '';
    this.privateKeyPem = options.privateKeyPem ?? '';
    this.baseUrl = (options.baseUrl ?? BASE_URL).replace(/\/$/, '');
    this.fetchFn = options.fetchFn;
    this.isKillSwitchActive = options.isKillSwitchActive ?? defaultKillSwitchCheck;
    this.nowFn = options.nowFn ?? Date.now;
  }

  getCapabilities(): BinaryVenueCapabilities { return { ...KALSHI_CAPABILITIES }; }

  async listInstruments(limit = DEFAULT_LIMIT): Promise<BinaryInstrument[]> {
    if (this.fetchFn) {
      const data = await this.publicGet<KalshiMarketsResponse>(`/markets?limit=${limit}`);
      return (data.markets ?? []).map((raw) => toBinaryInstrument(normalize(raw)));
    }
    return (await fetchKalshiMarkets(limit)).markets.map(toBinaryInstrument);
  }

  async getOrderBook(instrumentId: string): Promise<BinaryOrderBook> {
    const safeId = assertSafeId(instrumentId, 'instrumentId');
    const path = `/markets/${encodeURIComponent(safeId)}/orderbook`;
    const data = this.fetchFn ? await this.publicGet<KalshiOrderBookResponse>(path) : await kalshiFetch<KalshiOrderBookResponse>(path);
    const book = buildComplementaryBinaryBook(centsLevelsToProb(data.orderbook?.yes), centsLevelsToProb(data.orderbook?.no));
    return { instrumentId: safeId, venue: 'kalshi', ...book, timestampMs: this.nowFn() };
  }

  async submitOrder(req: BinaryOrderRequest): Promise<BinaryOrderAck> {
    const safeInstrumentId = assertSafeId(req.instrumentId, 'instrumentId');
    if (!Number.isInteger(req.quantity) || req.quantity <= 0 || req.quantity < KALSHI_CAPABILITIES.minOrderSize) {
      throw new Error('Kalshi order rejected: quantity must be a positive integer >= minOrderSize');
    }
    if (!Number.isFinite(req.price) || req.price <= 0 || req.price >= 1) {
      throw new Error('Kalshi order rejected: price must be in (0, 1)');
    }
    const priceCents = Math.round(req.price * 100);
    if (priceCents < 1 || priceCents > 99) throw new Error('Kalshi order rejected: price rounds outside [1, 99] cents');

    const nowMs = this.nowFn();
    const feeUsdc = calculateKalshiFeeUsdc(req.quantity, req.price, Boolean(req.postOnly));
    if (this.mode === 'paper') {
      const orderId = `kalshi-paper-${++this.paperSeq}`;
      const ack: BinaryOrderAck = {
        orderId, clientOrderId: req.clientOrderId, venue: 'kalshi', instrumentId: safeInstrumentId,
        status: 'accepted', filledQuantity: 0, remainingQuantity: req.quantity, averagePrice: req.price, feeUsdc, timestampMs: nowMs,
      };
      this.paperOrders.set(orderId, ack);
      return { ...ack };
    }

    this.assertLiveReady();
    const body: Record<string, unknown> = {
      ticker: safeInstrumentId, action: req.side, side: req.outcome,
      count: req.quantity, type: req.orderType ?? 'limit',
      ...(req.outcome === 'yes' ? { yes_price: priceCents } : { no_price: priceCents }),
      ...(req.postOnly ? { post_only: true } : {}),
      ...(req.timeInForce ? { time_in_force: mapKalshiTimeInForce(req.timeInForce) } : {}),
      ...(req.clientOrderId ? { client_order_id: req.clientOrderId } : {}),
    };
    const { order } = await this.signedRequest<KalshiCreateOrderResponse>('POST', '/portfolio/orders', body);
    if (!order?.order_id) throw new Error('Kalshi live order response missing order_id');
    return {
      orderId: order.order_id, clientOrderId: order.client_order_id ?? req.clientOrderId,
      venue: 'kalshi', instrumentId: safeInstrumentId, status: mapKalshiOrderStatus(order.status),
      filledQuantity: order.fill_count ?? 0, remainingQuantity: order.remaining_count ?? req.quantity,
      averagePrice: req.price, feeUsdc, timestampMs: nowMs,
    };
  }

  async cancelOrder(orderId: string): Promise<BinaryOrderAck> {
    const safeOrderId = assertSafeId(orderId, 'orderId');
    const nowMs = this.nowFn();
    if (this.mode === 'paper') {
      const existing = this.paperOrders.get(safeOrderId);
      if (!existing) return this.emptyAck(safeOrderId, 'rejected', nowMs, 'Order not found');
      const cancelled: BinaryOrderAck = { ...existing, status: 'cancelled', remainingQuantity: 0, timestampMs: nowMs };
      this.paperOrders.set(safeOrderId, cancelled);
      return { ...cancelled };
    }
    this.assertLiveReady();
    await this.signedRequest<Record<string, unknown>>('DELETE', `/portfolio/orders/${encodeURIComponent(safeOrderId)}`);
    return this.emptyAck(safeOrderId, 'cancelled', nowMs);
  }

  private emptyAck(orderId: string, status: 'cancelled' | 'rejected', timestampMs: number, reason?: string): BinaryOrderAck {
    return { orderId, venue: 'kalshi', instrumentId: '', status, filledQuantity: 0, remainingQuantity: 0, averagePrice: 0, feeUsdc: 0, timestampMs, ...(reason ? { reason } : {}) };
  }

  private assertLiveReady(): void {
    if (this.isKillSwitchActive()) throw new Error('Kalshi live execution blocked: kill switch active');
    if (!this.apiKeyId.trim() || !this.privateKeyPem.trim()) throw new Error('Kalshi live execution blocked: missing API credentials');
  }

  private async publicGet<T>(path: string): Promise<T> {
    const res = await (this.fetchFn ?? fetch)(`${this.baseUrl}${path}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`[KalshiAdapter] HTTP ${res.status} for ${path}`);
    return res.json() as Promise<T>;
  }

  private async signedRequest<T>(method: 'POST' | 'DELETE', path: string, body?: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const authHeaders = signKalshiRequest({
      apiKeyId: this.apiKeyId, privateKeyPem: this.privateKeyPem,
      method, path: new URL(url).pathname, timestampMs: this.nowFn(),
    });
    const res = await (this.fetchFn ?? fetch)(url, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...authHeaders },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`[KalshiAdapter] HTTP ${res.status} for ${method} ${path}`);
    if (res.status === 204) return {} as T;
    return res.json() as Promise<T>;
  }
}
