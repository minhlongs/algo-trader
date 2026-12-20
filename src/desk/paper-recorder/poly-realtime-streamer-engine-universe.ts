/**
 * Market-universe sync layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds tracked-market
 * registration, store cache loading (fair values + open trades), Binance
 * sigma/spot refresh and the liquid-binary-market universe sync that feeds
 * WS token subscriptions and the P3 brain refresh queue. Bodies verbatim from
 * poly-realtime-streamer-engine.ts.
 */
import { fetchBinance1mSigma, fetchClobMarketMeta } from './poly-realtime-streamer-ws';
import { listMakerAmbushes } from './poly-binh-phap-ambush';
import { fetchLiquidBinaryMarkets, type GammaBinaryMarket } from './qwen-batch-runner';
import { inferMarketTheme } from './poly-desk-inspector';
import {
  isCryptoCandleMarketQuestion,
  isQwenGpuExcludedMarketQuestion,
  isSportsFlbMarketQuestion,
  resolveBinaryTokenIds,
} from './poly-rea-fast-fail';
import {
  candidateHoursLeft,
  parseCryptoBarrierSpec,
  round4,
} from './poly-realtime-streamer-quant';
import {
  DAILY_RESOLVING_CALIBRATION_FLOOR_USD,
  DAILY_RESOLVING_UNIVERSE_FLOOR_USD,
  compareUniverseStarvationPriority,
} from './poly-realtime-streamer-starvation';
import type { TrackedMarket } from './poly-realtime-streamer-types';
import { StreamerCore } from './poly-realtime-streamer-engine-core';

/**
 * Deterministic market shard filter for multi-node PolyKit fleets (0% overlap).
 * Uses 32-bit FNV-1a over the full normalized conditionId so zero-padded
 * Polymarket hex tails (e.g. `...0000`) distribute evenly (~50/50) across shards.
 */
export function matchesMarketShard(conditionId: string, shardIndex: number, shardTotal: number): boolean {
  if (!Number.isInteger(shardTotal) || shardTotal <= 1) return true;
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardTotal) return true;
  const cleaned = String(conditionId || '').trim().toLowerCase().replace(/^0x/i, '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < cleaned.length; i++) {
    hash ^= cleaned.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shardTotal === shardIndex;
}

export class StreamerUniverse extends StreamerCore {
  /** Load fair values & open trades and register a market directly (used in tests or warmups). */
  registerTrackedMarket(m: GammaBinaryMarket, now = Date.now()): void {
    this.loadCachesFromStore(now);
    if (!m.yesTokenId || !m.noTokenId) return;
    const mid = round4((m.yesPrice + (m.bestAsk ?? m.yesPrice)) / 2);
    this.marketsByCondition.set(m.conditionId, {
      conditionId: m.conditionId,
      question: m.question,
      description: m.description,
      endDateIso: m.endDateIso,
      yesTokenId: m.yesTokenId,
      noTokenId: m.noTokenId,
      theme: inferMarketTheme(m.question, m.description),
      volume24hr: m.volume24hr,
      liquidity: m.liquidity,
      yesBestBid: m.bestBid ?? null,
      yesBestAsk: m.bestAsk ?? null,
      noBestBid: m.bestAsk !== null && m.bestAsk !== undefined ? round4(1 - m.bestAsk) : null,
      noBestAsk: m.bestBid !== null && m.bestBid !== undefined ? round4(1 - m.bestBid) : null,
      lastMid: mid,
      lastUpdateAt: now,
      midHistory: [{ ts: now, mid }],
      barrierSpec: parseCryptoBarrierSpec(m.question, m.description, m.endDateIso, now),
      headlines: m.headlines ?? [],
    });
    this.tokenToMarket.set(m.yesTokenId, { conditionId: m.conditionId, side: 'YES' });
    this.tokenToMarket.set(m.noTokenId, { conditionId: m.conditionId, side: 'NO' });
  }

  // ─── Cache & Universe Sync ─────────────────────────────────────────────────

