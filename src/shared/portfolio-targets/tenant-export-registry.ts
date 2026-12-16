/**
 * Tenant Signal Export Registry
 *
 * Isolates SignalExportManager instances per tenantId so subscriber-scoped
 * portfolio target exports never cross tenant boundaries.
 *
 * Pure TypeScript (Node 22 + Cloudflare Workers compatible).
 */

import type { PortfolioTarget } from './portfolio-target';
import {
  SignalExportManager,
  type SignalExportOutcome,
  type SignalExportTarget,
} from './signal-export-manager';

export class TenantSignalExportRegistry {
  private readonly managers = new Map<string, SignalExportManager>();

  registerExporter(tenantId: string, exporter: SignalExportTarget): void {
    const normalized = tenantId.trim();
    if (!normalized) {
      throw new Error('tenantId must be a non-empty string');
    }
    let manager = this.managers.get(normalized);
    if (!manager) {
      manager = new SignalExportManager();
      this.managers.set(normalized, manager);
    }
    manager.register(exporter);
  }

  getManager(tenantId: string): SignalExportManager | undefined {
    return this.managers.get(tenantId.trim());
  }

  async exportForTenant(
    tenantId: string,
    targets: readonly PortfolioTarget[],
    metadata?: Readonly<Record<string, string>>,
  ): Promise<SignalExportOutcome[]> {
    const manager = this.getManager(tenantId);
    if (!manager) return [];
    return manager.export(targets, metadata);
  }

  listTenants(): string[] {
    return Array.from(this.managers.keys());
  }
}
