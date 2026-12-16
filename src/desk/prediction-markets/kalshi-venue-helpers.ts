/** Pure validation, fee, and mapping helpers for the Kalshi venue adapter. */

import type { KalshiMarket } from '../feeds/kalshi-price-types';
import type {
  BinaryInstrument, BinaryInstrumentStatus, BinaryPriceLevel, BinaryTimeInForce,
} from './binary-venue-contract';

const KALSHI_TAKER_FEE_RATE = 0.07;
const KALSHI_MAKER_FEE_RATE = 0.0175;
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

const KALSHI_TIF_MAP: Record<BinaryTimeInForce, string> = {
  gtc: 'good_till_canceled',
  ioc: 'immediate_or_cancel',
  fok: 'fill_or_kill',
};

/** Kalshi parabolic fee: ceil(rate * contracts * price * (1 - price) * 100) / 100. */
export function calculateKalshiFeeUsdc(contracts: number, price: number, isMaker: boolean): number {
  if (!Number.isFinite(contracts) || contracts <= 0) return 0;
  if (!Number.isFinite(price) || price <= 0 || price >= 1) return 0;
  const rate = isMaker ? KALSHI_MAKER_FEE_RATE : KALSHI_TAKER_FEE_RATE;
  return Math.ceil(Number((rate * contracts * price * (1 - price) * 100).toFixed(8))) / 100;
}

/** Reject empty strings, dot segments, path traversal, and unsafe URL characters. */
export function assertSafeId(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_ID_RE.test(trimmed)) {
    throw new Error(`Kalshi invalid ${field}: must match /^[A-Za-z0-9._-]+$/ and not be . or ..`);
  }
  return trimmed;
}

export function mapKalshiTimeInForce(tif: BinaryTimeInForce): string {
  return KALSHI_TIF_MAP[tif];
}

export function toBinaryInstrument(m: KalshiMarket): BinaryInstrument {
  const status: BinaryInstrumentStatus =
    m.status === 'open' || m.status === 'closed' || m.status === 'settled' ? m.status : 'unknown';
  return {
    instrumentId: m.ticker, venue: 'kalshi', title: m.title, subtitle: m.subtitle,
    category: m.category, status, yesPrice: m.yesPrice, noPrice: m.noPrice,
    volume: m.volume, openInterest: m.openInterest, lastUpdatedMs: m.lastUpdated,
  };
}

export function centsLevelsToProb(levels: ReadonlyArray<[number, number]> | undefined): BinaryPriceLevel[] {
  if (!levels) return [];
  return levels
    .filter(([c, s]) => Number.isFinite(c) && c >= 1 && c <= 99 && Number.isFinite(s) && s > 0)
    .map(([c, s]) => ({ price: c / 100, size: s }));
}
