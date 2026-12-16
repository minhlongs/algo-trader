/**
 * Qwen Drift Harness Optimizer — offline/async contrastive INV/DOM sweep
 * triggered when qwen-signals-loop.ts detects rolling 7d quality drift.
 *
 * Strictly observational / advisory: proposes and empirically scores candidate
 * HarnessConfig adjustments, records distilled lessons in ExperienceLibrary,
 * and returns a structured DriftOptimizationReport for human review.
 * Never auto-disables or mutates live execution state.
 */

import {
  BudgetLedger,
  createDefaultHarnessConfig,
  evaluateTradesEmpirically,
  runHarnessRecursion,
  type BinaryInsightObservation,
  type BudgetLedgerSummary,
  type ExperienceLibrary,
  type HarnessConfig,
  type HarnessProbeRunner,
  type HarnessProposer,
  type HarnessRunMode,
  type RecursionRunResult,
} from '../harness';
import { getPolykitExperienceLibrary, resolvePolykitDomain } from '../intelligence/harness-experience-bridge';
import type { ClosedTrade, EquityPoint } from '../../shared/analytics';
import type { QualityMetrics } from './qwen-signals-helpers';

export interface DriftOptimizationInput {
  source: string;
  metrics: QualityMetrics;
  triggerReasons: readonly string[];
  trades?: readonly ClosedTrade[];
  equityCurve?: readonly EquityPoint[];
  binaryInsights?: readonly BinaryInsightObservation[];
  baseConfig?: HarnessConfig;
  proposer?: HarnessProposer;
  probeRunner?: HarnessProbeRunner;
  experienceLibrary?: ExperienceLibrary;
  mode?: HarnessRunMode;
  k?: number;
  maxBudgetUsd?: number;
  maxTokens?: number;
  asOfTimestampMs?: number;
}

export interface DriftOptimizationReport {
  source: string;
  domain: string;
  triggerReasons: string[];
  adoptedConfig: HarnessConfig;
  improvedOverBase: boolean;
  selectionMethod: RecursionRunResult['selection']['method'];
  empiricalScore: number;
  ledgerSummary: BudgetLedgerSummary;
  distilledExperienceId?: string;
}

function buildDefaultDriftProposer(
  metrics: QualityMetrics,
  triggerReasons: readonly string[],
): HarnessProposer {
  const lowWinRate = triggerReasons.some((r) => r.includes('win_rate'));
  const lowSharpe = triggerReasons.some((r) => r.includes('sharpe'));

  return {
    async propose({ axis, baseConfig, iteration }) {
      if (axis === 'INV') {
        const nextMinConf = Math.min(
          0.9,
          Number((baseConfig.thresholds.minConfidence + (lowWinRate ? 0.06 : 0.03) * iteration).toFixed(3)),
        );
        const nextMaxSlip = Math.max(
          0.005,
          Number((baseConfig.thresholds.maxSlippagePct - 0.002 * iteration).toFixed(4)),
        );
        const nextKelly = Math.max(
          0.05,
          Number((baseConfig.thresholds.kellyFractionCap - (lowSharpe ? 0.05 : 0.02)).toFixed(3)),
        );
        return {
          patch: {
            axis: 'INV',
            rationale: `Structural drift recovery for [${triggerReasons.join(', ')}] (winRate=${metrics.winRate ?? 'n/a'}, sharpe=${metrics.sharpe ?? 'n/a'})`,
            thresholds: {
              minConfidence: nextMinConf,
              maxSlippagePct: nextMaxSlip,
              kellyFractionCap: nextKelly,
            },
            addGuardrails: ['Require positive net edge after slippage buffer during drift regime.'],
          },
          costUsd: 0,
          tokensUsed: 0,
        };
      }

      const riskWeight = Math.min(
        3.0,
        Number(((baseConfig.personaWeights['risk-analyst'] ?? 1.0) + 0.35 * iteration).toFixed(2)),
      );
      const contrarianWeight = Math.min(
        2.5,
        Number(((baseConfig.personaWeights.contrarian ?? 1.0) + 0.2 * iteration).toFixed(2)),
      );
      return {
        patch: {
          axis: 'DOM',
          rationale: `Domain persona re-weighting for ${baseConfig.domain} under drift`,
          personaWeights: {
            'risk-analyst': riskWeight,
            contrarian: contrarianWeight,
          },
          systemPromptFragments: {
            driftRecovery: `Recent 7d drift detected (${triggerReasons.join(', ')}); scrutinize liquidity depth and resolution edge.`,
          },
        },
        costUsd: 0,
        tokensUsed: 0,
      };
    },

    async compose({ invRollout, domRollout }) {
      return {
        patch: {
          axis: 'INV',
          rationale: 'Compose best structural thresholds (INV) with domain persona weights (DOM)',
          thresholds: invRollout.config.thresholds,
          personaWeights: domRollout.config.personaWeights,
          systemPromptFragments: domRollout.config.systemPromptFragments,
          addGuardrails: ['Apply composed INV+DOM drift recovery config pending human review.'],
        },
        costUsd: 0,
        tokensUsed: 0,
      };
    },
  };
}

