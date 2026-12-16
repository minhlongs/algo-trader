export type TripwirePriority =
  | 'STRUCTURAL_ONCHAIN'
  | 'LIQUIDITY'
  | 'ATTENTION_PULSE'
  | 'PRICE_STOP'
  | 'TIME_STOP';

export type TripwireAction = 'HOLD' | 'SELL_HALF' | 'SELL_ALL';

export const TRIPWIRE_PRIORITY_ORDER: readonly TripwirePriority[] = [
  'STRUCTURAL_ONCHAIN',
  'LIQUIDITY',
  'ATTENTION_PULSE',
  'PRICE_STOP',
  'TIME_STOP',
] as const;

const PRIORITY_RANK: Readonly<Record<TripwirePriority, number>> = {
  STRUCTURAL_ONCHAIN: 0,
  LIQUIDITY: 1,
  ATTENTION_PULSE: 2,
  PRICE_STOP: 3,
  TIME_STOP: 4,
};

export type TripwireRuleEvaluation =
  | boolean
  | {
      triggered: boolean;
      detail?: string;
      action?: Exclude<TripwireAction, 'HOLD'>;
    };

export interface TripwireRule<TContext> {
  id: string;
  priority: TripwirePriority;
  action: Exclude<TripwireAction, 'HOLD'>;
  reason: string;
  evaluate: (context: TContext) => TripwireRuleEvaluation;
}

export interface TripwireLadderResult {
  triggered: boolean;
  action: TripwireAction;
  reason?: string;
  priority?: TripwirePriority;
  detail?: string;
  ruleId?: string;
  evaluatedCount: number;
}

export function evaluateCausalTripwireLadder<TContext>(
  context: TContext,
  rules: readonly TripwireRule<TContext>[],
): TripwireLadderResult {
  const orderedRules = [...rules].sort(
    (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority],
  );

  let evaluatedCount = 0;

  for (const rule of orderedRules) {
    evaluatedCount += 1;
    const evaluation = rule.evaluate(context);
    const isTriggered =
      typeof evaluation === 'boolean' ? evaluation : evaluation.triggered;

    if (isTriggered) {
      const action =
        typeof evaluation === 'boolean'
          ? rule.action
          : (evaluation.action ?? rule.action);
      const detail =
        typeof evaluation === 'boolean' ? undefined : evaluation.detail;

      return {
        triggered: true,
        action,
        reason: rule.reason,
        priority: rule.priority,
        detail,
        ruleId: rule.id,
        evaluatedCount,
      };
    }
  }

  return {
    triggered: false,
    action: 'HOLD',
    evaluatedCount,
  };
}
