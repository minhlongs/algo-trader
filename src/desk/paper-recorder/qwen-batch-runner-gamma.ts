/**
 * Qwen Batch Runner — Gamma market sweep & filtering companion
 * (EVERGREEN-MOD-QWEN-BATCH-RUNNER).
 *
 * Extracted verbatim from the original monolithic qwen-batch-runner.ts.
 */

import { logger } from '../../shared/utils/logger';
import type { GammaBinaryMarket, QwenBatchOptions } from './qwen-batch-runner-types';

const GAMMA_BASE_URL =
  'https://gamma-api.polymarket.com/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=100';
const GAMMA_UP_DOWN_EVENTS_URL =
  'https://gamma-api.polymarket.com/events?closed=false&active=true&tag_slug=up-or-down&limit=30';
const GAMMA_OFFSETS = [0, 100, 200];

function parseJsonStringArray(raw: unknown): string[] | null {
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : null;
  } catch {
    return null;
  }
}

function finiteOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Filter raw Gamma API market objects down to liquid, tight-spread,
 * non-settled, strictly binary Yes/No markets compatible with CLOB resolution.
 */
export function parseGammaMarkets(
  raw: Array<Record<string, unknown>>,
  opts: Pick<
    QwenBatchOptions,
    'minVolume24h' | 'minLiquidity' | 'maxSpread' | 'maxDaysToExpiry' | 'minMinutesToExpiry' | 'allowNonYesNoBinary' | 'now'
  > = {},
): GammaBinaryMarket[] {
  const minVolume24h = opts.minVolume24h ?? 10_000;
  const minLiquidity = opts.minLiquidity ?? 5_000;
  const maxSpread = opts.maxSpread ?? 0.04;
  const maxDaysToExpiry = opts.maxDaysToExpiry ?? 45;
  const minMinutesToExpiry =
    typeof opts.minMinutesToExpiry === 'number' && Number.isFinite(opts.minMinutesToExpiry)
      ? Math.max(1, opts.minMinutesToExpiry)
      : 60;
  const allowNonYesNoBinary = opts.allowNonYesNoBinary === true;
  const now = opts.now ?? Date.now();
  const minEndMs = now + minMinutesToExpiry * 60_000;
  const maxEndMs = maxDaysToExpiry > 0 ? now + maxDaysToExpiry * 86_400_000 : Infinity;

  const out: GammaBinaryMarket[] = [];
  for (const m of raw) {
    if (m['closed'] === true) continue;
    const conditionId = typeof m['conditionId'] === 'string' ? m['conditionId'].trim() : '';
    const question = typeof m['question'] === 'string' ? m['question'].trim() : '';
    if (!conditionId || !question) continue;

    // Require strict 2-outcome binary markets. Legacy default requires ["Yes", "No"];
    // opt-in `allowNonYesNoBinary` also admits ["TeamA", "TeamB"] sports & ["Up", "Down"] candles
    // while still rejecting inverted ["No", "Yes"] ordering.
    const outcomes = parseJsonStringArray(m['outcomes']);
    if (!outcomes || outcomes.length !== 2) continue;
    const o0 = outcomes[0].trim().toLowerCase();
    const o1 = outcomes[1].trim().toLowerCase();
    if (!o0 || !o1 || o0 === o1) continue;
    if (!allowNonYesNoBinary) {
      if (o0 !== 'yes' || o1 !== 'no') continue;
    } else if (o0 === 'no' && o1 === 'yes') {
      continue;
    }

    const prices = parseJsonStringArray(m['outcomePrices']);
    if (!prices || prices.length !== 2) continue;
    const yesPrice = parseFloat(prices[0]);
    const noPrice = parseFloat(prices[1]);
    if (
      !Number.isFinite(yesPrice) ||
      !Number.isFinite(noPrice) ||
      yesPrice < 0.06 ||
      yesPrice > 0.94 ||
      noPrice < 0.06 ||
      noPrice > 0.94
    ) {
      continue;
    }

    const volume24hr = Number(m['volume24hr'] ?? 0);
    const liquidity = Number(m['liquidity'] ?? 0);
    if (!Number.isFinite(volume24hr) || volume24hr < minVolume24h) continue;
    if (!Number.isFinite(liquidity) || liquidity < minLiquidity) continue;

    const spread = finiteOrNull(m['spread']);
    if (spread !== null && spread > maxSpread) continue;

    const endStr =
      typeof m['endDate'] === 'string' && m['endDate'].trim()
        ? m['endDate'].trim()
        : typeof m['endDateIso'] === 'string' && m['endDateIso'].trim()
          ? m['endDateIso'].trim()
          : null;

    if (endStr) {
      const endMs = Date.parse(endStr);
      if (!Number.isFinite(endMs) || endMs < minEndMs || endMs > maxEndMs) continue;
    }

    const tokenIds = parseJsonStringArray(m['clobTokenIds']);
    const yesTokenId = tokenIds && tokenIds.length === 2 ? tokenIds[0].trim() : null;
    const noTokenId = tokenIds && tokenIds.length === 2 ? tokenIds[1].trim() : null;

    out.push({
      conditionId,
      question,
      description: typeof m['description'] === 'string' ? m['description'] : '',
      yesPrice,
      noPrice,
      volume24hr,
      liquidity,
      endDateIso: endStr,
      bestBid: finiteOrNull(m['bestBid']),
      bestAsk: finiteOrNull(m['bestAsk']),
      spread,
      oneHourPriceChange: finiteOrNull(m['oneHourPriceChange']),
      oneDayPriceChange: finiteOrNull(m['oneDayPriceChange']),
      oneWeekPriceChange: finiteOrNull(m['oneWeekPriceChange']),
      yesTokenId: yesTokenId || null,
      noTokenId: noTokenId || null,
    });
  }
  return out;
}

