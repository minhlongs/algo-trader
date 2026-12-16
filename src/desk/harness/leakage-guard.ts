/**
 * Leakage & Temporal Causality Guards — ported from google-research/harness2
 * context/spec integrity checks and adapted for quantitative trading out-of-sample safety.
 */

export const DEFAULT_FORBIDDEN_LEAKAGE_MARKERS: readonly string[] = [
  'grader_verdict',
  'benchmark_score',
  'out_of_sample_label',
  'test_split_score',
  'future_close_price',
  'future_outcome',
  'post_resolution_label',
  'ground_truth_answer',
];

export class LeakageGuardError extends Error {
  readonly marker: string;

  constructor(message: string, marker: string) {
    super(message);
    this.name = 'LeakageGuardError';
    this.marker = marker;
  }
}

export class TemporalCausalityError extends Error {
  readonly entryTimestampMs: number;
  readonly decisionTimestampMs: number;

  constructor(entryTimestampMs: number, decisionTimestampMs: number) {
    super(
      `Temporal causality violation: entry timestamp (${entryTimestampMs}) is not strictly before decision timestamp (${decisionTimestampMs})`,
    );
    this.name = 'TemporalCausalityError';
    this.entryTimestampMs = entryTimestampMs;
    this.decisionTimestampMs = decisionTimestampMs;
  }
}

/**
 * Recursively inspect a string or structured context payload and throw
 * LeakageGuardError if any forbidden grader/lookahead marker appears.
 */
export function assertNoLeakageInContext(
  payload: unknown,
  forbiddenMarkers: readonly string[] = DEFAULT_FORBIDDEN_LEAKAGE_MARKERS,
): void {
  const normalizedMarkers = forbiddenMarkers.map((m) => m.toLowerCase());
  inspectValue(payload, normalizedMarkers, 'root');
}

function inspectValue(value: unknown, markers: readonly string[], path: string): void {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    for (const marker of markers) {
      if (lower.includes(marker)) {
        throw new LeakageGuardError(
          `Lookahead/grader leakage detected at "${path}" (matched marker "${marker}")`,
          marker,
        );
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      inspectValue(value[i], markers, `${path}[${i}]`);
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      const lowerKey = key.toLowerCase();
      for (const marker of markers) {
        if (lowerKey.includes(marker)) {
          throw new LeakageGuardError(
            `Lookahead/grader leakage detected in key "${path}.${key}" (matched marker "${marker}")`,
            marker,
          );
        }
      }
      inspectValue(nested, markers, `${path}.${key}`);
    }
  }
}

/**
 * Enforce strict temporal ordering: a learned experience entry may only inform
 * decisions occurring strictly after the entry was recorded.
 */
export function assertTemporalCausality(
  entryTimestampMs: number,
  decisionTimestampMs: number,
): void {
  if (!Number.isFinite(entryTimestampMs) || !Number.isFinite(decisionTimestampMs)) {
    throw new TemporalCausalityError(entryTimestampMs, decisionTimestampMs);
  }
  if (entryTimestampMs >= decisionTimestampMs) {
    throw new TemporalCausalityError(entryTimestampMs, decisionTimestampMs);
  }
}
