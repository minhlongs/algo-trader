/**
 * RaaS Portfolio Target Export REST Routes
 * POST /api/v1/raas/targets/export — apply risk mutation pipeline & fan-out export
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireTier } from '../../middleware/feature-gate';
import {
  CompositeRiskManagementPipeline,
  MaxDrawdownPerSecurityRiskModel,
  MaxSectorExposureRiskModel,
  PortfolioTargetCollection,
  SignalExportManager,
  TrailingStopRiskModel,
  type RiskContext,
  type RiskManagementModel,
} from '../../../shared/portfolio-targets';

const portfolioTargetSchema = z.object({
  symbol: z.string().trim().min(1).max(64),
  quantity: z.number().finite(),
  targetType: z.enum(['PERCENT', 'QUANTITY']),
  sector: z.string().trim().min(1).max(64).optional(),
  tag: z.string().trim().min(1).max(128).optional(),
  expiresAtMs: z.number().finite().optional(),
});

const positionRiskSnapshotSchema = z.object({
  quantity: z.number().finite(),
  unrealizedPnlPct: z.number().finite(),
  peakUnrealizedPnlPct: z.number().finite().optional(),
  sector: z.string().trim().min(1).max(64).optional(),
});

const riskContextSchema = z.object({
  nowMs: z.number().finite().optional(),
  positions: z
    .record(z.string().max(64), positionRiskSnapshotSchema)
    .default({})
    .refine((p) => Object.keys(p).length <= 500, 'Too many positions'),
});

const riskConfigSchema = z.object({
  maxDrawdownPct: z.number().finite().positive().optional(),
  trailingDrawdownPct: z.number().finite().positive().optional(),
  maxSectorWeight: z.number().finite().positive().optional(),
});

const exportTargetsBodySchema = z.object({
  targets: z.array(portfolioTargetSchema).min(1).max(500),
  riskContext: riskContextSchema.optional(),
  riskConfig: riskConfigSchema.optional(),
  metadata: z
    .record(z.string().max(64), z.string().max(256))
    .refine((m) => Object.keys(m).length <= 50, 'Too many metadata entries')
    .optional(),
});

function buildRiskModels(config?: z.infer<typeof riskConfigSchema>): RiskManagementModel[] {
  if (!config) return [];
  const models: RiskManagementModel[] = [];
  if (config.maxDrawdownPct !== undefined) {
    models.push(new MaxDrawdownPerSecurityRiskModel(config.maxDrawdownPct));
  }
  if (config.trailingDrawdownPct !== undefined) {
    models.push(new TrailingStopRiskModel(config.trailingDrawdownPct));
  }
  if (config.maxSectorWeight !== undefined) {
    models.push(new MaxSectorExposureRiskModel(config.maxSectorWeight));
  }
  return models;
}

export function createRaasTargetsRouter(
  manager: SignalExportManager = new SignalExportManager(),
): Router {
  const router = Router();

  router.post('/export', requireTier('PRO'), async (req: Request, res: Response): Promise<void> => {
    const role = (req as Request & { claims?: { role?: string } }).claims?.role;
    if (role !== 'admin') {
      res.status(403).json({ error: 'Admin role required for global portfolio target export' });
      return;
    }

    const parsed = exportTargetsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid portfolio target export payload',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
      return;
    }

    try {
      const { targets, riskContext, riskConfig, metadata } = parsed.data;
      const nowMs = riskContext?.nowMs ?? Date.now();

      const collection = new PortfolioTargetCollection();
      collection.addAll(targets);
      collection.pruneExpired(nowMs);

      const context: RiskContext = {
        nowMs,
        positions: riskContext?.positions ?? {},
      };

      const pipeline = new CompositeRiskManagementPipeline(buildRiskModels(riskConfig));
      const { targets: adjustedTargets, auditTrail } = pipeline.run(collection.values(), context);
      const exportResults = await manager.export(adjustedTargets, metadata);
      const hasExporters = manager.getExporters().length > 0;

      res.json({
        ...(hasExporters ? {} : { status: 'no_exporters_configured' as const }),
        adjustedTargets,
        auditTrail,
        exportResults,
      });
    } catch {
      res.status(500).json({ error: 'Failed to export portfolio targets' });
    }
  });

  return router;
}

export const raasTargetsRouter: Router = createRaasTargetsRouter();
