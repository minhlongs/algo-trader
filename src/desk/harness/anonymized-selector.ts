/**
 * Anonymized Candidate Selection — ported from google-research/harness2 selection.py.
 * Deterministic SHA-1 label shuffling removes position/label bias; empirical scores
 * take precedence over qualitative tie-breakers, with neutral fallback to base.
 */

import { createHash } from 'crypto';
import type { HarnessRolloutResult, HarnessRunMode } from './harness-config-schema';

export interface AnonymousCandidate {
  anonymousId: string;
  originalLabel: string;
  rollout: HarnessRolloutResult;
}

export interface TieBreakerDecision {
  winnerAnonymousId: string;
  rationale: string;
}

export type AnonymizedTieBreaker = (
  pool: readonly AnonymousCandidate[],
) => Promise<TieBreakerDecision | null> | TieBreakerDecision | null;

export interface SelectionOptions {
  taskId: string;
  k: number;
  mode: HarnessRunMode;
  baseLabel: string;
  candidates: readonly HarnessRolloutResult[];
  /** Absolute score delta within which top candidates are considered empirically tied. */
  tieEpsilon?: number;
  tieBreaker?: AnonymizedTieBreaker;
}

export interface SelectionOutcome {
  winner: HarnessRolloutResult;
  winnerAnonymousId: string;
  method: 'empirical' | 'tie-breaker' | 'fallback-base';
  droppedLabels: string[];
  idMap: Record<string, string>;
  rationale: string;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function indexToAnonymousId(idx: number): string {
  let n = idx + 1;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % ALPHABET.length;
    result = ALPHABET[rem] + result;
    n = Math.floor((n - 1) / ALPHABET.length);
  }
  return result;
}

/**
 * Deterministically map candidate labels to anonymous IDs (A, B, C...) using
 * SHA-1(`taskId|k|mode|label`) ordering so position and label bias are eliminated.
 */
export function assignIds(
  taskId: string,
  k: number,
  mode: HarnessRunMode,
  labels: readonly string[],
): Record<string, string> {
  const uniqueLabels = Array.from(new Set(labels));
  const keyed = uniqueLabels.map((label) => ({
    label,
    digest: createHash('sha1').update(`${taskId}|${k}|${mode}|${label}`).digest('hex'),
  }));
  keyed.sort((a, b) => a.digest.localeCompare(b.digest));

  const mapping: Record<string, string> = {};
  for (let i = 0; i < keyed.length; i++) {
    mapping[keyed[i].label] = indexToAnonymousId(i);
  }
  return mapping;
}

/**
 * Select the winning candidate rollout:
 * 1. Filter out invalid or empty-summary candidates (`droppedLabels`).
 * 2. Assign deterministic anonymous IDs via `assignIds`.
 * 3. Rank empirically when metrics are available; invoke `tieBreaker` only when
 *    top candidates are tied within `tieEpsilon` or lack empirical metrics.
 * 4. Fall back neutrally to `baseLabel` if no valid candidate or selector fails.
 */
