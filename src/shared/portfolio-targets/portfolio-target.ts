/**
 * PortfolioTarget & PortfolioTargetCollection
 *
 * Adapted from QuantConnect/Lean `IPortfolioTarget` & `PortfolioTargetCollection`
 * (Apache-2.0 License, Copyright QuantConnect Corporation).
 *
 * Pure TypeScript (Node 22 + Cloudflare Workers compatible).
 */

export type PortfolioTargetType = 'PERCENT' | 'QUANTITY';

export interface PortfolioTarget {
  readonly symbol: string;
  readonly quantity: number;
  readonly targetType: PortfolioTargetType;
  readonly sector?: string;
  readonly tag?: string;
  readonly expiresAtMs?: number;
}

export interface PortfolioTargetOptions {
  readonly sector?: string;
  readonly tag?: string;
  readonly expiresAtMs?: number;
}

function assertValidTargetInput(symbol: string, quantity: number, expiresAtMs?: number): string {
  const normalized = symbol.trim();
  if (!normalized) {
    throw new Error('PortfolioTarget symbol must be a non-empty string');
  }
  if (!Number.isFinite(quantity)) {
    throw new Error(`PortfolioTarget quantity for ${normalized} must be a finite number`);
  }
  if (expiresAtMs !== undefined && !Number.isFinite(expiresAtMs)) {
    throw new Error(`PortfolioTarget expiresAtMs for ${normalized} must be a finite number`);
  }
  return normalized;
}

/** Create a PERCENT-weighted PortfolioTarget (e.g. 0.25 = 25% long, -0.10 = 10% short). */
export function createPercentTarget(
  symbol: string,
  weight: number,
  opts?: PortfolioTargetOptions,
): PortfolioTarget {
  const normalized = assertValidTargetInput(symbol, weight, opts?.expiresAtMs);
  return {
    symbol: normalized,
    quantity: weight,
    targetType: 'PERCENT',
    ...(opts?.sector !== undefined ? { sector: opts.sector } : {}),
    ...(opts?.tag !== undefined ? { tag: opts.tag } : {}),
    ...(opts?.expiresAtMs !== undefined ? { expiresAtMs: opts.expiresAtMs } : {}),
  };
}

/** Create an absolute QUANTITY PortfolioTarget (e.g. 10 shares/contracts, 0 = liquidate). */
export function createQuantityTarget(
  symbol: string,
  qty: number,
  opts?: PortfolioTargetOptions,
): PortfolioTarget {
  const normalized = assertValidTargetInput(symbol, qty, opts?.expiresAtMs);
  return {
    symbol: normalized,
    quantity: qty,
    targetType: 'QUANTITY',
    ...(opts?.sector !== undefined ? { sector: opts.sector } : {}),
    ...(opts?.tag !== undefined ? { tag: opts.tag } : {}),
    ...(opts?.expiresAtMs !== undefined ? { expiresAtMs: opts.expiresAtMs } : {}),
  };
}

/**
 * Deduplicated collection of PortfolioTargets keyed by symbol.
 * Latest target added for a symbol overwrites the previous entry.
 */
export class PortfolioTargetCollection {
  private readonly targets = new Map<string, PortfolioTarget>();

  get size(): number {
    return this.targets.size;
  }

  /** Add or replace a target. Rejects empty symbols and non-finite quantities. */
  add(target: PortfolioTarget): boolean {
    const normalized = assertValidTargetInput(
      target.symbol,
      target.quantity,
      target.expiresAtMs,
    );
    const stored: PortfolioTarget =
      normalized === target.symbol ? target : { ...target, symbol: normalized };
    this.targets.set(normalized, stored);
    return true;
  }

  /** Add multiple targets sequentially, returning count added. */
  addAll(targets: readonly PortfolioTarget[]): number {
    let added = 0;
    for (const target of targets) {
      if (this.add(target)) {
        added += 1;
      }
    }
    return added;
  }

  /** Remove a target by symbol. Returns true if an entry existed. */
  remove(symbol: string): boolean {
    return this.targets.delete(symbol.trim());
  }

  /** Lookup a target by symbol. */
  get(symbol: string): PortfolioTarget | undefined {
    return this.targets.get(symbol.trim());
  }

  /** Remove all targets from the collection. */
  clear(): void {
    this.targets.clear();
  }

  /** Snapshot of all current targets. */
  values(): PortfolioTarget[] {
    return Array.from(this.targets.values());
  }

  /**
   * Remove targets whose `expiresAtMs <= nowMs`.
   * Returns the array of pruned symbols.
   */
  pruneExpired(nowMs: number): string[] {
    if (!Number.isFinite(nowMs)) {
      throw new Error('pruneExpired requires a finite nowMs timestamp');
    }
    const pruned: string[] = [];
    for (const [symbol, target] of this.targets.entries()) {
      if (target.expiresAtMs !== undefined && target.expiresAtMs <= nowMs) {
        this.targets.delete(symbol);
        pruned.push(symbol);
      }
    }
    return pruned;
  }
}
