/**
 * RaaS Insight Scorer REST Routes
 * GET  /api/v1/raas/insights/scores   — per-source insight scoring summaries
 * POST /api/v1/raas/insights/evaluate — stateless batch evaluation of insights
 *
 * Guarded by requireTier('PRO'). Inputs validated with Zod.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireTier } from '../../middleware/feature-gate';
import {
  InsightManager,
  createInitialInsightScore,
  liveInsightManager,
  type Insight,
} from '../../../signal/insights';

const insightInputSchema = z.object({
  id: z.string().min(1).max(128),
  sourceModel: z.string().min(1).max(128),
  symbol: z.string().min(1).max(128),
  type: z.enum(['PRICE', 'PROBABILITY']),
  direction: z.enum(['UP', 'FLAT', 'DOWN']),
  generatedTimeMs: z.number().finite().nonnegative(),
  closeTimeMs: z.number().finite().nonnegative(),
  periodMs: z.number().finite().nonnegative().optional(),
  referenceValue: z.number().finite(),
  referenceValueFinal: z.number().finite().optional(),
  magnitude: z.number().finite().optional(),
  confidence: z.number().finite().min(0).max(1).optional(),
  predictedProbYes: z.number().finite().min(0).max(1).optional(),
  weight: z.number().finite().optional(),
  tag: z.string().max(256).optional(),
});

const evaluateBodySchema = z.object({
  insights: z.array(insightInputSchema).max(5_000),
  prices: z
    .record(z.string().max(128), z.number().finite())
    .refine((p) => Object.keys(p).length <= 5_000, 'Too many price entries'),
  nowMs: z.number().finite().nonnegative(),
});

function toInsight(input: z.infer<typeof insightInputSchema>): Insight {
  const periodMs = input.periodMs ?? Math.max(0, input.closeTimeMs - input.generatedTimeMs);
  return {
    id: input.id,
    sourceModel: input.sourceModel,
    symbol: input.symbol,
    type: input.type,
    direction: input.direction,
    generatedTimeMs: input.generatedTimeMs,
    closeTimeMs: input.closeTimeMs,
    periodMs,
    referenceValue: input.referenceValue,
    referenceValueFinal: input.referenceValueFinal ?? input.referenceValue,
    magnitude: input.magnitude,
    confidence: input.confidence,
    ...(input.predictedProbYes !== undefined ? { predictedProbYes: input.predictedProbYes } : {}),
    weight: input.weight,
    tag: input.tag,
    score: createInitialInsightScore(input.generatedTimeMs),
  };
}

/**
 * Factory for RaaS Insights router (injectable InsightManager for unit tests).
 */
export function createRaasInsightsRouter(
  manager: InsightManager = liveInsightManager,
): Router {
  const router: Router = Router();

  router.get('/scores', requireTier('PRO'), (_req: Request, res: Response): void => {
    try {
      const summaries = manager.getSummaryBySource();
      const totalTracked =
        manager.getActiveInsights().length + manager.getClosedInsights().length;
      res.json({
        summaries,
        hasLiveFeed: summaries.length > 0,
        totalTracked,
      });
    } catch {
      res.status(500).json({ error: 'Failed to retrieve insight scores' });
    }
  });

  router.post('/evaluate', requireTier('PRO'), (req: Request, res: Response): void => {
    const parsed = evaluateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid evaluation payload',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
      return;
    }

    try {
      const { insights, prices, nowMs } = parsed.data;
      const evaluator = new InsightManager();
      evaluator.addInsights(insights.map(toInsight));
      evaluator.step(nowMs, prices);

      res.json({
        summaries: evaluator.getSummaryBySource(),
        closedCount: evaluator.getClosedInsights().length,
        activeCount: evaluator.getActiveInsights().length,
      });
    } catch {
      res.status(500).json({ error: 'Failed to evaluate insights' });
    }
  });

  return router;
}

export const raasInsightsRouter: Router = createRaasInsightsRouter();