export async function selectWinner(options: SelectionOptions): Promise<SelectionOutcome> {
  const tieEpsilon = options.tieEpsilon ?? 1e-6;
  if (!Number.isFinite(tieEpsilon) || tieEpsilon < 0) {
    throw new RangeError(`Invalid tieEpsilon: ${String(tieEpsilon)}`);
  }
  const labels = options.candidates.map((c) => c.label);
  const idMap = assignIds(options.taskId, options.k, options.mode, labels);

  const baseCandidate = options.candidates.find((c) => c.label === options.baseLabel);
  if (!baseCandidate) {
    throw new Error(`Base candidate "${options.baseLabel}" missing from selection pool`);
  }

  const droppedLabels: string[] = [];
  const validPool: AnonymousCandidate[] = [];

  for (const rollout of options.candidates) {
    if (!rollout.valid || rollout.outputSummary.trim().length === 0) {
      droppedLabels.push(rollout.label);
      continue;
    }
    validPool.push({
      anonymousId: idMap[rollout.label],
      originalLabel: rollout.label,
      rollout,
    });
  }

  validPool.sort((a, b) => a.anonymousId.localeCompare(b.anonymousId));

  if (validPool.length === 0) {
    return {
      winner: baseCandidate,
      winnerAnonymousId: idMap[baseCandidate.label],
      method: 'fallback-base',
      droppedLabels,
      idMap,
      rationale: 'All candidates dropped or invalid; fell back neutrally to base harness.',
    };
  }

  const empiricalPool = validPool.filter(
    (c) => c.rollout.metrics !== undefined && Number.isFinite(c.rollout.metrics.empiricalScore),
  );

  if (empiricalPool.length === validPool.length) {
    const sorted = [...empiricalPool].sort(
      (a, b) =>
        (b.rollout.metrics?.empiricalScore ?? -Infinity) -
        (a.rollout.metrics?.empiricalScore ?? -Infinity),
    );
    const topScore = sorted[0].rollout.metrics!.empiricalScore;
    const tiedTop = sorted.filter(
      (c) => Math.abs(c.rollout.metrics!.empiricalScore - topScore) <= tieEpsilon,
    );

    if (tiedTop.length === 1) {
      const winner = tiedTop[0];
      return {
        winner: winner.rollout,
        winnerAnonymousId: winner.anonymousId,
        method: 'empirical',
        droppedLabels,
        idMap,
        rationale: `Selected ${winner.anonymousId} empirically with score ${topScore.toFixed(4)}.`,
      };
    }

    if (options.tieBreaker) {
      const broken = await runTieBreakerSafely(tiedTop, options.tieBreaker);
      if (broken) {
        return {
          winner: broken.candidate.rollout,
          winnerAnonymousId: broken.candidate.anonymousId,
          method: 'tie-breaker',
          droppedLabels,
          idMap,
          rationale: broken.rationale,
        };
      }
    }

    // Deterministic tie fallback: prefer base if tied at top, otherwise first in anonymous order
    const baseTied = tiedTop.find((c) => c.originalLabel === options.baseLabel);
    const chosen = baseTied ?? tiedTop[0];
    return {
      winner: chosen.rollout,
      winnerAnonymousId: chosen.anonymousId,
      method: baseTied ? 'fallback-base' : 'empirical',
      droppedLabels,
      idMap,
      rationale: baseTied
        ? `Empirical tie at ${topScore.toFixed(4)}; retained base harness neutrally.`
        : `Empirical tie at ${topScore.toFixed(4)}; selected deterministic top candidate ${chosen.anonymousId}.`,
    };
  }

  // Pre-resolution / non-empirical pool: rely on anonymized tieBreaker, else neutral base fallback
  if (options.tieBreaker) {
    const broken = await runTieBreakerSafely(validPool, options.tieBreaker);
    if (broken) {
      return {
        winner: broken.candidate.rollout,
        winnerAnonymousId: broken.candidate.anonymousId,
        method: 'tie-breaker',
        droppedLabels,
        idMap,
        rationale: broken.rationale,
      };
    }
  }

  return {
    winner: baseCandidate,
    winnerAnonymousId: idMap[baseCandidate.label],
    method: 'fallback-base',
    droppedLabels,
    idMap,
    rationale: 'No empirical score or tie-breaker decision available; fell back neutrally to base.',
  };
}

async function runTieBreakerSafely(
  pool: readonly AnonymousCandidate[],
  tieBreaker: AnonymizedTieBreaker,
): Promise<{ candidate: AnonymousCandidate; rationale: string } | null> {
  try {
    const decision = await tieBreaker(pool);
    if (!decision) return null;
    const match = pool.find((c) => c.anonymousId === decision.winnerAnonymousId);
    if (!match) return null;
    return { candidate: match, rationale: decision.rationale };
  } catch {
    return null;
  }
}