function buildEmpiricalDriftProbeRunner(
  input: DriftOptimizationInput,
): HarnessProbeRunner {
  const trades = input.trades ?? [];
  const baseEval = evaluateTradesEmpirically({
    trades,
    equityCurve: input.equityCurve,
    binaryInsights: input.binaryInsights,
  });

  return {
    async probe(config: HarnessConfig, label: string) {
      if (trades.length > 0) {
        const filteredTrades = trades.filter((t) => {
          const notional = Math.max(1e-9, Math.abs(t.entryPrice * t.quantity));
          const feeRatio = t.fees / notional;
          return Number.isFinite(feeRatio) && feeRatio <= config.thresholds.maxSlippagePct;
        });

        // Reject degenerate candidates that filter out 100% of historical trades
        if (filteredTrades.length === 0) {
          return {
            valid: false,
            outputSummary: '',
            costUsd: 0,
            tokensUsed: 0,
            error: 'Candidate maxSlippagePct filtered out all historical trades',
          };
        }

        const evaluated = evaluateTradesEmpirically({
          trades: filteredTrades,
          equityCurve: filteredTrades.length === trades.length ? input.equityCurve : undefined,
          binaryInsights: input.binaryInsights,
        });

        return {
          valid: true,
          outputSummary: `${label}: score=${evaluated.empiricalScore.toFixed(4)} sharpe=${(evaluated.sharpe ?? 0).toFixed(3)} winRate=${(evaluated.winRate ?? 0).toFixed(3)} n=${evaluated.sampleCount ?? 0}`,
          metrics: evaluated,
          costUsd: 0,
          tokensUsed: 0,
        };
      }

      const baseSharpe =
        typeof input.metrics.sharpe === 'number' && Number.isFinite(input.metrics.sharpe)
          ? input.metrics.sharpe
          : 0;
      const evaluated = {
        ...baseEval,
        empiricalScore: Number(
          (
            baseSharpe +
            (config.thresholds.minConfidence - 0.6) * 1.2 +
            ((config.personaWeights['risk-analyst'] ?? 1.0) - 1.0) * 0.25 +
            (0.015 - config.thresholds.maxSlippagePct) * 15
          ).toFixed(6),
        ),
      };

      return {
        valid: true,
        outputSummary: `${label}: score=${evaluated.empiricalScore.toFixed(4)} sharpe=${(evaluated.sharpe ?? 0).toFixed(3)} winRate=${(evaluated.winRate ?? 0).toFixed(3)} n=0`,
        metrics: evaluated,
        costUsd: 0,
        tokensUsed: 0,
      };
    },
  };
}

/**
 * Execute a budget-bounded offline Propose-Probe-Compose sweep for a drifted Qwen source.
 * Fails closed without mutating ExperienceLibrary when no empirical trades, binary insights,
 * or custom probeRunner are supplied — preventing synthetic zero-trade heuristic wins.
 */
export async function runDriftHarnessOptimization(
  input: DriftOptimizationInput,
): Promise<DriftOptimizationReport> {
  const domain = resolvePolykitDomain(input.source);
  const baseConfig = input.baseConfig ?? createDefaultHarnessConfig(domain, `${input.source}:base`);
  const ledger = new BudgetLedger({
    maxBudgetUsd: input.maxBudgetUsd ?? 0.5,
    maxTokens: input.maxTokens ?? 25_000,
  });

  const hasEmpiricalData =
    (input.trades?.length ?? 0) > 0 ||
    (input.binaryInsights?.length ?? 0) > 0 ||
    Boolean(input.probeRunner);

  if (!hasEmpiricalData) {
    return {
      source: input.source,
      domain,
      triggerReasons: [...input.triggerReasons],
      adoptedConfig: baseConfig,
      improvedOverBase: false,
      selectionMethod: 'fallback-base',
      empiricalScore: 0,
      ledgerSummary: ledger.getSummary(),
      distilledExperienceId: undefined,
    };
  }

  const k = input.k ?? 1;
  const mode = input.mode ?? 'parallel';
  const experienceLibrary = input.experienceLibrary ?? getPolykitExperienceLibrary();
  const proposer = input.proposer ?? buildDefaultDriftProposer(input.metrics, input.triggerReasons);
  const probeRunner = input.probeRunner ?? buildEmpiricalDriftProbeRunner(input);

  const taskId = `drift:${input.source}:${input.metrics.windowEndMs}`;
  const result = await runHarnessRecursion({
    taskId,
    domain,
    k,
    mode,
    baseConfig,
    proposer,
    probeRunner,
    ledger,
    experienceLibrary,
    asOfTimestampMs: input.asOfTimestampMs ?? Date.now(),
  });

  return {
    source: input.source,
    domain,
    triggerReasons: [...input.triggerReasons],
    adoptedConfig: result.adoptedConfig,
    improvedOverBase: result.adoptedConfig.id !== baseConfig.id,
    selectionMethod: result.selection.method,
    empiricalScore: result.selection.winner.metrics?.empiricalScore ?? 0,
    ledgerSummary: result.ledgerSummary,
    distilledExperienceId: result.distilledExperience?.id,
  };
}