export async function fetchLiquidBinaryMarkets(
  opts: Pick<
    QwenBatchOptions,
    'minVolume24h' | 'minLiquidity' | 'maxSpread' | 'maxDaysToExpiry' | 'minMinutesToExpiry' | 'allowNonYesNoBinary' | 'now'
  > = {},
): Promise<GammaBinaryMarket[]> {
  try {
    const pages = await Promise.allSettled(
      GAMMA_OFFSETS.map(async (offset) => {
        const resp = await fetch(`${GAMMA_BASE_URL}&offset=${offset}`, {
          headers: { 'User-Agent': 'algo-trader/3.1' },
          signal: AbortSignal.timeout(15_000),
        });
        if (!resp.ok) return [] as Array<Record<string, unknown>>;
        const data = (await resp.json()) as unknown;
        return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      }),
    );

    const seen = new Set<string>();
    const merged: Array<Record<string, unknown>> = [];
    for (const res of pages) {
      if (res.status !== 'fulfilled') continue;
      for (const item of res.value) {
        const cid = typeof item['conditionId'] === 'string' ? item['conditionId'].trim() : '';
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        merged.push(item);
      }
    }

    const baseMarkets = parseGammaMarkets(merged, opts);
    if (opts.allowNonYesNoBinary !== true) {
      return baseMarkets;
    }

    // Also sweep short-duration crypto Up/Down candle events (`tag_slug=up-or-down`),
    // which open with low/zero 24h volume and are absent from the top-300 volume24hr feed.
    // Must pass `end_date_min` + `order=endDate&ascending=true` so Gamma returns live upcoming
    // candles instead of historical 2025/stale events with missing `outcomePrices`.
    try {
      const nowIso = encodeURIComponent(new Date(opts.now ?? Date.now()).toISOString());
      const evResp = await fetch(
        `${GAMMA_UP_DOWN_EVENTS_URL}&end_date_min=${nowIso}&order=endDate&ascending=true`,
        {
          headers: { 'User-Agent': 'algo-trader/3.1' },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (evResp.ok) {
        const evData = (await evResp.json()) as unknown;
        const candleRaw: Array<Record<string, unknown>> = [];
        if (Array.isArray(evData)) {
          for (const ev of evData) {
            if (!ev || typeof ev !== 'object') continue;
            const markets = (ev as Record<string, unknown>)['markets'];
            if (!Array.isArray(markets)) continue;
            for (const item of markets) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const cid = typeof rec['conditionId'] === 'string' ? rec['conditionId'].trim() : '';
              if (!cid || seen.has(cid)) continue;
              seen.add(cid);
              candleRaw.push(rec);
            }
          }
        }
        if (candleRaw.length > 0) {
          const parsedCandles = parseGammaMarkets(candleRaw, {
            ...opts,
            minVolume24h: 0,
            minLiquidity: 0,
            maxSpread: Math.max(opts.maxSpread ?? 0.05, 0.10),
            minMinutesToExpiry: 1,
            allowNonYesNoBinary: true,
          });
          return [...baseMarkets, ...parsedCandles];
        }
      }
    } catch {
      // Non-fatal: keep baseMarkets if up-or-down event sweep times out
    }
    return baseMarkets;
  } catch (err) {
    logger.warn('[QwenBatch] Gamma API fetch failed', { err: (err as Error).message });
    return [];
  }
}