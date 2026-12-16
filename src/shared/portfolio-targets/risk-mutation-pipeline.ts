/**
 * Risk Mutation Pipeline
 *
 * Adapted from QuantConnect/Lean `IRiskManagementModel` & `CompositeRiskManagementModel`
 * (Apache-2.0 License, Copyright QuantConnect Corporation).
 *
 * Pure TypeScript (Node 22 + Cloudflare Workers compatible).
 */

import type { PortfolioTarget } from './portfolio-target';

export interface PositionRiskSnapshot {
  readonly quantity: number;
  readonly unrealizedPnlPct: number;
  readonly peakUnrealizedPnlPct?: number;
  readonly sector?: string;
}

export interface RiskContext {
  readonly nowMs: number;
  readonly positions: Readonly<Record<string, PositionRiskSnapshot>>;
}

export interface RiskManagementModel {
  readonly name: string;
  manageRisk(targets: readonly PortfolioTarget[], context: RiskContext): PortfolioTarget[];
}

export interface RiskAuditEntry {
  readonly model: string;
  readonly mutatedSymbols: readonly string[];
}

export interface RiskPipelineResult {
  readonly targets: PortfolioTarget[];
  readonly auditTrail: RiskAuditEntry[];
}

function upsertTarget(map: Map<string, PortfolioTarget>, target: PortfolioTarget): void {
  map.set(target.symbol, target);
}

/**
 * Liquidates (`quantity: 0`, tagged `risk:max-drawdown`) any held position
 * whose `unrealizedPnlPct <= -maxDrawdownPct`.
 */
export class MaxDrawdownPerSecurityRiskModel implements RiskManagementModel {
  readonly name = 'MaxDrawdownPerSecurityRiskModel';
  private readonly maxDrawdownPct: number;

  constructor(maxDrawdownPct: number) {
    if (!Number.isFinite(maxDrawdownPct) || maxDrawdownPct <= 0) {
      throw new Error('maxDrawdownPct must be a positive finite number');
    }
    this.maxDrawdownPct = maxDrawdownPct;
  }

  manageRisk(targets: readonly PortfolioTarget[], context: RiskContext): PortfolioTarget[] {
    const bySymbol = new Map<string, PortfolioTarget>(targets.map((t) => [t.symbol, t]));

    for (const [symbol, pos] of Object.entries(context.positions)) {
      if (pos.quantity === 0) continue;
      if (pos.unrealizedPnlPct <= -this.maxDrawdownPct) {
        const existing = bySymbol.get(symbol);
        upsertTarget(bySymbol, {
          symbol,
          quantity: 0,
          targetType: existing?.targetType ?? 'QUANTITY',
          ...(existing?.sector ?? pos.sector ? { sector: existing?.sector ?? pos.sector } : {}),
          tag: 'risk:max-drawdown',
          ...(existing?.expiresAtMs !== undefined ? { expiresAtMs: existing.expiresAtMs } : {}),
        });
      }
    }

    return Array.from(bySymbol.values());
  }
}

/**
 * Liquidates (`quantity: 0`, tagged `risk:trailing-stop`) any held position
 * whose `peakUnrealizedPnlPct - unrealizedPnlPct >= trailingDrawdownPct`
 * (only when `peakUnrealizedPnlPct > 0`).
 */
export class TrailingStopRiskModel implements RiskManagementModel {
  readonly name = 'TrailingStopRiskModel';
  private readonly trailingDrawdownPct: number;

  constructor(trailingDrawdownPct: number) {
    if (!Number.isFinite(trailingDrawdownPct) || trailingDrawdownPct <= 0) {
      throw new Error('trailingDrawdownPct must be a positive finite number');
    }
    this.trailingDrawdownPct = trailingDrawdownPct;
  }

