import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { StreamerWs } from '../poly-realtime-streamer-engine-ws';
import type { TrackedMarket } from '../poly-realtime-streamer-types';

const { MockWs } = vi.hoisted(() => {
  class MockWs {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    on = vi.fn();
  }
  return { MockWs };
});

vi.mock('ws', () => ({ default: MockWs }));

class TestStreamer extends StreamerWs {
  ticks: Array<{ cid: string; now: number }> = [];
  infoLogs: string[] = [];
  protected override logInfo(msg: string): void {
    this.infoLogs.push(msg);
  }
  protected override onMarketTick(tm: TrackedMarket, now: number): void {
    this.ticks.push({ cid: tm.conditionId, now });
  }
  callUnsubscribe(tokens: string[]): void {
    this.unsubscribeTokens(tokens);
  }
  callSubscribe(tokens: string[]): void {
    this.subscribeTokens(tokens);
  }
  attachSocket(ws: InstanceType<typeof MockWs>): void {
    (this as unknown as { polyWs: unknown }).polyWs = ws;
  }
  getSubscribed(): Set<string> {
    return (this as unknown as { subscribedTokens: Set<string> }).subscribedTokens;
  }
  seed(cid: string): TrackedMarket {
    const tm: TrackedMarket = {
      conditionId: cid,
      question: 'Test market',
      slug: cid,
      yesTokenId: `${cid}-yes`,
      noTokenId: `${cid}-no`,
      yesBestBid: null,
      yesBestAsk: null,
      noBestBid: null,
      noBestAsk: null,
      lastMid: null,
      lastUpdateAt: 0,
      midHistory: [],
      volume24hr: 10000,
      endDateIso: '',
    };
    const self = this as unknown as {
      marketsByCondition: Map<string, TrackedMarket>;
      tokenToMarket: Map<string, { conditionId: string; side: 'YES' | 'NO' }>;
    };
    self.marketsByCondition.set(cid, tm);
    self.tokenToMarket.set(tm.yesTokenId, { conditionId: cid, side: 'YES' });
    self.tokenToMarket.set(tm.noTokenId, { conditionId: cid, side: 'NO' });
    return tm;
  }
}

describe('PolyRealtimeStreamer CPU & WS subscription hygiene', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;
  let streamer: TestStreamer;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cpu-hygiene-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper.db'));
    streamer = new TestStreamer({
      store,
      heartbeatFile: path.join(tmpDir, 'quant-daemon.json'),
      llmUrl: 'http://127.0.0.1:8091/v1',
      llmModel: 'Qwen4-35B-A3B',
    });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sends operation: unsubscribe over open polyWs and removes evicted tokens from subscribedTokens', () => {
    const ws = new MockWs();
    streamer.attachSocket(ws);
    streamer.callSubscribe(['tok-a', 'tok-b', 'tok-c']);
    expect(streamer.getSubscribed().size).toBe(3);

    ws.send.mockClear();
    streamer.callUnsubscribe(['tok-a', 'tok-c', 'not-subscribed']);
    expect(Array.from(streamer.getSubscribed())).toEqual(['tok-b']);
    expect(ws.send).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(ws.send.mock.calls[0][0] as string);
    expect(payload).toEqual({
      assets_ids: ['tok-a', 'tok-c'],
      type: 'market',
      operation: 'unsubscribe',
    });
    expect(streamer.infoLogs.some((m) => m.includes('[WS:POLY] Unsubscribed 2 evicted tokens (remaining=1)'))).toBe(true);
  });

  it('buckets midHistory at 1-second resolution so high-frequency frames stay bounded', () => {
    const tm = streamer.seed('c-hf');
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 2000; i++) {
      const now = t0 + i * 5; // 2,000 frames over 10 seconds
      const ask = (0.52 + (i % 2) * 0.01).toFixed(2);
      streamer.handlePolymarketMessage(
        JSON.stringify({ asset_id: tm.yesTokenId, best_bid: '0.50', best_ask: ask }),
        now,
      );
    }
    expect(tm.midHistory.length).toBeLessThanOrEqual(11);
    expect(tm.midHistory.length).toBeGreaterThanOrEqual(10);
  });

  it('skips sub-second unchanged-quote ticks while ticking immediately on change and at 1Hz when unchanged', () => {
    const tm = streamer.seed('c-throttle');
    const t0 = 1_700_000_000_000;
    const sameFrame = JSON.stringify({
      asset_id: tm.yesTokenId,
      bids: [{ price: '0.50', size: '10' }],
      asks: [{ price: '0.55', size: '5' }, { price: '0.53', size: '8' }],
    });

    // First frame always ticks and finds linear min ask = 0.53
    streamer.handlePolymarketMessage(sameFrame, t0);
    expect(tm.yesBestAsk).toBe(0.53);
    expect(streamer.ticks.length).toBe(1);

    // 50 identical frames within 500ms -> all skipped
    for (let i = 1; i <= 50; i++) {
      streamer.handlePolymarketMessage(sameFrame, t0 + i * 10);
    }
    expect(streamer.ticks.length).toBe(1);

    // Identical frame at t0 + 1000ms -> 1 Hz heartbeat tick fires
    streamer.handlePolymarketMessage(sameFrame, t0 + 1_000);
    expect(streamer.ticks.length).toBe(2);

    // Changed quote at t0 + 1050ms -> immediate tick
    streamer.handlePolymarketMessage(
      JSON.stringify({ asset_id: tm.yesTokenId, best_bid: '0.51', best_ask: '0.53' }),
      t0 + 1_050,
    );
    expect(streamer.ticks.length).toBe(3);
  });
});
