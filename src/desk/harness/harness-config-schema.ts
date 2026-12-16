/**
 * Harness Configuration Schema — strictly typed editable surface for recursive
 * harness optimization. Never permits arbitrary executable code or filesystem mutation.
 */

import { z } from 'zod';

export const HarnessAxisSchema = z.enum(['INV', 'DOM']);
export type HarnessAxis = z.infer<typeof HarnessAxisSchema>;

export const HarnessRunModeSchema = z.enum(['parallel', 'sequential']);
export type HarnessRunMode = z.infer<typeof HarnessRunModeSchema>;

export const HarnessThresholdsSchema = z
  .object({
    minConfidence: z.number().min(0).max(1),
    minExpectedEdge: z.number().min(0).max(1),
    maxSlippagePct: z.number().min(0).max(0.5),
    kellyFractionCap: z.number().min(0.01).max(1),
  })
  .strict();

export type HarnessThresholds = z.infer<typeof HarnessThresholdsSchema>;

export const HarnessConfigSchema = z
  .object({
    id: z.string().min(1),
    version: z.number().int().min(1),
    domain: z.string().min(1),
    systemPromptFragments: z.record(z.string(), z.string().max(4000)),
    personaWeights: z.record(z.string(), z.number().min(0).max(5)),
    thresholds: HarnessThresholdsSchema,
    guardrails: z.array(z.string().min(1).max(500)).max(20),
  })
  .strict();

export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;

export const HarnessEditPatchSchema = z
  .object({
    axis: HarnessAxisSchema,
    rationale: z.string().min(1).max(1000),
    systemPromptFragments: z.record(z.string(), z.string().max(4000)).optional(),
    personaWeights: z.record(z.string(), z.number().min(0).max(5)).optional(),
    thresholds: HarnessThresholdsSchema.partial().optional(),
    addGuardrails: z.array(z.string().min(1).max(500)).max(10).optional(),
    removeGuardrails: z.array(z.string().min(1)).max(10).optional(),
  })
  .strict();

export type HarnessEditPatch = z.infer<typeof HarnessEditPatchSchema>;

export interface HarnessProbeMetrics {
  /** Empirical primary metric (e.g. Sharpe, composite Brier/CLV score). */
  empiricalScore: number;
  sharpe?: number;
  brierScore?: number;
  clv?: number;
  winRate?: number;
  maxDrawdown?: number;
  sampleCount?: number;
}

export interface HarnessRolloutResult {
  label: string;
  config: HarnessConfig;
  valid: boolean;
  outputSummary: string;
  metrics?: HarnessProbeMetrics;
  costUsd: number;
  tokensUsed: number;
  error?: string;
}

/**
 * Immutably apply a schema-validated patch to a base HarnessConfig.
 * Throws ZodError if either input or resulting config violates bounds.
 */
export function applyHarnessPatch(
  base: HarnessConfig,
  patch: HarnessEditPatch,
  nextId?: string,
): HarnessConfig {
  const validBase = HarnessConfigSchema.parse(base);
  const validPatch = HarnessEditPatchSchema.parse(patch);

  const removeSet = new Set(validPatch.removeGuardrails ?? []);
  const keptGuardrails = validBase.guardrails.filter((g) => !removeSet.has(g));
  const addedGuardrails = (validPatch.addGuardrails ?? []).filter(
    (g) => !keptGuardrails.includes(g),
  );

  const merged: HarnessConfig = {
    id: nextId ?? `${validBase.id}:${validPatch.axis.toLowerCase()}:v${validBase.version + 1}`,
    version: validBase.version + 1,
    domain: validBase.domain,
    systemPromptFragments: {
      ...validBase.systemPromptFragments,
      ...(validPatch.systemPromptFragments ?? {}),
    },
    personaWeights: {
      ...validBase.personaWeights,
      ...(validPatch.personaWeights ?? {}),
    },
    thresholds: {
      ...validBase.thresholds,
      ...(validPatch.thresholds ?? {}),
    },
    guardrails: [...keptGuardrails, ...addedGuardrails],
  };

  return HarnessConfigSchema.parse(merged);
}

/** Create a safe default HarnessConfig for a given trading domain. */
export function createDefaultHarnessConfig(domain: string, id = 'base'): HarnessConfig {
  return HarnessConfigSchema.parse({
    id,
    version: 1,
    domain,
    systemPromptFragments: {
      core: 'Evaluate trading edge conservatively with explicit liquidity, slippage, and resolution risk checks.',
    },
    personaWeights: {
      'risk-analyst': 1.0,
      'momentum-trader': 1.0,
      contrarian: 1.0,
    },
    thresholds: {
      minConfidence: 0.6,
      minExpectedEdge: 0.02,
      maxSlippagePct: 0.015,
      kellyFractionCap: 0.25,
    },
    guardrails: [
      'Reject trades lacking verifiable liquidity or resolution clarity.',
      'Never exceed configured Kelly fraction cap.',
    ],
  });
}
