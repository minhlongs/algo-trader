/**
 * Budget-Accounting Ledger — ported from google-research/harness2 ledger.py.
 * Enforces duplicate-label rejection before count checks, exact R/P compute invariants,
 * and hard USD/token ceilings.
 */

export interface RolloutRecord {
  label: string;
  costUsd: number;
  tokensUsed: number;
  cached: boolean;
  attempts: number;
}

export interface SessionRecord {
  label: string;
  stage: 'INV' | 'DOM' | 'COMPOSE' | 'SELECT' | 'REFLECT';
  costUsd: number;
  tokensUsed: number;
  attempts: number;
}

export interface BudgetLedgerOptions {
  maxBudgetUsd?: number;
  maxTokens?: number;
}

export interface BudgetIdentitySpec {
  expectedRollouts: number;
  expectedSessions: number;
}

export interface BudgetLedgerSummary {
  rolloutCount: number;
  sessionCount: number;
  rolloutUsd: number;
  sessionUsd: number;
  totalUsd: number;
  totalTokens: number;
  cachedRollouts: number;
}

export class BudgetLedgerError extends Error {
  readonly code: 'DUPLICATE_LABEL' | 'BUDGET_EXCEEDED' | 'IDENTITY_MISMATCH';

  constructor(
    code: 'DUPLICATE_LABEL' | 'BUDGET_EXCEEDED' | 'IDENTITY_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'BudgetLedgerError';
    this.code = code;
  }
}

export class BudgetLedger {
  private readonly maxBudgetUsd: number;
  private readonly maxTokens: number;
  private readonly rollouts: RolloutRecord[] = [];
  private readonly sessions: SessionRecord[] = [];
  private readonly rolloutLabels = new Set<string>();
  private readonly sessionLabels = new Set<string>();

  constructor(options: BudgetLedgerOptions = {}) {
    const maxUsd = options.maxBudgetUsd ?? Number.POSITIVE_INFINITY;
    const maxTok = options.maxTokens ?? Number.POSITIVE_INFINITY;
    if (Number.isNaN(maxUsd) || maxUsd < 0) {
      throw new BudgetLedgerError('BUDGET_EXCEEDED', `Invalid maxBudgetUsd: ${String(maxUsd)}`);
    }
    if (Number.isNaN(maxTok) || maxTok < 0) {
      throw new BudgetLedgerError('BUDGET_EXCEEDED', `Invalid maxTokens: ${String(maxTok)}`);
    }
    this.maxBudgetUsd = maxUsd;
    this.maxTokens = maxTok;
  }

  recordRollout(record: RolloutRecord): void {
    if (this.rolloutLabels.has(record.label)) {
      throw new BudgetLedgerError(
        'DUPLICATE_LABEL',
        `Duplicate rollout label "${record.label}" rejected before count check`,
      );
    }
    this.assertWithinCaps(record.costUsd, record.tokensUsed);
    this.rolloutLabels.add(record.label);
    this.rollouts.push({ ...record });
  }

  recordSession(record: SessionRecord): void {
    if (this.sessionLabels.has(record.label)) {
      throw new BudgetLedgerError(
        'DUPLICATE_LABEL',
        `Duplicate session label "${record.label}" rejected before count check`,
      );
    }
    this.assertWithinCaps(record.costUsd, record.tokensUsed);
    this.sessionLabels.add(record.label);
    this.sessions.push({ ...record });
  }

  /**
   * Verify compute accounting identity (e.g. R = 4k rollouts, P = 3k proposer sessions).
   * Duplicate labels are already blocked at record time and re-checked here.
   */
  assertIdentity(spec: BudgetIdentitySpec): void {
    if (this.rolloutLabels.size !== this.rollouts.length) {
      throw new BudgetLedgerError('DUPLICATE_LABEL', 'Duplicate rollout labels detected');
    }
    if (this.sessionLabels.size !== this.sessions.length) {
      throw new BudgetLedgerError('DUPLICATE_LABEL', 'Duplicate session labels detected');
    }
    if (this.rollouts.length !== spec.expectedRollouts) {
      throw new BudgetLedgerError(
        'IDENTITY_MISMATCH',
        `Rollout count mismatch: recorded ${this.rollouts.length}, expected ${spec.expectedRollouts}`,
      );
    }
    if (this.sessions.length !== spec.expectedSessions) {
      throw new BudgetLedgerError(
        'IDENTITY_MISMATCH',
        `Session count mismatch: recorded ${this.sessions.length}, expected ${spec.expectedSessions}`,
      );
    }
  }

  getSummary(): BudgetLedgerSummary {
    const rolloutUsd = this.rollouts.reduce((sum, r) => sum + r.costUsd, 0);
    const sessionUsd = this.sessions.reduce((sum, s) => sum + s.costUsd, 0);
    const rolloutTokens = this.rollouts.reduce((sum, r) => sum + r.tokensUsed, 0);
    const sessionTokens = this.sessions.reduce((sum, s) => sum + s.tokensUsed, 0);
    const cachedRollouts = this.rollouts.filter((r) => r.cached).length;

    return {
      rolloutCount: this.rollouts.length,
      sessionCount: this.sessions.length,
      rolloutUsd,
      sessionUsd,
      totalUsd: rolloutUsd + sessionUsd,
      totalTokens: rolloutTokens + sessionTokens,
      cachedRollouts,
    };
  }

  getRollouts(): RolloutRecord[] {
    return this.rollouts.map((r) => ({ ...r }));
  }

  getSessions(): SessionRecord[] {
    return this.sessions.map((s) => ({ ...s }));
  }

  private assertWithinCaps(addedUsd: number, addedTokens: number): void {
    if (!Number.isFinite(addedUsd) || addedUsd < 0) {
      throw new BudgetLedgerError(
        'BUDGET_EXCEEDED',
        `Invalid rollout/session costUsd: ${String(addedUsd)} (must be finite and >= 0)`,
      );
    }
    if (!Number.isFinite(addedTokens) || addedTokens < 0) {
      throw new BudgetLedgerError(
        'BUDGET_EXCEEDED',
        `Invalid rollout/session tokensUsed: ${String(addedTokens)} (must be finite and >= 0)`,
      );
    }
    const summary = this.getSummary();
    if (summary.totalUsd + addedUsd > this.maxBudgetUsd) {
      throw new BudgetLedgerError(
        'BUDGET_EXCEEDED',
        `USD budget cap exceeded: ${(summary.totalUsd + addedUsd).toFixed(4)} > ${this.maxBudgetUsd.toFixed(4)}`,
      );
    }
    if (summary.totalTokens + addedTokens > this.maxTokens) {
      throw new BudgetLedgerError(
        'BUDGET_EXCEEDED',
        `Token budget cap exceeded: ${summary.totalTokens + addedTokens} > ${this.maxTokens}`,
      );
    }
  }
}
