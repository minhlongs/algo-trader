/**
 * Deterministic Zero-Credential Harness² Demo CLI
 * Runs both parallel (agg) and sequential (seq) Propose-Probe-Compose modes
 * against a synthetic Polymarket trading harness with empirical scoring.
 *
 * Usage: pnpm run harness:demo
 */

import {
  BudgetLedger,
  ExperienceLibrary,
  InMemoryExperienceStore,
  createDefaultHarnessConfig,
  runHarnessRecursion,
  type HarnessConfig,
  type HarnessProbeRunner,
  type HarnessProposer,
  type ProbeOutput,
} from '../src/desk/harness';

function createDeterministicProposer(): HarnessProposer {
  return {
    async propose({ axis, baseConfig, iteration }) {
      if (axis === 'INV') {
        return {
          patch: {
            axis: 'INV',
            rationale: `Tighten slippage cap and raise confidence floor (iter ${iteration})`,
            thresholds: {
              minConfidence: Math.min(0.85, Number((baseConfig.thresholds.minConfidence + 0.05).toFixed(2))),
              maxSlippagePct: Math.max(0.005, Number((baseConfig.thresholds.maxSlippagePct - 0.003).toFixed(4))),
            },
            addGuardrails: ['Reject markets with < $5k top-of-book depth.'],
          },
          costUsd: 0.002,
          tokensUsed: 320,
        };
      }
      return {
        patch: {
          axis: 'DOM',
          rationale: `Boost risk-analyst weight for ${baseConfig.domain} (iter ${iteration})`,
          personaWeights: {
            'risk-analyst': Math.min(2.5, Number(((baseConfig.personaWeights['risk-analyst'] ?? 1) + 0.3).toFixed(2))),
          },
          systemPromptFragments: {
            domain: 'Verify resolution source ambiguity and late-breaking binary odds shifts.',
          },
        },
        costUsd: 0.002,
        tokensUsed: 340,
      };
    },
    async compose({ baseConfig, invRollout, domRollout, iteration }) {
      return {
        patch: {
          axis: 'INV',
          rationale: `Compose INV (${invRollout.metrics?.empiricalScore.toFixed(3)}) + DOM (${domRollout.metrics?.empiricalScore.toFixed(3)}) at iter ${iteration}`,
          thresholds: {
            minConfidence: invRollout.config.thresholds.minConfidence,
            maxSlippagePct: invRollout.config.thresholds.maxSlippagePct,
          },
          personaWeights: domRollout.config.personaWeights,
          systemPromptFragments: domRollout.config.systemPromptFragments,
          addGuardrails: ['Require unanimous risk-analyst + contrarian check on low-liquidity books.'],
        },
        costUsd: 0.003,
        tokensUsed: 410,
      };
    },
  };
}

function createDeterministicProbeRunner(): HarnessProbeRunner {
  return {
    async probe(config: HarnessConfig, label: string): Promise<ProbeOutput> {
      const riskWeight = config.personaWeights['risk-analyst'] ?? 1.0;
      const slippageBonus = (0.02 - config.thresholds.maxSlippagePct) * 20;
      const confidenceBonus = (config.thresholds.minConfidence - 0.55) * 1.4;
      const domainBonus = config.systemPromptFragments.domain ? 0.18 : 0;
      const empiricalScore = Number((1.05 + slippageBonus + confidenceBonus + (riskWeight - 1) * 0.25 + domainBonus).toFixed(4));

      return {
        valid: true,
        outputSummary: `${label}: empiricalScore=${empiricalScore}, minConf=${config.thresholds.minConfidence}, maxSlip=${config.thresholds.maxSlippagePct}`,
        metrics: {
          empiricalScore,
          sharpe: empiricalScore,
          brierScore: Number(Math.max(0.08, 0.24 - (empiricalScore - 1.0) * 0.1).toFixed(4)),
          sampleCount: 120,
        },
        costUsd: 0.001,
        tokensUsed: 180,
      };
    },
  };
}

async function main(): Promise<void> {
  const domain = 'polymarket:crypto';
  const baseConfig = createDefaultHarnessConfig(domain, 'poly-base');
  const library = new ExperienceLibrary(new InMemoryExperienceStore());
  const proposer = createDeterministicProposer();
  const probeRunner = createDeterministicProbeRunner();

  for (const mode of ['parallel', 'sequential'] as const) {
    const ledger = new BudgetLedger({ maxBudgetUsd: 1.0, maxTokens: 50_000 });
    const result = await runHarnessRecursion({
      taskId: `demo-${mode}-2026`,
      domain,
      k: 2,
      mode,
      baseConfig,
      proposer,
      probeRunner,
      ledger,
      experienceLibrary: library,
      asOfTimestampMs: Date.now() + (mode === 'sequential' ? 1000 : 0),
    });

    process.stdout.write(
      JSON.stringify(
        {
          mode,
          adoptedConfigId: result.adoptedConfig.id,
          selectionMethod: result.selection.method,
          winnerAnonymousId: result.selection.winnerAnonymousId,
          empiricalScore: result.selection.winner.metrics?.empiricalScore,
          ledger: result.ledgerSummary,
          experienceCount: library.listAll().length,
        },
        null,
        2,
      ) + '\n',
    );
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`harness:demo failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
