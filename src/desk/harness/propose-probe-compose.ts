/**
 * Contrastive Propose-Probe-Compose Recursion Engine — ported from
 * google-research/harness2 recursion.py with strict BudgetLedger accounting,
 * INV vs DOM axes, 1x retry + neutral base fallback, and ExperienceLibrary distillation.
 */

import {
  HarnessConfigSchema,
  applyHarnessPatch,
  type HarnessAxis,
  type HarnessConfig,
  type HarnessEditPatch,
  type HarnessProbeMetrics,
  type HarnessRolloutResult,
  type HarnessRunMode,
} from './harness-config-schema';
import { assertNoLeakageInContext } from './leakage-guard';
import { BudgetLedger, BudgetLedgerError, type BudgetLedgerSummary } from './budget-ledger';
import {
  selectWinner,
  type AnonymizedTieBreaker,
  type SelectionOutcome,
} from './anonymized-selector';
import type { ExperienceEntry, ExperienceLibrary } from './experience-library';

export interface ProposalResult {
  patch: HarnessEditPatch;
  costUsd: number;
  tokensUsed: number;
}

export interface HarnessProposer {
  propose(input: {
    axis: HarnessAxis;
    baseConfig: HarnessConfig;
    baseRollout: HarnessRolloutResult;
    priorLessons: readonly ExperienceEntry[];
    iteration: number;
  }): Promise<ProposalResult>;

  compose(input: {
    baseConfig: HarnessConfig;
    invRollout: HarnessRolloutResult;
    domRollout: HarnessRolloutResult;
    priorLessons: readonly ExperienceEntry[];
    iteration: number;
  }): Promise<ProposalResult>;
}

export interface ProbeOutput {
  valid: boolean;
  outputSummary: string;
  metrics?: HarnessProbeMetrics;
  costUsd: number;
  tokensUsed: number;
  cached?: boolean;
  error?: string;
}

export interface HarnessProbeRunner {
  probe(config: HarnessConfig, label: string): Promise<ProbeOutput>;
}

export interface RecursionRunOptions {
  taskId: string;
  domain: string;
  k: number;
  mode: HarnessRunMode;
  baseConfig: HarnessConfig;
  proposer: HarnessProposer;
  probeRunner: HarnessProbeRunner;
  ledger?: BudgetLedger;
  experienceLibrary?: ExperienceLibrary;
  asOfTimestampMs?: number;
  tieBreaker?: AnonymizedTieBreaker;
  /** Optional external context inspected by leakage guard before proposing. */
  contextMetadata?: Record<string, unknown>;
}

export interface RecursionRunResult {
  taskId: string;
  mode: HarnessRunMode;
  k: number;
  adoptedConfig: HarnessConfig;
  selection: SelectionOutcome;
  ledgerSummary: BudgetLedgerSummary;
  distilledExperience?: ExperienceEntry;
}