  manageRisk(targets: readonly PortfolioTarget[], context: RiskContext): PortfolioTarget[] {
    const bySymbol = new Map<string, PortfolioTarget>(targets.map((t) => [t.symbol, t]));

    for (const [symbol, pos] of Object.entries(context.positions)) {
      if (pos.quantity === 0) continue;
      const peak = pos.peakUnrealizedPnlPct;
      if (peak === undefined || peak <= 0) continue;

      if (peak - pos.unrealizedPnlPct >= this.trailingDrawdownPct) {
        const existing = bySymbol.get(symbol);
        upsertTarget(bySymbol, {
          symbol,
          quantity: 0,
          targetType: existing?.targetType ?? 'QUANTITY',
          ...(existing?.sector ?? pos.sector ? { sector: existing?.sector ?? pos.sector } : {}),
          tag: 'risk:trailing-stop',
          ...(existing?.expiresAtMs !== undefined ? { expiresAtMs: existing.expiresAtMs } : {}),
        });
      }
    }

    return Array.from(bySymbol.values());
  }
}

/**
 * Scales down `PERCENT` targets within any sector whose sum of `|quantity|`
 * exceeds `maxSectorWeight`, preserving sign and proportionality.
 */
export class MaxSectorExposureRiskModel implements RiskManagementModel {
  readonly name = 'MaxSectorExposureRiskModel';
  private readonly maxSectorWeight: number;

  constructor(maxSectorWeight: number) {
    if (!Number.isFinite(maxSectorWeight) || maxSectorWeight <= 0) {
      throw new Error('maxSectorWeight must be a positive finite number');
    }
    this.maxSectorWeight = maxSectorWeight;
  }

  manageRisk(targets: readonly PortfolioTarget[], context: RiskContext): PortfolioTarget[] {
    const sectorTotals = new Map<string, number>();

    for (const target of targets) {
      if (target.targetType !== 'PERCENT') continue;
      const sector = target.sector ?? context.positions[target.symbol]?.sector;
      if (!sector) continue;
      sectorTotals.set(sector, (sectorTotals.get(sector) ?? 0) + Math.abs(target.quantity));
    }

    return targets.map((target) => {
      if (target.targetType !== 'PERCENT' || target.quantity === 0) return target;
      const sector = target.sector ?? context.positions[target.symbol]?.sector;
      if (!sector) return target;

      const total = sectorTotals.get(sector) ?? 0;
      if (total <= this.maxSectorWeight || total === 0) return target;

      const scale = this.maxSectorWeight / total;
      return {
        ...target,
        quantity: target.quantity * scale,
        tag: target.tag ? `${target.tag}|risk:max-sector` : 'risk:max-sector',
      };
    });
  }
}

function diffMutatedSymbols(
  before: readonly PortfolioTarget[],
  after: readonly PortfolioTarget[],
): string[] {
  const beforeMap = new Map<string, PortfolioTarget>(before.map((t) => [t.symbol, t]));
  const mutated: string[] = [];

  for (const next of after) {
    const prev = beforeMap.get(next.symbol);
    if (!prev || prev.quantity !== next.quantity || prev.tag !== next.tag) {
      mutated.push(next.symbol);
    }
  }
  return mutated;
}

/**
 * Chains multiple `RiskManagementModel`s sequentially and records an audit trail
 * of symbols mutated by each model.
 */
export class CompositeRiskManagementPipeline {
  private readonly models: readonly RiskManagementModel[];

  constructor(models: readonly RiskManagementModel[]) {
    this.models = [...models];
  }

  run(targets: readonly PortfolioTarget[], context: RiskContext): RiskPipelineResult {
    let current: PortfolioTarget[] = [...targets];
    const auditTrail: RiskAuditEntry[] = [];

    for (const model of this.models) {
      const next = model.manageRisk(current, context);
      const mutatedSymbols = diffMutatedSymbols(current, next);
      auditTrail.push({ model: model.name, mutatedSymbols });
      current = next;
    }

    return { targets: current, auditTrail };
  }
}
