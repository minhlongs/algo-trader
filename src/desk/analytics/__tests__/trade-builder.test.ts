import { describe, it, expect } from 'vitest';
import { TradeBuilder } from '../index';

describe('TradeBuilder', () => {
  it('handles zero trades cleanly', () => {
    const tb = new TradeBuilder('FIFO');
    expect(tb.getClosedTrades()).toEqual([]);
    expect(tb.getOpenLots()).toEqual([]);
  });

  it('matches FIFO vs LIFO differently for multiple open lots', () => {
    const fills = [
      { symbol: 'BTC', side: 'BUY' as const, quantity: 1, price: 100, fee: 1, timestampMs: 1_000 },
      { symbol: 'BTC', side: 'BUY' as const, quantity: 1, price: 120, fee: 1, timestampMs: 2_000 },
      { symbol: 'BTC', side: 'SELL' as const, quantity: 1, price: 130, fee: 1, timestampMs: 3_000 },
    ];

    const fifo = new TradeBuilder('FIFO');
    const lifo = new TradeBuilder('LIFO');
    for (const f of fills) {
      fifo.processFill(f);
      lifo.processFill(f);
    }

    const fifoTrades = fifo.getClosedTrades();
    const lifoTrades = lifo.getClosedTrades();
    expect(fifoTrades).toHaveLength(1);
    expect(lifoTrades).toHaveLength(1);

    // FIFO closes the $100 lot -> gross +30, fees 2 -> net +28
    expect(fifoTrades[0].entryPrice).toBe(100);
    expect(fifoTrades[0].grossPnl).toBeCloseTo(30, 8);
    expect(fifoTrades[0].netPnl).toBeCloseTo(28, 8);
    expect(fifo.getOpenLots('BTC')[0].entryPrice).toBe(120);

    // LIFO closes the $120 lot -> gross +10, fees 2 -> net +8
    expect(lifoTrades[0].entryPrice).toBe(120);
    expect(lifoTrades[0].grossPnl).toBeCloseTo(10, 8);
    expect(lifoTrades[0].netPnl).toBeCloseTo(8, 8);
    expect(lifo.getOpenLots('BTC')[0].entryPrice).toBe(100);
  });

  it('handles partial fills and prorates fees accurately', () => {
    const tb = new TradeBuilder('FIFO');
    tb.processFill({ symbol: 'ETH', side: 'BUY', quantity: 10, price: 200, fee: 10, timestampMs: 1_000 });
    tb.processFill({ symbol: 'ETH', side: 'SELL', quantity: 4, price: 250, fee: 4, timestampMs: 2_000 });

    const closed = tb.getClosedTrades();
    expect(closed).toHaveLength(1);
    expect(closed[0].quantity).toBe(4);
    expect(closed[0].grossPnl).toBeCloseTo(200, 8);
    expect(closed[0].fees).toBeCloseTo(8, 8); // 4 entry + 4 exit
    expect(closed[0].netPnl).toBeCloseTo(192, 8);

    const open = tb.getOpenLots('ETH');
    expect(open).toHaveLength(1);
    expect(open[0].quantity).toBe(6);
  });

  it('handles position flips cleanly', () => {
    const tb = new TradeBuilder('FIFO');
    tb.processFill({ symbol: 'SOL', side: 'BUY', quantity: 5, price: 100, fee: 0, timestampMs: 1_000 });
    tb.processFill({ symbol: 'SOL', side: 'SELL', quantity: 8, price: 110, fee: 0, timestampMs: 2_000 });

    const closed = tb.getClosedTrades();
    expect(closed).toHaveLength(1);
    expect(closed[0].direction).toBe('LONG');
    expect(closed[0].quantity).toBe(5);
    expect(closed[0].netPnl).toBeCloseTo(50, 8);

    const open = tb.getOpenLots('SOL');
    expect(open).toHaveLength(1);
    expect(open[0].direction).toBe('SHORT');
    expect(open[0].quantity).toBe(3);
    expect(open[0].entryPrice).toBe(110);
  });

  it('handles binary prediction-market $0 and $1 settlement exits', () => {
    const tb = new TradeBuilder('FIFO');
    // Winning YES contract: bought at $0.40, settles at $1.00
    tb.processFill({ symbol: 'YES_WIN', side: 'BUY', quantity: 100, price: 0.4, fee: 0.5, timestampMs: 1_000 });
    tb.processFill({ symbol: 'YES_WIN', side: 'SELL', quantity: 100, price: 1.0, fee: 0, timestampMs: 5_000 });

    // Losing YES contract: bought at $0.60, settles at $0.00
    tb.processFill({ symbol: 'YES_LOSE', side: 'BUY', quantity: 100, price: 0.6, fee: 0.5, timestampMs: 1_000 });
    tb.processFill({ symbol: 'YES_LOSE', side: 'SELL', quantity: 100, price: 0.0, fee: 0, timestampMs: 5_000 });

    const [win, lose] = tb.getClosedTrades();
    expect(win.netPnl).toBeCloseTo(59.5, 8);
    expect(win.isWin).toBe(true);
    expect(lose.netPnl).toBeCloseTo(-60.5, 8);
    expect(lose.isWin).toBe(false);
  });

  it('computes MAE, MFE, and end-trade drawdown accurately from intra-trade prices', () => {
    const tb = new TradeBuilder('FIFO');
    tb.processFill({ symbol: 'BTC', side: 'BUY', quantity: 2, price: 100, fee: 2, timestampMs: 1_000 });
    tb.setMarketPrice('BTC', 90);  // adverse -10 * 2 = -20
    tb.setMarketPrice('BTC', 130); // favorable +30 * 2 = +60
    tb.processFill({ symbol: 'BTC', side: 'SELL', quantity: 2, price: 115, fee: 2, timestampMs: 4_000 });

    const [trade] = tb.getClosedTrades();
    expect(trade.mae).toBeCloseTo(-20, 8);
    expect(trade.mfe).toBeCloseTo(60, 8);
    // grossPnl = 30, fees = 4, netPnl = 26 -> endTradeDrawdown = grossPnl - mfe = 30 - 60 = -30
    expect(trade.netPnl).toBeCloseTo(26, 8);
    expect(trade.endTradeDrawdown).toBeCloseTo(-30, 8);
    expect(trade.durationMs).toBe(3_000);
  });

  it('reports endTradeDrawdown === 0 when exiting at exact peak even with non-zero fees', () => {
    const tb = new TradeBuilder('FIFO');
    tb.processFill({ symbol: 'BTC', side: 'BUY', quantity: 2, price: 100, fee: 5, timestampMs: 1_000 });
    tb.setMarketPrice('BTC', 120);
    tb.processFill({ symbol: 'BTC', side: 'SELL', quantity: 2, price: 120, fee: 5, timestampMs: 2_000 });

    const [trade] = tb.getClosedTrades();
    expect(trade.grossPnl).toBeCloseTo(40, 8);
    expect(trade.fees).toBeCloseTo(10, 8);
    expect(trade.netPnl).toBeCloseTo(30, 8);
    expect(trade.mfe).toBeCloseTo(40, 8);
    expect(trade.endTradeDrawdown).toBe(0);
  });
});
