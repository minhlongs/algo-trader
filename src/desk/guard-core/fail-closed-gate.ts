export type GateRuleStatus = 'PASS' | 'REJECT' | 'SKIP_MISSING_DATA';

export type GateRuleEvaluation =
  | boolean
  | {
      pass: boolean;
      detail?: string;
    };

export interface GateRule<TInput> {
  id: string;
  description: string;
  extractValue: (input: TInput) => unknown;
  evaluate: (input: TInput) => GateRuleEvaluation;
}

export interface GateRuleResult {
  id: string;
  description: string;
  status: GateRuleStatus;
  passed: boolean;
  value?: unknown;
  detail?: string;
}

export interface FailClosedGateOptions {
  stopOnFirstFailure?: boolean;
}

export interface FailClosedGateResult {
  passed: boolean;
  verdict: GateRuleStatus;
  failedRules: GateRuleResult[];
  results: GateRuleResult[];
}

export function isMissingGateValue(value: unknown): boolean {
  if (value === null || value === undefined || value === '') {
    return true;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return true;
  }
  return false;
}

export function evaluateFailClosedGate<TInput>(
  input: TInput,
  rules: readonly GateRule<TInput>[],
  options: FailClosedGateOptions = {},
): FailClosedGateResult {
  const stopOnFirstFailure = options.stopOnFirstFailure ?? false;
  const results: GateRuleResult[] = [];
  const failedRules: GateRuleResult[] = [];

  for (const rule of rules) {
    let extracted: unknown;
    try {
      extracted = rule.extractValue(input);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const failure: GateRuleResult = {
        id: rule.id,
        description: rule.description,
        status: 'SKIP_MISSING_DATA',
        passed: false,
        detail: `extractValue threw: ${message}`,
      };
      results.push(failure);
      failedRules.push(failure);
      if (stopOnFirstFailure) {
        break;
      }
      continue;
    }

    if (isMissingGateValue(extracted)) {
      const failure: GateRuleResult = {
        id: rule.id,
        description: rule.description,
        status: 'SKIP_MISSING_DATA',
        passed: false,
        value: extracted,
        detail: 'Missing or NaN required gate value (fail-closed)',
      };
      results.push(failure);
      failedRules.push(failure);
      if (stopOnFirstFailure) {
        break;
      }
      continue;
    }

    let evaluation: GateRuleEvaluation;
    try {
      evaluation = rule.evaluate(input);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const failure: GateRuleResult = {
        id: rule.id,
        description: rule.description,
        status: 'SKIP_MISSING_DATA',
        passed: false,
        value: extracted,
        detail: `evaluate threw: ${message}`,
      };
      results.push(failure);
      failedRules.push(failure);
      if (stopOnFirstFailure) {
        break;
      }
      continue;
    }

    const passed = typeof evaluation === 'boolean' ? evaluation : evaluation.pass;
    const detail = typeof evaluation === 'boolean' ? undefined : evaluation.detail;
    const result: GateRuleResult = {
      id: rule.id,
      description: rule.description,
      status: passed ? 'PASS' : 'REJECT',
      passed,
      value: extracted,
      detail,
    };

    results.push(result);
    if (!passed) {
      failedRules.push(result);
      if (stopOnFirstFailure) {
        break;
      }
    }
  }

  let verdict: GateRuleStatus = 'PASS';
  if (failedRules.length > 0) {
    verdict = failedRules.some((r) => r.status === 'SKIP_MISSING_DATA')
      ? 'SKIP_MISSING_DATA'
      : 'REJECT';
  }

  return {
    passed: failedRules.length === 0,
    verdict,
    failedRules,
    results,
  };
}
