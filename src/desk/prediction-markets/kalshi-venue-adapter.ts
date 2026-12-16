/** Capability-aware Kalshi venue adapter (fail-closed paper mode by default). */

import { fetchKalshiMarkets, kalshiFetch } from '../feeds/kalshi-price-client';
import {
  BASE_URL, DEFAULT_LIMIT, normalize,
  type KalshiMarket, type KalshiMarketsResponse,
} from '../feeds/kalshi-price-types';
import {
  KALSHI_CAPABILITIES, buildComplementaryBinaryBook,
  type BinaryInstrument, type BinaryInstrumentStatus, type BinaryOrderAck,
  type BinaryOrderBook, type BinaryOrderRequest, type BinaryPriceLevel,
  type BinaryVenueAdapter, type BinaryVenueCapabilities,
} from './binary-venue-contract';
import { signKalshiRequest } from './kalshi-rsa-signer';

const KALSHI_TAKER_FEE_RATE = 0.07;
const KALSHI_MAKER_FEE_RATE = 0.0175;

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

interface KalshiOrderBookResponse {
  orderbook?: { yes?: Array<[number, number]>; no?: Array<[number, number]> };
}

interface KalshiCreateOrderResponse {
  order?: {
    order_id?: string; client_order_id?: string; status?: string;
    remaining_count?: number; fill_count?: number;
  };
}

/** Kalshi parabolic fee: ceil(rate * contracts * price * (1 - price) * 100) / 100. */
export function calculateKalshiFeeUsdc(contracts: number, price: number, isMaker: boolean): number {
  if (!Number.isFinite(contracts) || contracts <= 0) return 0;
  if (!Number.isFinite(price) || price <= 0 || price >= 1) return 0;
  const rate = isMaker ? KALSHI_MAKER_FEE_RATE : KALSHI_TAKER_FEE_RATE;
  return Math.ceil(rate * contracts * price * (1 - price) * 100) / 100;
}

function toBinaryInstrument(m: KalshiMarket): BinaryInstrument {
  const status: BinaryInstrumentStatus =
    m.status === 'open' || m.status === 'closed' || m.status === 'settled' ? m.status : 'unknown';
  return {
    instrumentId: m.ticker, venue: 'kalshi', title: m.title, subtitle: m.subtitle,
    category: m.category, status, yesPrice: m.yesPrice, noPrice: m.noPrice,
    volume: m.volume, openInterest: m.openInterest, lastUpdatedMs: m.lastUpdated,
  };
}

function centsLevelsToProb(levels: ReadonlyArray<[number, number]> | undefined): BinaryPriceLevel[] {
  if (!levels) return [];
  return levels
    .filter(([c, s]) => Number.isFinite(c) && c >= 1 && c <= 99 && Number.isFinite(s) && s > 0)
    .map(([c, s]) => ({ price: c / 100, size: s }));
}

export class KalshiVenueAdapter implements BinaryVenueAdapter {
  private readonly mode: KalshiExecutionMode;
  private readonly apiKeyId: string;
  private readonly privateKeyPem: string;
  private readonly baseUrl: string;
  private readonly fetchFn?: typeof fetch;
  private readonly isKillSwitchActive?: () => boolean;
  private readonly nowFn: () => number;
  private readonly paperOrders = new Map<string, BinaryOrderAck>();
  private paperSeq = 0;

  constructor(options: KalshiVenueAdapterOptions = {}) {
    this.mode = options.mode ?? 'paper';
    this.apiKeyId = options.apiKeyId ?? '';
    this.privateKeyPem = options.privateKeyPem ?? '';
    this.baseUrl = (options.baseUrl ?? BASE_URL).replace(/\/$/, '');
    this.fetchFn = options.fetchFn;
    this.isKillSwitchActive = options.isKillSwitchActive;
    this.nowFn = options.nowFn ?? Date.now;
  }

  getCapabilities(): BinaryVenueCapabilities {
    return { ...KALSHI_CAPABILITIES };
  }

  async listInstruments(limit = DEFAULT_LIMIT): Promise<BinaryInstrument[]> {
    if (this.fetchFn) {
      const data = await this.publicGet<KalshiMarketsResponse>(`/markets?limit=${limit}`);
      return (data.markets ?? []).map((raw) => toBinaryInstrument(normalize(raw)));
    }
    return (await fetchKalshiMarkets(limit)).markets.map(toBinaryInstrument);
  }