/** Run Propose-Probe-Compose in either parallel (`agg`) or sequential (`seq`) mode. */
export async function runHarnessRecursion(
  options: RecursionRunOptions,
): Promise<RecursionRunResult> {
  if (!Number.isInteger(options.k) || options.k < 1) {
    throw new Error(`Recursion budget k must be an integer >= 1 (received ${options.k})`);
  }
  if (options.contextMetadata) {
    assertNoLeakageInContext(options.contextMetadata);
  }

  const ledger = options.ledger ?? new BudgetLedger();
  const priorLessons = options.experienceLibrary
    ? options.experienceLibrary.query({
        domain: options.domain,
        asOfTimestampMs: options.asOfTimestampMs,
        limit: 5,
      })
    : [];

  let activeBase = HarnessConfigSchema.parse(options.baseConfig);
  const allCandidates: HarnessRolloutResult[] = [];
  let baseRollout: HarnessRolloutResult | undefined;

  for (let iter = 1; iter <= options.k; iter++) {
    const baseLabel = options.mode === 'parallel' ? `iter${iter}:base` : `step${iter}:base`;
    const iterBaseRollout = await executeAndRecordRollout(
      options.probeRunner,
      ledger,
      activeBase,
      baseLabel,
    );
    if (!baseRollout) {
      baseRollout = iterBaseRollout;
      allCandidates.push(iterBaseRollout);
    }

    const invCandidate = await proposeWithRetry(
      'INV',
      iter,
      activeBase,
      iterBaseRollout,
      priorLessons,
      options.proposer,
      ledger,
    );
    const domCandidate = await proposeWithRetry(
      'DOM',
      iter,
      activeBase,
      iterBaseRollout,
      priorLessons,
      options.proposer,
      ledger,
    );

    // Probe INV and DOM concurrently, recording results in deterministic caller order
    const invLabel = `${options.mode === 'parallel' ? 'iter' : 'step'}${iter}:inv`;
    const domLabel = `${options.mode === 'parallel' ? 'iter' : 'step'}${iter}:dom`;
    const [invOut, domOut] = await Promise.all([
      options.probeRunner.probe(invCandidate, invLabel),
      options.probeRunner.probe(domCandidate, domLabel),
    ]);
    const invRollout = recordProbeOutput(ledger, invCandidate, invLabel, invOut);
    const domRollout = recordProbeOutput(ledger, domCandidate, domLabel, domOut);

    const composedCandidate = await composeWithRetry(
      iter,
      activeBase,
      invRollout,
      domRollout,
      priorLessons,
      options.proposer,
      ledger,
    );
    const compLabel = `${options.mode === 'parallel' ? 'iter' : 'step'}${iter}:compose`;
    const compRollout = await executeAndRecordRollout(
      options.probeRunner,
      ledger,
      composedCandidate,
      compLabel,
    );

    if (options.mode === 'sequential') {
      const stepSelection = await selectWinner({
        taskId: `${options.taskId}:step${iter}`,
        k: iter,
        mode: 'sequential',
        baseLabel: iterBaseRollout.label,
        candidates: [iterBaseRollout, invRollout, domRollout, compRollout],
        tieBreaker: options.tieBreaker,
      });
      activeBase = stepSelection.winner.config;
      allCandidates.push(invRollout, domRollout, compRollout);
    } else {
      allCandidates.push(invRollout, domRollout, compRollout);
    }
  }

  // Exact compute identity invariant: R = 4k rollouts, P = 3k proposer sessions
  ledger.assertIdentity({
    expectedRollouts: 4 * options.k,
    expectedSessions: 3 * options.k,
  });

  const selection = await selectWinner({
    taskId: options.taskId,
    k: options.k,
    mode: options.mode,
    baseLabel: baseRollout!.label,
    candidates: allCandidates,
    tieBreaker: options.tieBreaker,
  });

  let distilledExperience: ExperienceEntry | undefined;
  if (options.experienceLibrary && selection.winner.label !== baseRollout!.label) {
    const rawEvidence = `${selection.winner.label}: ${selection.winner.outputSummary}`.trim();
    distilledExperience = options.experienceLibrary.add({
      id: `${options.taskId}:${selection.winner.label}`,
      domain: options.domain,
      taskId: options.taskId,
      cue: `Domain ${options.domain} task ${options.taskId} (${options.mode}, k=${options.k})`.slice(0, 500),
      lesson: `Adopted ${selection.winner.config.id} (${selection.rationale})`.slice(0, 1000),
      evidence: (rawEvidence.length >= 3 ? rawEvidence : `${rawEvidence} ok`).slice(0, 1000),
      confidence: 0.75,
      createdAtMs: options.asOfTimestampMs ?? Date.now(),
      editsSummary: `thresholds=${JSON.stringify(selection.winner.config.thresholds)}`.slice(0, 1000),
    });
  }

  return {
    taskId: options.taskId,
    mode: options.mode,
    k: options.k,
    adoptedConfig: selection.winner.config,
    selection,
    ledgerSummary: ledger.getSummary(),
    distilledExperience,
  };
}

