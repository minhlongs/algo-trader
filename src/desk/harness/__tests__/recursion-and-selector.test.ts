import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  ExperienceLibrary,
  InMemoryExperienceStore,
  LlmRouterSubstrate,
  assignIds,
  createDefaultHarnessConfig,
  runHarnessRecursion,
  selectWinner,
  type HarnessProbeRunner,
  type HarnessProposer,
  type HarnessRolloutResult,
  type LlmRouterLike,
} from '../index';

describe('AnonymizedSelector', () => {
  it('assigns deterministic SHA-1 shuffled anonymous IDs independent of input order', () => {
    const map1 = assignIds('task-42', 2, 'parallel', ['base', 'inv', 'dom', 'compose']);
    const map2 = assignIds('task-42', 2, 'parallel', ['compose', 'dom', 'inv', 'base']);

    expect(map1).toEqual(map2);
    expect(new Set(Object.values(map1))).toEqual(new Set(['A', 'B', 'C', 'D']));
  });

  it('ranks empirically first, filters invalid candidates, and falls back neutrally to base', async () => {
    const baseCfg = createDefaultHarnessConfig('polymarket:crypto', 'base');
    const domCfg = { ...baseCfg, id: 'dom' };

    const candidates: HarnessRolloutResult[] = [
      {
        label: 'base',
        config: baseCfg,
        valid: true,
        outputSummary: 'base score 1.1',
        metrics: { empiricalScore: 1.1 },
        costUsd: 0.01,
        tokensUsed: 100,
      },
      {
        label: 'inv',
        config: { ...baseCfg, id: 'inv' },
        valid: false,
        outputSummary: '',
        costUsd: 0.01,
        tokensUsed: 100,
        error: 'timeout',
      },
      {
        label: 'dom',
        config: domCfg,
        valid: true,
        outputSummary: 'dom score 1.6',
        metrics: { empiricalScore: 1.6 },
        costUsd: 0.01,
        tokensUsed: 100,
      },
    ];

    const outcome = await selectWinner({
      taskId: 'task-42',
      k: 1,
      mode: 'parallel',
      baseLabel: 'base',
      candidates,
    });

    expect(outcome.method).toBe('empirical');
    expect(outcome.winner.label).toBe('dom');
    expect(outcome.droppedLabels).toEqual(['inv']);

    // All invalid -> neutral fallback to base
    const allInvalid = candidates.map((c) => ({ ...c, valid: false }));
    const fallback = await selectWinner({
      taskId: 'task-42',
      k: 1,
      mode: 'parallel',
      baseLabel: 'base',
      candidates: allInvalid,
    });
    expect(fallback.method).toBe('fallback-base');
    expect(fallback.winner.label).toBe('base');
  });

  it('invokes anonymized tie-breaker on empirical ties and falls back safely if tie-breaker throws', async () => {
    const baseCfg = createDefaultHarnessConfig('polymarket:crypto', 'base');
    const candCfg = { ...baseCfg, id: 'dom' };
    const candidates: HarnessRolloutResult[] = [
      {
        label: 'base',
        config: baseCfg,
        valid: true,
        outputSummary: 'base',
        metrics: { empiricalScore: 1.5 },
        costUsd: 0,
        tokensUsed: 10,
      },
      {
        label: 'dom',
        config: candCfg,
        valid: true,
        outputSummary: 'dom',
        metrics: { empiricalScore: 1.5 },
        costUsd: 0,
        tokensUsed: 10,
      },
    ];

    const broken = await selectWinner({
      taskId: 'tie-1',
      k: 1,
      mode: 'parallel',
      baseLabel: 'base',
      candidates,
      tieBreaker: (pool) => ({
        winnerAnonymousId: pool.find((p) => p.originalLabel === 'dom')!.anonymousId,
        rationale: 'Cleaner guardrails',
      }),
    });
    expect(broken.method).toBe('tie-breaker');
    expect(broken.winner.label).toBe('dom');

    const throwingFallback = await selectWinner({
      taskId: 'tie-1',
      k: 1,
      mode: 'parallel',
      baseLabel: 'base',
      candidates,
      tieBreaker: () => {
        throw new Error('selector offline');
      },
    });
    expect(throwingFallback.method).toBe('fallback-base');
    expect(throwingFallback.winner.label).toBe('base');
  });
});

