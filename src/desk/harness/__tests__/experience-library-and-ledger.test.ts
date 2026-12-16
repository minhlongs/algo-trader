import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  BudgetLedgerError,
  ExperienceLibrary,
  InMemoryExperienceStore,
  JsonFileExperienceStore,
  LeakageGuardError,
  TemporalCausalityError,
  applyHarnessPatch,
  assertNoLeakageInContext,
  assertTemporalCausality,
  createDefaultHarnessConfig,
  hasValidExperience,
} from '../index';

describe('HarnessConfigSchema & applyHarnessPatch', () => {
  it('applies bounded INV/DOM patches immutably and rejects out-of-bounds edits', () => {
    const base = createDefaultHarnessConfig('polymarket:crypto');
    const patched = applyHarnessPatch(base, {
      axis: 'INV',
      rationale: 'Tighten slippage cap',
      thresholds: { maxSlippagePct: 0.01 },
      addGuardrails: ['Require $5k depth'],
    });

    expect(patched.version).toBe(2);
    expect(patched.thresholds.maxSlippagePct).toBe(0.01);
    expect(base.thresholds.maxSlippagePct).toBe(0.015);
    expect(patched.guardrails).toContain('Require $5k depth');

    expect(() =>
      applyHarnessPatch(base, {
        axis: 'INV',
        rationale: 'Invalid confidence > 1',
        thresholds: { minConfidence: 1.5 },
      }),
    ).toThrow();
  });
});

describe('Leakage & Temporal Causality Guards', () => {
  it('blocks grader and lookahead markers in nested payloads', () => {
    expect(() =>
      assertNoLeakageInContext({
        note: 'Contains future_close_price for test split',
      }),
    ).toThrow(LeakageGuardError);

    expect(() =>
      assertNoLeakageInContext({
        nested: { grader_verdict: 'PASS' },
      }),
    ).toThrow(LeakageGuardError);

    expect(() =>
      assertNoLeakageInContext({ market: 'BTC > 100k', spreadBps: 18 }),
    ).not.toThrow();

    // Cyclic objects do not overflow stack; Map and Set entries are inspected
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expect(() => assertNoLeakageInContext(cyclic)).not.toThrow();

    expect(() =>
      assertNoLeakageInContext(new Map([['meta', 'contains grader_verdict']])),
    ).toThrow(LeakageGuardError);
    expect(() =>
      assertNoLeakageInContext(new Set(['future_outcome'])),
    ).toThrow(LeakageGuardError);
  });

  it('enforces strict temporal causality (entry < decision)', () => {
    expect(() => assertTemporalCausality(1000, 1001)).not.toThrow();
    expect(() => assertTemporalCausality(1000, 1000)).toThrow(TemporalCausalityError);
    expect(() => assertTemporalCausality(1005, 1000)).toThrow(TemporalCausalityError);
  });
});