async function executeAndRecordRollout(
  runner: HarnessProbeRunner,
  ledger: BudgetLedger,
  config: HarnessConfig,
  label: string,
): Promise<HarnessRolloutResult> {
  const output = await runner.probe(config, label);
  return recordProbeOutput(ledger, config, label, output);
}

function recordProbeOutput(
  ledger: BudgetLedger,
  config: HarnessConfig,
  label: string,
  output: ProbeOutput,
): HarnessRolloutResult {
  ledger.recordRollout({
    label,
    costUsd: output.costUsd,
    tokensUsed: output.tokensUsed,
    cached: output.cached ?? false,
    attempts: 1,
  });
  return {
    label,
    config,
    valid: output.valid,
    outputSummary: output.outputSummary,
    metrics: output.metrics,
    costUsd: output.costUsd,
    tokensUsed: output.tokensUsed,
    error: output.error,
  };
}

async function proposeWithRetry(
  axis: HarnessAxis,
  iteration: number,
  baseConfig: HarnessConfig,
  baseRollout: HarnessRolloutResult,
  priorLessons: readonly ExperienceEntry[],
  proposer: HarnessProposer,
  ledger: BudgetLedger,
): Promise<HarnessConfig> {
  const sessionLabel = `iter${iteration}:${axis.toLowerCase()}`;
  let costUsd = 0;
  let tokensUsed = 0;
  let attempts = 0;

  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt;
    try {
      const proposal = await proposer.propose({
        axis,
        baseConfig,
        baseRollout,
        priorLessons,
        iteration,
      });
      costUsd += proposal.costUsd;
      tokensUsed += proposal.tokensUsed;
      const nextConfig = applyHarnessPatch(
        baseConfig,
        proposal.patch,
        `${baseConfig.id}:${axis.toLowerCase()}:i${iteration}`,
      );
      ledger.recordSession({ label: sessionLabel, stage: axis, costUsd, tokensUsed, attempts });
      return nextConfig;
    } catch (err) {
      if (err instanceof BudgetLedgerError) {
        throw err;
      }
      // Retry once on malformed proposal/patch, then fall back neutrally to baseConfig
    }
  }

  ledger.recordSession({ label: sessionLabel, stage: axis, costUsd, tokensUsed, attempts });
  return baseConfig;
}

async function composeWithRetry(
  iteration: number,
  baseConfig: HarnessConfig,
  invRollout: HarnessRolloutResult,
  domRollout: HarnessRolloutResult,
  priorLessons: readonly ExperienceEntry[],
  proposer: HarnessProposer,
  ledger: BudgetLedger,
): Promise<HarnessConfig> {
  const sessionLabel = `iter${iteration}:compose`;
  let costUsd = 0;
  let tokensUsed = 0;
  let attempts = 0;

  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt;
    try {
      const proposal = await proposer.compose({
        baseConfig,
        invRollout,
        domRollout,
        priorLessons,
        iteration,
      });
      costUsd += proposal.costUsd;
      tokensUsed += proposal.tokensUsed;
      const nextConfig = applyHarnessPatch(
        baseConfig,
        proposal.patch,
        `${baseConfig.id}:compose:i${iteration}`,
      );
      ledger.recordSession({
        label: sessionLabel,
        stage: 'COMPOSE',
        costUsd,
        tokensUsed,
        attempts,
      });
      return nextConfig;
    } catch (err) {
      if (err instanceof BudgetLedgerError) {
        throw err;
      }
      // Retry once on malformed compose patch, then fall back neutrally to baseConfig
    }
  }

  ledger.recordSession({
    label: sessionLabel,
    stage: 'COMPOSE',
    costUsd,
    tokensUsed,
    attempts,
  });
  return baseConfig;
}