describe('Propose-Probe-Compose Recursion & LlmRouterSubstrate', () => {
  it('runs parallel & sequential modes enforcing R=4k, P=3k identity and distilling experience', async () => {
    const baseConfig = createDefaultHarnessConfig('polymarket:crypto', 'poly-base');
    const library = new ExperienceLibrary(new InMemoryExperienceStore());

    const proposer: HarnessProposer = {
      async propose({ axis, baseConfig: cfg }) {
        return {
          patch: {
            axis,
            rationale: `Adjust ${axis}`,
            thresholds:
              axis === 'INV'
                ? { minConfidence: Math.min(0.9, Number((cfg.thresholds.minConfidence + 0.05).toFixed(2))) }
                : { maxSlippagePct: Math.max(0.005, Number((cfg.thresholds.maxSlippagePct - 0.002).toFixed(4))) },
          },
          costUsd: 0.002,
          tokensUsed: 200,
        };
      },
      async compose({ invRollout, domRollout }) {
        return {
          patch: {
            axis: 'INV',
            rationale: 'Combine INV + DOM improvements',
            thresholds: {
              minConfidence: invRollout.config.thresholds.minConfidence,
              maxSlippagePct: domRollout.config.thresholds.maxSlippagePct,
            },
          },
          costUsd: 0.003,
          tokensUsed: 250,
        };
      },
    };

    const probeRunner: HarnessProbeRunner = {
      async probe(cfg, label) {
        const score = 1.0 + cfg.thresholds.minConfidence + (0.02 - cfg.thresholds.maxSlippagePct) * 10;
        return {
          valid: true,
          outputSummary: `${label}: score=${score.toFixed(4)}`,
          metrics: { empiricalScore: score },
          costUsd: 0.001,
          tokensUsed: 100,
        };
      },
    };

    const parallelLedger = new BudgetLedger();
    const parResult = await runHarnessRecursion({
      taskId: 'par-1',
      domain: 'polymarket:crypto',
      k: 2,
      mode: 'parallel',
      baseConfig,
      proposer,
      probeRunner,
      ledger: parallelLedger,
      experienceLibrary: library,
      asOfTimestampMs: 10_000,
    });

    expect(parResult.ledgerSummary.rolloutCount).toBe(8);
    expect(parResult.ledgerSummary.sessionCount).toBe(6);
    expect(parResult.adoptedConfig.id).toContain('compose');
    expect(parResult.distilledExperience).toBeDefined();
    expect(library.listAll()).toHaveLength(1);

    const seqLedger = new BudgetLedger();
    const seqResult = await runHarnessRecursion({
      taskId: 'seq-1',
      domain: 'polymarket:crypto',
      k: 2,
      mode: 'sequential',
      baseConfig,
      proposer,
      probeRunner,
      ledger: seqLedger,
      experienceLibrary: library,
      asOfTimestampMs: 20_000,
    });

    expect(seqResult.ledgerSummary.rolloutCount).toBe(8);
    expect(seqResult.ledgerSummary.sessionCount).toBe(6);
    expect(seqResult.selection.winner.metrics!.empiricalScore).toBeGreaterThan(
      parResult.selection.winner.metrics!.empiricalScore,
    );
  });

  it('retries invalid proposal once then falls back neutrally to baseConfig without crashing', async () => {
    const baseConfig = createDefaultHarnessConfig('polymarket:crypto', 'base');
    let proposeCalls = 0;

    const brokenProposer: HarnessProposer = {
      async propose() {
        proposeCalls++;
        throw new Error('malformed json');
      },
      async compose() {
        throw new Error('malformed compose');
      },
    };

    const probeRunner: HarnessProbeRunner = {
      async probe(cfg, label) {
        return {
          valid: true,
          outputSummary: `${label}:${cfg.id}`,
          metrics: { empiricalScore: 1.0 },
          costUsd: 0,
          tokensUsed: 50,
        };
      },
    };

    const res = await runHarnessRecursion({
      taskId: 'fallback-1',
      domain: 'polymarket:crypto',
      k: 1,
      mode: 'parallel',
      baseConfig,
      proposer: brokenProposer,
      probeRunner,
    });

    expect(proposeCalls).toBe(4); // 2 axes x 2 attempts each
    expect(res.adoptedConfig.id).toBe('base');
    expect(res.ledgerSummary.rolloutCount).toBe(4);
    expect(res.ledgerSummary.sessionCount).toBe(3);
  });

  it('does not swallow BudgetLedgerError or burn extra proposer calls on budget exhaustion', async () => {
    const baseConfig = createDefaultHarnessConfig('polymarket:crypto', 'base');
    let proposeCalls = 0;

    const expensiveProposer: HarnessProposer = {
      async propose({ axis }) {
        proposeCalls++;
        return {
          patch: { axis, rationale: 'Expensive edit' },
          costUsd: 1.0,
          tokensUsed: 100,
        };
      },
      async compose() {
        return {
          patch: { axis: 'INV', rationale: 'Compose' },
          costUsd: 1.0,
          tokensUsed: 100,
        };
      },
    };

    const probeRunner: HarnessProbeRunner = {
      async probe(cfg, label) {
        return {
          valid: true,
          outputSummary: `${label}:${cfg.id}`,
          metrics: { empiricalScore: 1.0 },
          costUsd: 0.1,
          tokensUsed: 10,
        };
      },
    };

    const tightLedger = new BudgetLedger({ maxBudgetUsd: 0.5 });
    await expect(
      runHarnessRecursion({
        taskId: 'budget-stop',
        domain: 'polymarket:crypto',
        k: 1,
        mode: 'parallel',
        baseConfig,
        proposer: expensiveProposer,
        probeRunner,
        ledger: tightLedger,
      }),
    ).rejects.toThrow(/USD budget cap exceeded/);
    expect(proposeCalls).toBe(1);
  });

  it('wraps LlmRouter via LlmRouterSubstrate with local=$0 and cloud cost estimation', async () => {
    const mockRouter: LlmRouterLike = {
      async chat() {
        return { content: '{"ok":true}', model: 'deepseek-r1', provider: 'mlx', tokensUsed: 500, latencyMs: 120 };
      },
      async qwenChat() {
        return { content: '{"ok":true}', model: 'qwen3', provider: 'cloud', tokensUsed: 1000, latencyMs: 240 };
      },
      async fastChat() {
        return { content: '{"ok":true}', model: 'nemotron', provider: 'mlx', tokensUsed: 200, latencyMs: 40 };
      },
    };

    const substrate = new LlmRouterSubstrate(mockRouter, 0.004);
    const localRes = await substrate.complete({ systemPrompt: 's', userPrompt: 'u', route: 'chat' });
    expect(localRes.costUsd).toBe(0);

    const cloudRes = await substrate.complete({ systemPrompt: 's', userPrompt: 'u', route: 'qwenChat' });
    expect(cloudRes.costUsd).toBeCloseTo(0.004, 6);
  });
});