describe('ExperienceLibrary', () => {
  it('enforces mandatory cue/lesson/evidence triplet and blocks leakage on add', () => {
    const library = new ExperienceLibrary(new InMemoryExperienceStore());

    expect(
      hasValidExperience({
        id: 'bad-1',
        domain: 'polymarket:crypto',
        taskId: 't1',
        cue: '',
        lesson: 'Too short',
        evidence: 'ok',
        confidence: 0.8,
        createdAtMs: 1000,
      }),
    ).toBe(false);

    expect(() =>
      library.add({
        id: 'leak-1',
        domain: 'polymarket:crypto',
        taskId: 't1',
        cue: 'High spread binary book',
        lesson: 'Use test_split_score to filter markets',
        evidence: 'Observed 12 trades',
        confidence: 0.8,
        createdAtMs: 1000,
      }),
    ).toThrow(LeakageGuardError);
  });

  it('isolates domains, enforces asOfTimestampMs causality, and supports retain/forget', () => {
    const library = new ExperienceLibrary(new InMemoryExperienceStore());

    library.add({
      id: 'e1',
      domain: 'polymarket:crypto',
      taskId: 'task-1',
      cue: 'Thin YES/NO book < $2k',
      lesson: 'Require >= 3% edge to absorb slippage',
      evidence: '4/5 thin-book fills had >2% slippage',
      confidence: 0.9,
      createdAtMs: 1000,
    });
    library.add({
      id: 'e2',
      domain: 'polymarket:crypto',
      taskId: 'task-2',
      cue: 'Near expiry (< 6h)',
      lesson: 'Weight risk-analyst higher to avoid resolution ambiguity',
      evidence: '2 late-stage reversals caused -4% drawdown',
      confidence: 0.95,
      createdAtMs: 2000,
    });
    library.add({
      id: 'e3',
      domain: 'polymarket:politics',
      taskId: 'task-1',
      cue: 'Debate night volatility',
      lesson: 'Widen slippage tolerance or pause',
      evidence: 'Observed 8% spread spikes',
      confidence: 0.85,
      createdAtMs: 1000,
    });

    // Temporal guard: asOf=1500 must NOT return e2 (createdAt=2000); NaN must throw
    const pastOnly = library.query({ domain: 'polymarket:crypto', asOfTimestampMs: 1500 });
    expect(pastOnly.map((e) => e.id)).toEqual(['e1']);
    expect(() =>
      library.query({ domain: 'polymarket:crypto', asOfTimestampMs: Number.NaN }),
    ).toThrow(TemporalCausalityError);

    // Domain isolation: politics excluded from crypto query
    const allCrypto = library.query({ domain: 'polymarket:crypto', asOfTimestampMs: 3000 });
    expect(allCrypto.map((e) => e.id)).toEqual(['e2', 'e1']);

    // Sequential replay retain/forget
    const removed = library.retain(new Set(['task-1']));
    expect(removed).toBe(1);
    expect(library.listAll().map((e) => e.id)).toEqual(['e1', 'e3']);

    const forgotten = library.forget(new Set(['task-1']));
    expect(forgotten).toBe(2);
    expect(library.listAll()).toHaveLength(0);
  });

  it('persists atomically via JsonFileExperienceStore and formats bounded prompts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-exp-'));
    const storePath = path.join(tmpDir, 'experience.json');
    try {
      const lib1 = new ExperienceLibrary(new JsonFileExperienceStore(storePath));
      lib1.add({
        id: 'disk-1',
        domain: 'polymarket:sports',
        taskId: 't-disk',
        cue: 'Injury news within 15m of tipoff',
        lesson: 'Require momentum + contrarian agreement before entry',
        evidence: 'Backtest sample n=40 improved Brier by 0.03',
        confidence: 0.82,
        createdAtMs: 5000,
      });

      const lib2 = new ExperienceLibrary(new JsonFileExperienceStore(storePath));
      const loaded = lib2.query({ domain: 'polymarket:sports', asOfTimestampMs: 6000 });
      expect(loaded).toHaveLength(1);
      expect(loaded[0].id).toBe('disk-1');

      const formatted = lib2.formatForPrompt(loaded, 200);
      expect(formatted).toContain('Cue: Injury news');
      expect(formatted.length).toBeLessThanOrEqual(200);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts oldest entries when maxEntries cap is exceeded', () => {
    const library = new ExperienceLibrary(new InMemoryExperienceStore(), { maxEntries: 2 });
    for (let i = 1; i <= 3; i++) {
      library.add({
        id: `cap-${i}`,
        domain: 'polymarket:crypto',
        taskId: `t-${i}`,
        cue: `Spread check ${i}`,
        lesson: `Keep slippage bounded for sample ${i}`,
        evidence: `Observed trade sample ${i}`,
        confidence: 0.8,
        createdAtMs: i * 1000,
      });
    }
    expect(library.listAll().map((e) => e.id)).toEqual(['cap-3', 'cap-2']);
    expect(() => new ExperienceLibrary(new InMemoryExperienceStore(), { maxEntries: 0 })).toThrow(RangeError);
  });
});

describe('BudgetLedger', () => {
  it('rejects duplicate rollout and session labels before count checks', () => {
    const ledger = new BudgetLedger({ maxBudgetUsd: 5, maxTokens: 10000 });
    ledger.recordRollout({ label: 'iter1:base', costUsd: 0.1, tokensUsed: 100, cached: false, attempts: 1 });

    expect(() =>
      ledger.recordRollout({ label: 'iter1:base', costUsd: 0.1, tokensUsed: 100, cached: false, attempts: 1 }),
    ).toThrow(BudgetLedgerError);

    ledger.recordSession({ label: 'iter1:inv', stage: 'INV', costUsd: 0.1, tokensUsed: 100, attempts: 1 });
    expect(() =>
      ledger.recordSession({ label: 'iter1:inv', stage: 'INV', costUsd: 0.1, tokensUsed: 100, attempts: 1 }),
    ).toThrow(BudgetLedgerError);
  });

  it('enforces USD/token caps and exact R/P identity assertions', () => {
    const ledger = new BudgetLedger({ maxBudgetUsd: 0.25, maxTokens: 500 });
    ledger.recordRollout({ label: 'r1', costUsd: 0.15, tokensUsed: 200, cached: false, attempts: 1 });

    expect(() =>
      ledger.recordRollout({ label: 'r2', costUsd: 0.15, tokensUsed: 200, cached: false, attempts: 1 }),
    ).toThrow(BudgetLedgerError);

    expect(() =>
      ledger.assertIdentity({ expectedRollouts: 4, expectedSessions: 3 }),
    ).toThrow(BudgetLedgerError);

    expect(() => new BudgetLedger({ maxBudgetUsd: -1 })).toThrow(BudgetLedgerError);
    expect(() =>
      ledger.recordRollout({ label: 'neg', costUsd: -0.5, tokensUsed: 10, cached: false, attempts: 1 }),
    ).toThrow(BudgetLedgerError);
    expect(() =>
      ledger.recordSession({ label: 'nan', stage: 'INV', costUsd: Number.NaN, tokensUsed: 10, attempts: 1 }),
    ).toThrow(BudgetLedgerError);
  });
});