  protected loadCachesFromStore(now = Date.now()): void {
    this.fairValues.clear();
    for (const fv of this.store.listFairValues({ activeOnly: true, nowMs: now, limit: 250 })) {
      this.fairValues.set(fv.condition_id.trim().toLowerCase(), fv);
    }
    this.syncOpenTradesCache();
    this.hydrateRecentClosedBlotter();
  }

  protected syncOpenTradesCache(): void {
    this.openTrades.clear();
    for (const row of this.store.list({ status: 'open', mode: 'all', limit: 500 })) {
      this.openTrades.set(row.id, row);
    }
  }

  protected async refreshSigmaAndSpots(): Promise<void> {
    const pairs: Array<['BTC' | 'ETH' | 'SOL', 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT']> = [
      ['BTC', 'BTCUSDT'],
      ['ETH', 'ETHUSDT'],
      ['SOL', 'SOLUSDT'],
    ];
    await Promise.allSettled(
      pairs.map(async ([sym, pair]) => {
        try {
          this.sigma1m[sym] = await fetchBinance1mSigma(pair);
        } catch {
          // keep prior sigma fallback
        }
        if (this.spotPrices[sym] <= 0) {
          try {
            const resp = await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${pair}`, {
              signal: AbortSignal.timeout(5_000),
            });
            if (resp.ok) {
              const d = (await resp.json()) as { price?: string };
              const p = Number(d.price);
              if (Number.isFinite(p) && p > 0) this.spotPrices[sym] = p;
            }
          } catch {
            // ignore
          }
        }
      }),
    );
  }

  protected async refreshMarketUniverse(now = Date.now()): Promise<void> {
    // PM-LIVE-LINTER (wave 90): under an active starvation streak (handoff
    // `consecutiveZeroTradeTurns >= 20`, the L4_ZERO_STREAK threshold) the
    // discovery floors relax so daily-resolving (24h..72h) markets can enter
    // the tracked universe and receive fair-value calibration. Mirrors the
    // wave-86 endgame relaxation in poly-western-alpha-endgame.ts. Discovery
    // only — entry-gate edge floors, UMA traps and `poly-risk-guard.cjs`
    // invariants stay untouched.
    const starvation = this.resolveStarvation(now);
    const gammaMarkets = this.marketFetcher
      ? await this.marketFetcher()
      : await fetchLiquidBinaryMarkets({
          minVolume24h: starvation ? DAILY_RESOLVING_UNIVERSE_FLOOR_USD : 8_000,
          minLiquidity: starvation ? DAILY_RESOLVING_UNIVERSE_FLOOR_USD : 4_000,
          maxSpread: 0.05,
          maxDaysToExpiry: 45,
          minMinutesToExpiry: 3,
          allowNonYesNoBinary: true,
          now,
        });

    const newTokens: string[] = [];
    const registerTracked = (m: GammaBinaryMarket, yesTok: string, noTok: string) => {
      const existing = this.marketsByCondition.get(m.conditionId);
      const mid = round4((m.yesPrice + (m.bestAsk ?? m.yesPrice)) / 2);
      const spec = parseCryptoBarrierSpec(m.question, m.description, m.endDateIso, now);
      if (existing) {
        existing.volume24hr = m.volume24hr;
        existing.liquidity = m.liquidity;
        existing.endDateIso = m.endDateIso;
        existing.barrierSpec = spec;
      } else {
        this.marketsByCondition.set(m.conditionId, {
          conditionId: m.conditionId,
          question: m.question,
          description: m.description,
          endDateIso: m.endDateIso,
          yesTokenId: yesTok,
          noTokenId: noTok,
          theme: inferMarketTheme(m.question, m.description),
          volume24hr: m.volume24hr,
          liquidity: m.liquidity,
          yesBestBid: m.bestBid ?? null,
          yesBestAsk: m.bestAsk ?? null,
          noBestBid: m.bestAsk !== null && m.bestAsk !== undefined ? round4(1 - m.bestAsk) : null,
          noBestAsk: m.bestBid !== null && m.bestBid !== undefined ? round4(1 - m.bestBid) : null,
          lastMid: mid,
          lastUpdateAt: now,
          midHistory: [{ ts: now, mid }],
          barrierSpec: spec,
          headlines: [],
        });
      }
      this.tokenToMarket.set(yesTok, { conditionId: m.conditionId, side: 'YES' });
      this.tokenToMarket.set(noTok, { conditionId: m.conditionId, side: 'NO' });
      if (!this.subscribedTokens.has(yesTok)) newTokens.push(yesTok);
      if (!this.subscribedTokens.has(noTok)) newTokens.push(noTok);
    };

    // PM-LIVE-LINTER (wave 107): under an active starvation streak the universe
    // sort prioritizes daily-resolving (24h..72h) markets so they survive the
    // `maxMarkets` cap instead of being evicted by high-volume non-daily markets.
    // Discovery-side only — the entry-gate edge floors, UMA traps and
    // `poly-risk-guard.cjs` invariants are untouched. Non-starvation sort is
    // byte-identical to the prior raw-volume order.
    const sharded =
      this.shardTotal > 1
        ? gammaMarkets.filter((m) => matchesMarketShard(m.conditionId, this.shardIndex, this.shardTotal))
        : gammaMarkets;
    const ordered = [...sharded].sort((a, b) => compareUniverseStarvationPriority(a, b, now, starvation));
    // Partition core markets first so high-volume sports moneylines and O/U/Spread props
    // never evict core Qwen/barrier slots or waste Qwen GPU cycles.
    const coreSelection = ordered
      .filter((m) => !isQwenGpuExcludedMarketQuestion(m.question))
      .slice(0, this.maxMarkets);
    const selectedIds = new Set(coreSelection.map((m) => m.conditionId));

    // Reserved additive slots for 0ms REA shadow arms (Bot 5 Sports FLB + Bot 4 Crypto Candles)
    // so high-volume barrier markets never starve Stage-2 REA shadow collection.
    const RESERVED_SPORTS_FLB_SLOTS = 20;
    const RESERVED_CRYPTO_CANDLE_SLOTS = 10;
    const extraSports = ordered
      .filter((m) => !selectedIds.has(m.conditionId) && isSportsFlbMarketQuestion(m.question))
      .slice(0, RESERVED_SPORTS_FLB_SLOTS);
    for (const m of extraSports) selectedIds.add(m.conditionId);
    const extraCandles = ordered
      .filter((m) => !selectedIds.has(m.conditionId) && isCryptoCandleMarketQuestion(m.question))
      .slice(0, RESERVED_CRYPTO_CANDLE_SLOTS);
    for (const m of extraCandles) selectedIds.add(m.conditionId);

    for (const m of [...coreSelection, ...extraSports, ...extraCandles]) {
      if (m.yesTokenId && m.noTokenId) {
        registerTracked(m, m.yesTokenId, m.noTokenId);
      }
    }

    // Also ensure every open trade's market has live WS token mapping
    for (const t of this.openTrades.values()) {
      if (this.marketsByCondition.has(t.market_id)) continue;
      const meta = await fetchClobMarketMeta(t.market_id);
      if (!meta || !meta.tokens) continue;
      const pair = resolveBinaryTokenIds(meta.tokens);
      if (!pair) continue;
      registerTracked(
        {
          conditionId: t.market_id,
          question: meta.question ?? t.market_id,
          description: meta.description ?? '',
          yesPrice: 0.5,
          noPrice: 0.5,
          volume24hr: 0,
          liquidity: 0,
          endDateIso: meta.end_date_iso ?? null,
          yesTokenId: pair.yesTokenId,
          noTokenId: pair.noTokenId,
        },
        pair.yesTokenId,
        pair.noTokenId,
      );
    }

    // Prune expired markets AND markets dropped from the active Gamma selection
    // (preserving any market with an open trade or resting maker ambush) so 24/7 operation stays bounded.
    const protectedMarkets = new Set<string>();
    for (const t of this.openTrades.values()) protectedMarkets.add(t.market_id);
    try {
      for (const a of listMakerAmbushes(this.store, { restingOnly: true, nowMs: now, mode: 'all' })) {
        protectedMarkets.add(a.condition_id);
      }
    } catch {
      // Non-fatal: fall back to openTrades protection only
    }
    const hasFreshSelection = selectedIds.size > 0;
    const evictedTokens: string[] = [];
    for (const [cid, tm] of this.marketsByCondition.entries()) {
      if (protectedMarkets.has(cid)) continue;
      let shouldEvict = hasFreshSelection && !selectedIds.has(cid);
      if (!shouldEvict && tm.endDateIso) {
        const endMs = Date.parse(tm.endDateIso);
        if (Number.isFinite(endMs) && endMs < now - 60_000) {
          shouldEvict = true;
        }
      }
      if (shouldEvict) {
        this.marketsByCondition.delete(cid);
        this.tokenToMarket.delete(tm.yesTokenId);
        this.tokenToMarket.delete(tm.noTokenId);
        evictedTokens.push(tm.yesTokenId, tm.noTokenId);
      }
    }

    if (evictedTokens.length > 0) {
      this.unsubscribeTokens(evictedTokens);
    }
    if (newTokens.length > 0) {
      this.subscribeTokens(newTokens);
    }

    // Enqueue uncalibrated or expired liquid markets at P3 so Qwen 4 constantly refreshes watchbook.
    // Skip 0ms pure quant-math REA markets (sports FLB / crypto candles) so Qwen GPU stays focused on core markets.
    let sportsFlbCount = 0;
    let cryptoCandleCount = 0;
    for (const tm of this.marketsByCondition.values()) {
      const isSports = isSportsFlbMarketQuestion(tm.question);
      const isCandle = isCryptoCandleMarketQuestion(tm.question);
      if (isSports) sportsFlbCount += 1;
      if (isCandle) cryptoCandleCount += 1;
      if (tm.barrierSpec || isQwenGpuExcludedMarketQuestion(tm.question) || !this.passesCalibrationVolumeGate(tm, now, starvation)) continue;
      const fv = this.fairValues.get(tm.conditionId.trim().toLowerCase());
      if (!fv || fv.expires_at <= now + 3 * 60_000) {
        this.enqueueBrainTask({ conditionId: tm.conditionId, priority: 3, reason: 'initial-or-ttl-refresh', queuedAt: now });
      }
    }

    this.logInfo(
      `[UNIVERSE] Synced trackedMarkets=${this.marketsByCondition.size}, tokens=${this.tokenToMarket.size}, barrierBots=${Array.from(this.marketsByCondition.values()).filter((m) => m.barrierSpec !== null).length}, sportsFlb=${sportsFlbCount}, cryptoCandles=${cryptoCandleCount}, brainQueue=${this.brainQueue.length}${starvation ? ', starvationMode=deep' : ''}`,
    );
    this.onUniverseSynced(now);
  }

  /** Overridden by StreamerTick to run an initial 0ms Bot 5 sweep on newly synced sports markets. */
  protected onUniverseSynced(_now: number): void {
    // no-op in base layer
  }

  /**
   * PM-LIVE-LINTER (wave 90): volume gate for brain-queue calibration and the
   * watch-window uncalibrated-catalyst trigger. Non-daily markets keep the
   * strict 10k floor; daily-resolving (24h..72h) markets keep the 10k floor
   * normally but drop to DAILY_RESOLVING_CALIBRATION_FLOOR_USD under an active
   * starvation streak so the desk keeps calibrating the markets that resolve
   * soonest. Discovery-only relaxation — no entry/edge floor is touched.
   */
  protected passesCalibrationVolumeGate(tm: TrackedMarket, now: number, starvation: boolean): boolean {
    if (tm.volume24hr >= 10_000) return true;
    if (!starvation) return false;
    const hoursLeft = candidateHoursLeft(tm.endDateIso, now);
    if (hoursLeft === null || hoursLeft < 24 || hoursLeft > 72) return false;
    return tm.volume24hr >= DAILY_RESOLVING_CALIBRATION_FLOOR_USD;
  }
}