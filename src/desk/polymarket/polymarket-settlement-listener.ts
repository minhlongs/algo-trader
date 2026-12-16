/**
 * Polymarket Settlement Listener
 * Tracks CLOB market_resolved events and on-chain Polygon CTF payouts
 * to calculate and realize trade P&L into portfolio state.
 */

import { EventEmitter } from 'events';
import { logger } from '../../shared/utils/logger';
import type { PortfolioTelemetryHub } from '../telemetry/portfolio-telemetry-hub';
import type { EngineId } from '../portfolio/types';
import type { PolymarketOrderReconciler } from '../execution/polymarket-order-reconciler';
import type {
  PolyResolveWatchlist,
  PollDueResult,
  ResolutionFetcher,
} from './poly-resolve-watchlist';
import {
  buildMarketResolutionSettlement,
  buildCtfPayoutSettlement,
  type MarketResolutionEvent,
  type CtfPayoutEvent,
  type TrackedPosition,
  type RealizedSettlement,
  type SettlementListenerConfig,
} from './polymarket-settlement-helpers';

export {
  buildMarketResolutionSettlement,
  buildCtfPayoutSettlement,
  type MarketResolutionEvent,
  type CtfPayoutEvent,
  type TrackedPosition,
  type RealizedSettlement,
  type SettlementListenerConfig,
};

export class PolymarketSettlementListener extends EventEmitter {
  private readonly positions = new Map<string, TrackedPosition>();
  private readonly conditionPositions = new Map<string, Set<string>>();
  private readonly resolvedConditions = new Map<string, MarketResolutionEvent>();
  private readonly portfolioHub?: PortfolioTelemetryHub;
  private readonly defaultEngineId: EngineId;
  private readonly reconciler?: PolymarketOrderReconciler;
  private readonly resolveWatchlist?: PolyResolveWatchlist;

  constructor(config: SettlementListenerConfig = {}) {
    super();
    this.portfolioHub = config.portfolioHub;
    this.defaultEngineId = config.defaultEngineId ?? 'arbitrage';
    this.reconciler = config.reconciler;
    this.resolveWatchlist = config.resolveWatchlist;
  }

  public trackPosition(pos: TrackedPosition): void {
    this.positions.set(pos.positionId, pos);
    let set = this.conditionPositions.get(pos.conditionId);
    if (!set) {
      set = new Set();
      this.conditionPositions.set(pos.conditionId, set);
    }
    set.add(pos.positionId);

    const resolution = this.resolvedConditions.get(pos.conditionId);
    if (resolution) {
      this.settlePosition(pos, resolution);
    }
  }

  public untrackPosition(positionId: string): void {
    const pos = this.positions.get(positionId);
    if (pos) {
      this.conditionPositions.get(pos.conditionId)?.delete(positionId);
      this.positions.delete(positionId);
    }
  }

  public getTrackedPositions(): TrackedPosition[] {
    return Array.from(this.positions.values());
  }

  public handleMarketResolved(event: MarketResolutionEvent): RealizedSettlement[] {
    if (this.resolvedConditions.has(event.conditionId)) {
      this.resolveWatchlist?.markResolved(event.conditionId);
      return [];
    }
    this.resolveWatchlist?.markResolved(event.conditionId);
    this.resolvedConditions.set(event.conditionId, event);
    this.emit('market_resolved', event);

    const positionIds = this.conditionPositions.get(event.conditionId);
    const settlements: RealizedSettlement[] = [];

    if (positionIds) {
      for (const id of Array.from(positionIds)) {
        const pos = this.positions.get(id);
        if (pos) {
          settlements.push(this.settlePosition(pos, event));
        }
      }
    }
    return settlements;
  }

  public async pollDueResolutions(
    nowMs: number,
    fetcher: ResolutionFetcher,
  ): Promise<PollDueResult> {
    if (!this.resolveWatchlist) {
      return { polled: 0, resolved: [], failed: [], pending: [] };
    }
    return this.resolveWatchlist.pollDue(nowMs, fetcher, (payload) => {
      const outcomeIdx =
        payload.winningOutcomeIndex ?? (payload.winningOutcome.trim().toUpperCase() === 'NO' ? 1 : 0);
      this.handleMarketResolved({
        conditionId: payload.conditionId,
        winningOutcomeIndex: outcomeIdx,
        winningTokenId: payload.winningTokenId,
        payoutNumerators: outcomeIdx === 0 ? [payload.payout, 0] : [0, payload.payout],
        payoutDenominator: payload.payout > 0 ? payload.payout : 1,
        timestamp: payload.resolvedAtMs ?? nowMs,
      });
    });
  }

  public handleCtfPayout(event: CtfPayoutEvent): RealizedSettlement[] {
    this.emit('ctf_payout', event);
    const positionIds = this.conditionPositions.get(event.conditionId);
    const settlements: RealizedSettlement[] = [];

    if (positionIds) {
      for (const id of Array.from(positionIds)) {
        const pos = this.positions.get(id);
        if (pos) {
          const settlement = buildCtfPayoutSettlement(pos, event);
          this.recordSettlement(settlement, pos.engineId);
          settlements.push(settlement);
          this.untrackPosition(pos.positionId);
        }
      }
    }
    return settlements;
  }

  private settlePosition(pos: TrackedPosition, res: MarketResolutionEvent): RealizedSettlement {
    const settlement = buildMarketResolutionSettlement(pos, res);
    this.recordSettlement(settlement, pos.engineId);
    this.untrackPosition(pos.positionId);
    return settlement;
  }

  private recordSettlement(settlement: RealizedSettlement, engineId?: EngineId): void {
    const targetEngine = engineId ?? this.defaultEngineId;
    if (this.reconciler) {
      try {
        this.reconciler.settleMarketRedemption({
          marketId: settlement.conditionId,
          tokenId: settlement.tokenId,
          payoutPerShareUsdc: settlement.won ? 1 : 0,
        });
      } catch (err) {
        logger.error('[PolymarketSettlement] Failed to settle redemption in reconciler', { err });
      }
    }
    if (this.portfolioHub) {
      try {
        this.portfolioHub.ingestEngineTrade(targetEngine, settlement.realizedPnlUsd, 0);
      } catch (err) {
        logger.error('[PolymarketSettlement] Failed to ingest trade into PortfolioHub', { err });
      }
    }
    this.emit('payout_realized', settlement);
  }
}