  async getOrderBook(instrumentId: string): Promise<BinaryOrderBook> {
    const path = `/markets/${encodeURIComponent(instrumentId)}/orderbook`;
    const data = this.fetchFn
      ? await this.publicGet<KalshiOrderBookResponse>(path)
      : await kalshiFetch<KalshiOrderBookResponse>(path);
    const book = buildComplementaryBinaryBook(
      centsLevelsToProb(data.orderbook?.yes),
      centsLevelsToProb(data.orderbook?.no),
    );
    return { instrumentId, venue: 'kalshi', ...book, timestampMs: this.nowFn() };
  }

  async submitOrder(req: BinaryOrderRequest): Promise<BinaryOrderAck> {
    if (!req.instrumentId.trim()) throw new Error('Kalshi order rejected: instrumentId required');
    if (!Number.isFinite(req.quantity) || req.quantity < KALSHI_CAPABILITIES.minOrderSize) {
      throw new Error('Kalshi order rejected: quantity below minOrderSize');
    }
    if (!Number.isFinite(req.price) || req.price <= 0 || req.price >= 1) {
      throw new Error('Kalshi order rejected: price must be in (0, 1)');
    }

    const nowMs = this.nowFn();
    const feeUsdc = calculateKalshiFeeUsdc(req.quantity, req.price, Boolean(req.postOnly));
    if (this.mode === 'paper') {
      const orderId = `kalshi-paper-${++this.paperSeq}`;
      const ack: BinaryOrderAck = {
        orderId, clientOrderId: req.clientOrderId, venue: 'kalshi', instrumentId: req.instrumentId,
        status: 'accepted', filledQuantity: 0, remainingQuantity: req.quantity,
        averagePrice: req.price, feeUsdc, timestampMs: nowMs,
      };
      this.paperOrders.set(orderId, ack);
      return { ...ack };
    }

    this.assertLiveReady();
    const priceCents = Math.round(req.price * 100);
    const body: Record<string, unknown> = {
      ticker: req.instrumentId, action: req.side, side: req.outcome,
      count: Math.trunc(req.quantity), type: req.orderType ?? 'limit',
      ...(req.outcome === 'yes' ? { yes_price: priceCents } : { no_price: priceCents }),
      ...(req.clientOrderId ? { client_order_id: req.clientOrderId } : {}),
    };
    const { order } = await this.signedRequest<KalshiCreateOrderResponse>('POST', '/portfolio/orders', body);
    return {
      orderId: order?.order_id ?? `kalshi-live-${nowMs}`,
      clientOrderId: order?.client_order_id ?? req.clientOrderId,
      venue: 'kalshi', instrumentId: req.instrumentId,
      status: order?.status === 'executed' ? 'filled' : 'accepted',
      filledQuantity: order?.fill_count ?? 0, remainingQuantity: order?.remaining_count ?? req.quantity,
      averagePrice: req.price, feeUsdc, timestampMs: nowMs,
    };
  }

  async cancelOrder(orderId: string): Promise<BinaryOrderAck> {
    const nowMs = this.nowFn();
    if (this.mode === 'paper') {
      const existing = this.paperOrders.get(orderId);
      if (!existing) return this.emptyAck(orderId, 'rejected', nowMs, 'Order not found');
      const cancelled: BinaryOrderAck = { ...existing, status: 'cancelled', remainingQuantity: 0, timestampMs: nowMs };
      this.paperOrders.set(orderId, cancelled);
      return { ...cancelled };
    }

    this.assertLiveReady();
    await this.signedRequest<Record<string, unknown>>('DELETE', `/portfolio/orders/${encodeURIComponent(orderId)}`);
    return this.emptyAck(orderId, 'cancelled', nowMs);
  }

  private emptyAck(orderId: string, status: 'cancelled' | 'rejected', timestampMs: number, reason?: string): BinaryOrderAck {
    return { orderId, venue: 'kalshi', instrumentId: '', status, filledQuantity: 0, remainingQuantity: 0, averagePrice: 0, feeUsdc: 0, timestampMs, ...(reason ? { reason } : {}) };
  }

  private assertLiveReady(): void {
    if (this.isKillSwitchActive?.()) throw new Error('Kalshi live execution blocked: kill switch active');
    if (!this.apiKeyId.trim() || !this.privateKeyPem.trim()) {
      throw new Error('Kalshi live execution blocked: missing API credentials');
    }
  }

  private async publicGet<T>(path: string): Promise<T> {
    const res = await (this.fetchFn ?? fetch)(`${this.baseUrl}${path}`, { headers: { Accept: 'application/json' } });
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
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`[KalshiAdapter] HTTP ${res.status} for ${method} ${path}`);
    return res.json() as Promise<T>;
  }
}
