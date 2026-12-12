/**
 * Market-universe sync layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds tracked-market
 * registration, store cache loading (fair values + open trades), Binance
 * sigma/spot refresh and the liquid-binary-market universe sync that feeds
 * WS token subscriptions and the P3 brain refresh queue. Bodies verbatim from
 * poly-realtime-streamer-engine.ts.
 */
import { fetchBinance1mSigma, fetchClobMarketMeta } from './poly-realtime-streamer-ws';
import { fetchLiquidBinaryMarkets, type GammaBinaryMarket } from './qwen-batch-runner';
import { inferMarketTheme } from './poly-desk-inspector';
import { parseCryptoBarrierSpec, round4 } from './poly-realtime-streamer-quant';
import { StreamerCore } from './poly-realtime-streamer-engine-core';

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
    const gammaMarkets = this.marketFetcher
      ? await this.marketFetcher()
      : await fetchLiquidBinaryMarkets({
          minVolume24h: 8_000,
          minLiquidity: 4_000,
          maxSpread: 0.05,
          maxDaysToExpiry: 45,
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

    const sorted = [...gammaMarkets].sort((a, b) => b.volume24hr - a.volume24hr).slice(0, this.maxMarkets);
    for (const m of sorted) {
      if (m.yesTokenId && m.noTokenId) {
        registerTracked(m, m.yesTokenId, m.noTokenId);
      }
    }

    // Also ensure every open trade's market has live WS token mapping
    for (const t of this.openTrades.values()) {
      if (this.marketsByCondition.has(t.market_id)) continue;
      const meta = await fetchClobMarketMeta(t.market_id);
      if (!meta || !meta.tokens) continue;
      const yTok = meta.tokens.find((tok) => tok.outcome.trim().toLowerCase() === 'yes');
      const nTok = meta.tokens.find((tok) => tok.outcome.trim().toLowerCase() === 'no');
      if (!yTok || !nTok) continue;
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
          yesTokenId: yTok.token_id,
          noTokenId: nTok.token_id,
        },
        yTok.token_id,
        nTok.token_id,
      );
    }

    if (newTokens.length > 0) {
      this.subscribeTokens(newTokens);
    }

    // Enqueue uncalibrated or expired liquid markets at P3 so Qwen 4 constantly refreshes watchbook
    for (const tm of this.marketsByCondition.values()) {
      if (tm.barrierSpec || tm.volume24hr < 10_000) continue;
      const fv = this.fairValues.get(tm.conditionId.trim().toLowerCase());
      if (!fv || fv.expires_at <= now + 3 * 60_000) {
        this.enqueueBrainTask({ conditionId: tm.conditionId, priority: 3, reason: 'initial-or-ttl-refresh', queuedAt: now });
      }
    }

    this.logInfo(
      `[UNIVERSE] Synced trackedMarkets=${this.marketsByCondition.size}, tokens=${this.tokenToMarket.size}, barrierBots=${Array.from(this.marketsByCondition.values()).filter((m) => m.barrierSpec !== null).length}, brainQueue=${this.brainQueue.length}`,
    );
  }
}