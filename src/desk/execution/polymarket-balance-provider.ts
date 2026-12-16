/**
 * Polymarket Balance Provider
 * Computes collateral balances and token positions from LiveOrderManager and options.
 */

import { type ExchangeBalance } from '../arbitrage/connectors/types';
import type { LiveOrderManager } from './live-order-manager';
import type { PolymarketCollateralLocks } from './polymarket-collateral-locks';
import type { PolymarketConnectorOptions } from './polymarket-connector-types';

function applyLocksToUsdc(
  total: number,
  baseUsed: number,
  locks?: PolymarketCollateralLocks,
): { free: number; used: number; total: number } {
  const used = locks
    ? Math.max(baseUsed, locks.getReservedOrdersUsdc()) + locks.getUnsettledBuySpendUsdc()
    : baseUsed;
  return { free: Math.max(0, total - used), used, total };
}

export async function fetchPolymarketBalance(
  options: PolymarketConnectorOptions,
  liveOrderManager?: LiveOrderManager,
  collateralLocks?: PolymarketCollateralLocks,
): Promise<ExchangeBalance> {
  if (options.balanceProvider) {
    if (collateralLocks) {
      const ticket = collateralLocks.beginRefresh();
      const provided = await options.balanceProvider();
      if (provided.USDC) {
        const refresh = collateralLocks.applyRefresh(ticket, provided.USDC.total);
        if (refresh.status === 'FRESH') {
          return {
            ...provided,
            USDC: applyLocksToUsdc(refresh.totalUsdc, provided.USDC.used, collateralLocks),
          };
        }
        const lastTotal = collateralLocks.getLastVenueTotalUsdc();
        const locked = collateralLocks.getTotalLockedUsdc();
        return {
          ...provided,
          USDC: { free: collateralLocks.computeFreeUsdc(lastTotal), used: locked, total: lastTotal },
        };
      }
      return provided;
    }
    return options.balanceProvider();
  }

  const balances: ExchangeBalance = {};
  const defaultUsdc = options.defaultUsdcBalance ?? 10_000;
  let orderReservedUsdc = 0;

  if (liveOrderManager) {
    for (const order of liveOrderManager.getActiveOrders()) {
      if (order.side === 'BUY' && (order.status === 'pending' || order.status === 'delayed')) {
        orderReservedUsdc += order.size * order.price;
      }
    }

    const tracker = liveOrderManager.positionTracker;
    if (tracker && typeof tracker.getPositions === 'function') {
      for (const pos of tracker.getPositions()) {
        if (pos.size > 0) {
          balances[pos.tokenId] = {
            free: pos.size,
            used: 0,
            total: pos.size,
          };
        }
      }
    }
  }

  balances.USDC = applyLocksToUsdc(defaultUsdc, orderReservedUsdc, collateralLocks);
  return balances;
}
