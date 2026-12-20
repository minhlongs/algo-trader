/**
 * WebSocket layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds Polymarket CLOB +
 * Binance Vision socket management (connect/reconnect/backoff) and the raw
 * frame handlers that mutate tracked-market quotes and fan out to
 * `onMarketTick` / `evaluateBarrierBot`. Bodies verbatim from
 * poly-realtime-streamer-engine.ts.
 */
import WebSocket from 'ws';
import { BINANCE_WS_URL, parseWsPayload, POLY_WS_URL } from './poly-realtime-streamer-ws';
import { computeBestBid } from './poly-desk-inspector';
import { round2, round4 } from './poly-realtime-streamer-quant';
import { StreamerTick } from './poly-realtime-streamer-engine-tick';

export class StreamerWs extends StreamerTick {
  protected connectPolymarketWs(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(POLY_WS_URL);
      this.polyWs = ws;
      ws.on('open', () => {
        if (this.stopped || this.polyWs !== ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        if (this.polyPingTimer) {
          clearInterval(this.polyPingTimer);
          this.polyPingTimer = null;
        }
        const allTokens = Array.from(this.subscribedTokens);
        this.logInfo(`[WS:POLY] Connected — subscribing ${allTokens.length} CLOB tokens in 50-token chunks`);
        for (let i = 0; i < allTokens.length; i += 50) {
          ws.send(JSON.stringify({ assets_ids: allTokens.slice(i, i + 50), type: 'market' }));
        }
        // Polymarket CLOB WS closes idle connections with 1008 after ~10m without application PING
        this.polyPingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send('PING');
            } catch {
              // ignore transient send failure; close handler triggers reconnect
            }
          }
        }, 10_000);
        if (typeof this.polyPingTimer.unref === 'function') {
          this.polyPingTimer.unref();
        }
      });
      ws.on('message', (raw) => {
        this.handlePolymarketMessage(raw.toString());
      });
      ws.on('error', (err) => {
        this.logWarn('[WS:POLY] Socket error', { err: err.message });
      });
      ws.on('close', (code) => {
        if (this.polyWs !== ws) return;
        if (this.polyPingTimer) {
          clearInterval(this.polyPingTimer);
          this.polyPingTimer = null;
        }
        if (this.stopped) return;
        this.logWarn(`[WS:POLY] Disconnected (code=${code}) — reconnecting in 3s`);
        this.reconnectPolyTimer = setTimeout(() => this.connectPolymarketWs(), 3_000);
      });
    } catch (err) {
      this.logWarn('[WS:POLY] Connect exception — retrying in 5s', { err: (err as Error).message });
      this.reconnectPolyTimer = setTimeout(() => this.connectPolymarketWs(), 5_000);
    }
  }

  protected override triggerBinanceReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectBinanceTimer) {
      clearTimeout(this.reconnectBinanceTimer);
      this.reconnectBinanceTimer = null;
    }
    const staleWs = this.binanceWs;
    this.binanceWs = null;
    if (staleWs) {
      try {
        if (typeof staleWs.terminate === 'function') {
          staleWs.terminate();
        } else {
          staleWs.close();
        }
      } catch {
        // Ignore termination error on dead socket
      }
    }
    this.lastBinanceTickAt = Date.now();
    this.connectBinanceWs();
  }

  protected connectBinanceWs(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(BINANCE_WS_URL);
      this.binanceWs = ws;
      ws.on('open', () => {
        if (this.lastBinanceTickAt === 0) {
          this.lastBinanceTickAt = Date.now();
        }
        this.logInfo('[WS:BINANCE] Connected to live BTC/ETH/SOL bookTicker stream');
      });
      ws.on('message', (raw) => {
        this.handleBinanceMessage(raw.toString());
      });
      ws.on('error', (err) => {
        this.logWarn('[WS:BINANCE] Socket error', { err: err.message });
      });
      ws.on('close', () => {
        if (this.stopped || this.binanceWs !== ws) return;
        this.binanceStale = true;
        this.logWarn('[WS:BINANCE] Disconnected — reconnecting in 3s');
        this.reconnectBinanceTimer = setTimeout(() => this.connectBinanceWs(), 3_000);
      });
    } catch {
      this.binanceStale = true;
      this.reconnectBinanceTimer = setTimeout(() => this.connectBinanceWs(), 5_000);
    }
  }

  /** Process one raw Polymarket CLOB WS frame (exposed for unit tests). */
  handlePolymarketMessage(raw: string, now = Date.now()): void {
    const updates = parseWsPayload(raw);
    if (updates.length === 0) return;
    this.wsMessagesCount += updates.length;

    const touchedConditions = new Set<string>();
    for (const u of updates) {
      const ref = this.tokenToMarket.get(u.assetId);
      if (!ref) continue;
      const tm = this.marketsByCondition.get(ref.conditionId);
      if (!tm) continue;

      let bid: number | null = null;
      let ask: number | null = null;
      if (u.kind === 'book') {
        bid = computeBestBid(u.bids);
        let bestAsk = Infinity;
        for (const a of u.asks) {
          const p = Number(a.price);
          if (Number.isFinite(p) && p > 0 && p < 1 && p < bestAsk) bestAsk = p;
        }
        ask = bestAsk < Infinity ? round4(bestAsk) : null;
      } else {
        bid = u.bestBid;
        ask = u.bestAsk;
        if (bid === null && ask === null && u.lastPrice !== null) {
          bid = round4(Math.max(0.01, u.lastPrice - 0.01));
          ask = round4(Math.min(0.99, u.lastPrice + 0.01));
        }
      }

      const prevYesBid = tm.yesBestBid;
      const prevYesAsk = tm.yesBestAsk;
      const prevNoBid = tm.noBestBid;
      const prevNoAsk = tm.noBestAsk;
      const prevUpdateAt = tm.lastUpdateAt;

      if (ref.side === 'YES') {
        if (bid !== null) tm.yesBestBid = bid;
        if (ask !== null) {
          tm.yesBestAsk = ask;
          if (tm.yesMinAsk === undefined || tm.yesMinAsk === null || ask <= tm.yesMinAsk) {
            tm.yesMinAsk = ask;
            tm.yesMinAskAt = now;
          }
        }
      } else {
        if (bid !== null) tm.noBestBid = bid;
        if (ask !== null) {
          tm.noBestAsk = ask;
          if (tm.noMinAsk === undefined || tm.noMinAsk === null || ask <= tm.noMinAsk) {
            tm.noMinAsk = ask;
            tm.noMinAskAt = now;
          }
        }
      }

      const quoteChanged =
        prevUpdateAt === 0 ||
        tm.yesBestBid !== prevYesBid ||
        tm.yesBestAsk !== prevYesAsk ||
        tm.noBestBid !== prevNoBid ||
        tm.noBestAsk !== prevNoAsk;
      const shouldTick = quoteChanged || now - prevUpdateAt >= 1_000;

      const mid =
        tm.yesBestBid !== null && tm.yesBestAsk !== null
          ? round4((tm.yesBestBid + tm.yesBestAsk) / 2)
          : tm.yesBestAsk ?? tm.yesBestBid;
      if (mid !== null) {
        tm.lastMid = mid;
        if (shouldTick) tm.lastUpdateAt = now;
        const lastHist = tm.midHistory[tm.midHistory.length - 1];
        if (lastHist && now - lastHist.ts < 1_000) {
          lastHist.mid = mid;
        } else {
          tm.midHistory.push({ ts: now, mid });
          const cutoff = now - 5 * 60_000;
          while (tm.midHistory.length > 1 && tm.midHistory[0].ts < cutoff) {
            tm.midHistory.shift();
          }
        }
      }
      if (shouldTick) {
        touchedConditions.add(tm.conditionId);
      }
    }

    for (const cid of touchedConditions) {
      const tm = this.marketsByCondition.get(cid);
      if (tm) this.onMarketTick(tm, now);
    }
  }

  private handleBinanceMessage(raw: string, now = Date.now()): void {
    try {
      const msg = JSON.parse(raw) as { data?: { s?: string; b?: string; a?: string } };
      const symRaw = msg.data?.s;
      const b = Number(msg.data?.b);
      const a = Number(msg.data?.a);
      // D1 fix (EVERGREEN-INVARIANT-...-ENGINE-WS): fail-closed finiteness guard.
      // `!(b > 0)` alone lets ±Infinity through (Number("Infinity") > 0 === true),
      // and a non-finite spot leaks into computeCryptoBarrierProbYes, which
      // returns the clamped 0.95 (fabricated certainty) for non-touch barriers —
      // a fake edge that could green-light a bogus entry. Consistent with
      // toFinitePrice / flushMtmSnapshot D2 / sanitizeTargetUsd codebase-wide.
      if (!symRaw || !Number.isFinite(b) || !(b > 0) || !Number.isFinite(a) || !(a > 0)) return;
      const mid = round2((b + a) / 2);
      // D1 companion: finite-but-overflowing b+a can still overflow the
      // midpoint to Infinity (e.g. b = a = Number.MAX_VALUE) — reject it too.
      if (!Number.isFinite(mid)) return;
      const key = symRaw === 'BTCUSDT' ? 'BTC' : symRaw === 'ETHUSDT' ? 'ETH' : symRaw === 'SOLUSDT' ? 'SOL' : null;
      if (!key) return;

      this.spotPrices[key] = mid;
      this.binanceTicksCount++;
      this.lastBinanceTickAt = now;
      this.binanceStale = false;

      if (now - this.lastBarrierSpotSweepAt < 1_000) return;
      const prev = this.lastBarrierSpot[key];
      const pctMove = prev > 0 ? Math.abs(mid - prev) / prev : 1;
      if (pctMove < 0.0025) return;

      this.lastBarrierSpotSweepAt = now;
      this.lastBarrierSpot[key] = mid;

      for (const tm of this.marketsByCondition.values()) {
        if (tm.barrierSpec?.asset === key) {
          void this.evaluateBarrierBot(tm, now);
        }
      }
    } catch {
      // ignore malformed tick
    }
  }
}