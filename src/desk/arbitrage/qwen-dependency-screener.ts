/**
 * Offline Qwen 3-Check Human-Gated Dependency Screener
 *
 * Implements the 3 deterministic validation checks from Part V of arXiv:2508.03474v1:
 *   1. Single-TRUE per market in every proposed valid joint outcome.
 *   2. Dependency exists: 0 < validCombinations.length < n * m.
 *   3. Arbitrage condition check: implied constraint (A => B or mutual exclusion)
 *      is violated by current market prices beyond CLOB V2 parabolic fee + $0.05 floor.
 *
 * Emits a human-gated JSON manifest (`approved: false`, `requiresHumanApproval: true`,
 * `autoExecuteAllowed: false`). Never auto-executes unapproved pairs.
 */

import { logger } from '../../shared/utils/logger';
import {
  calcTakerFeePerShare,
  type PolymarketFeeSchedule,
} from '../polymarket/polymarket-fee-calculator';
import { DEFAULT_CLOB_V2_FEE_SCHEDULE } from './cross-market-arbitrage-detector';

export const MIN_ARBITRAGE_EDGE_FLOOR = 0.05;

export interface ScreenerCondition {
  id: string;
  label: string;
  /** Current YES price in [0, 1] */
  price: number;
}

export interface ScreenerMarket {
  marketId: string;
  question: string;
  conditions: ScreenerCondition[];
  feeSchedule?: PolymarketFeeSchedule;
}

export interface MarketPairInput {
  marketA: ScreenerMarket;
  marketB: ScreenerMarket;
}

export type InferredConstraint =
  | { type: 'IMPLICATION'; child: string; parent: string }
  | { type: 'MUTUAL_EXCLUSION'; conditionA: string; conditionB: string };

export interface ArbitrageViolation {
  constraint: InferredConstraint;
  grossViolation: number;
  estimatedFee: number;
  netEdge: number;
}

export interface ThreeCheckResult {
  singleTruePerMarket: boolean;
  dependencyExists: boolean;
  arbitrageConditionMet: boolean;
  inferredConstraints: InferredConstraint[];
  arbitrageViolations: ArbitrageViolation[];
}

export interface DependencyManifestEntry {
  pairId: string;
  marketAId: string;
  marketBId: string;
  validCombinations: Array<Record<string, boolean>>;
  inferredConstraints: InferredConstraint[];
  arbitrageViolations: ArbitrageViolation[];
  checks: {
    singleTruePerMarket: boolean;
    dependencyExists: boolean;
    arbitrageConditionMet: boolean;
  };
  passedAllChecks: boolean;
  approved: boolean;
  requiresHumanApproval: true;
  autoExecuteAllowed: false;
}

export interface DependencyScreenerManifest {
  version: string;
  generatedAt: string;
  requiresHumanApproval: true;
  autoExecuteAllowed: false;
  entries: DependencyManifestEntry[];
}

/** Injectable LLM client returning raw JSON text for a prompt */
export type QwenLlmClient = (prompt: string) => Promise<string>;

export interface ScreenerOptions {
  llmClient?: QwenLlmClient;
  model?: string;
  minEdgeFloor?: number;
  timeoutMs?: number;
}

// ── Default Local Qwen / OpenClaw Gateway Client ─────────────────────────────

export function createDefaultQwenClient(
  model = process.env.QWEN_SCREENER_MODEL ?? 'Qwen4-35B-A3B',
  timeoutMs = 15_000,
): QwenLlmClient {
  return async (prompt: string): Promise<string> => {
    const baseUrl = (
      process.env.OPENCLAW_GATEWAY_URL ?? 'http://127.0.0.1:8091/v1'
    ).replace(/\/+$/, '');
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          response_format: { type: 'json_object' },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Qwen endpoint returned HTTP ${response.status}`);
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        response?: string;
        content?: string;
      };
      return (
        data.choices?.[0]?.message?.content ??
        data.response ??
        data.content ??
        JSON.stringify(data)
      );
    } finally {
      clearTimeout(timer);
    }
  };
}

// ── Prompt & JSON Parsing ────────────────────────────────────────────────────

export function buildDependencyPrompt(marketA: ScreenerMarket, marketB: ScreenerMarket): string {
  const condsA = marketA.conditions.map(c => `${c.id} ("${c.label}")`).join(', ');
  const condsB = marketB.conditions.map(c => `${c.id} ("${c.label}")`).join(', ');
  return [
    'List all logically valid joint outcome combinations for these two prediction markets.',
    `Market A (${marketA.marketId}): "${marketA.question}" | Conditions: [${condsA}]`,
    `Market B (${marketB.marketId}): "${marketB.question}" | Conditions: [${condsB}]`,
    'Return ONLY JSON: { "validCombinations": [ { "<condId>": true/false, ... } ] }.',
  ].join('\n');
}

function parseValidCombinations(rawText: string): Array<Record<string, boolean>> {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned) as {
    validCombinations?: unknown;
    valid_combinations?: unknown;
  };

  const list = parsed.validCombinations ?? parsed.valid_combinations;
  if (!Array.isArray(list)) return [];

  const result: Array<Record<string, boolean>> = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const combo: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
      combo[key] = val === true || val === 'true' || val === 1;
    }
    result.push(combo);
  }
  return result;
}

// ── 3 Deterministic Validation Checks ────────────────────────────────────────

/**
 * Run the 3 deterministic validation checks on proposed joint outcomes.
 */
export function runThreeDeterministicChecks(
  marketA: ScreenerMarket,
  marketB: ScreenerMarket,
  validCombinations: Array<Record<string, boolean>>,
  minEdgeFloor = MIN_ARBITRAGE_EDGE_FLOOR,
): ThreeCheckResult {
  const idsA = marketA.conditions.map(c => c.id);
  const idsB = marketB.conditions.map(c => c.id);
  const priceMap = new Map<string, number>();
  const scheduleMap = new Map<string, PolymarketFeeSchedule>();

  const schedA = marketA.feeSchedule ?? DEFAULT_CLOB_V2_FEE_SCHEDULE;
  const schedB = marketB.feeSchedule ?? DEFAULT_CLOB_V2_FEE_SCHEDULE;

  for (const c of marketA.conditions) {
    priceMap.set(c.id, c.price);
    scheduleMap.set(c.id, schedA);
  }
  for (const c of marketB.conditions) {
    priceMap.set(c.id, c.price);
    scheduleMap.set(c.id, schedB);
  }

  // Check 1: Exactly one TRUE condition per market in every valid joint outcome
  const singleTruePerMarket =
    validCombinations.length > 0 &&
    validCombinations.every(combo => {
      const trueA = idsA.filter(id => combo[id] === true).length;
      const trueB = idsB.filter(id => combo[id] === true).length;
      return trueA === 1 && trueB === 1;
    });

  // Deduplicate canonical (trueAId, trueBId) combinations so duplicate LLM rows
  // cannot inflate |V| and falsely fail Check 2.
  const uniqueCombos: Array<Record<string, boolean>> = [];
  const seenKeys = new Set<string>();
  for (const combo of validCombinations) {
    const key = `${idsA.filter(id => combo[id] === true).join(',')}|${idsB.filter(id => combo[id] === true).join(',')}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueCombos.push(combo);
    }
  }

  // Check 2: Dependency exists (0 < |V| < n * m)
  const maxPossible = idsA.length * idsB.length;
  const dependencyExists =
    uniqueCombos.length > 0 && uniqueCombos.length < maxPossible;

  const inferredConstraints: InferredConstraint[] = [];
  const arbitrageViolations: ArbitrageViolation[] = [];

  if (singleTruePerMarket && dependencyExists) {
    // Infer implications and mutual exclusions across (A_i, B_j)
    for (const aId of idsA) {
      for (const bId of idsB) {
        const aTrueCombos = uniqueCombos.filter(c => c[aId] === true);
        const bTrueCombos = uniqueCombos.filter(c => c[bId] === true);
        const bothTrueCount = uniqueCombos.filter(
          c => c[aId] === true && c[bId] === true,
        ).length;

        const pA = priceMap.get(aId) ?? 0;
        const pB = priceMap.get(bId) ?? 0;
        const fee =
          calcTakerFeePerShare(scheduleMap.get(aId) ?? DEFAULT_CLOB_V2_FEE_SCHEDULE, pA) +
          calcTakerFeePerShare(scheduleMap.get(bId) ?? DEFAULT_CLOB_V2_FEE_SCHEDULE, pB);

        // Mutual exclusion: never both TRUE
        if (bothTrueCount === 0 && aTrueCombos.length > 0 && bTrueCombos.length > 0) {
          const constraint: InferredConstraint = {
            type: 'MUTUAL_EXCLUSION',
            conditionA: aId,
            conditionB: bId,
          };
          inferredConstraints.push(constraint);

          const grossViolation = pA + pB - 1.0;
          const netEdge = grossViolation - fee;
          if (netEdge > minEdgeFloor) {
            arbitrageViolations.push({ constraint, grossViolation, estimatedFee: fee, netEdge });
          }
          continue;
        }

        // Implication A_i => B_j: whenever A_i is TRUE, B_j is always TRUE
        if (aTrueCombos.length > 0 && bothTrueCount === aTrueCombos.length) {
          const constraint: InferredConstraint = {
            type: 'IMPLICATION',
            child: aId,
            parent: bId,
          };
          inferredConstraints.push(constraint);

          const grossViolation = pA - pB;
          const netEdge = grossViolation - fee;
          if (netEdge > minEdgeFloor) {
            arbitrageViolations.push({ constraint, grossViolation, estimatedFee: fee, netEdge });
          }
        }

        // Implication B_j => A_i: whenever B_j is TRUE, A_i is always TRUE
        if (bTrueCombos.length > 0 && bothTrueCount === bTrueCombos.length) {
          const constraint: InferredConstraint = {
            type: 'IMPLICATION',
            child: bId,
            parent: aId,
          };
          inferredConstraints.push(constraint);

          const grossViolation = pB - pA;
          const netEdge = grossViolation - fee;
          if (netEdge > minEdgeFloor) {
            arbitrageViolations.push({ constraint, grossViolation, estimatedFee: fee, netEdge });
          }
        }
      }
    }
  }

  // Check 3: At least one implied constraint is violated beyond fee + minEdgeFloor
  const arbitrageConditionMet = arbitrageViolations.length > 0;

  return {
    singleTruePerMarket,
    dependencyExists,
    arbitrageConditionMet,
    inferredConstraints,
    arbitrageViolations,
  };
}

// ── Screener Pipeline & Human-Gated Manifest ─────────────────────────────────

/**
 * Screen market pairs via Qwen LLM + 3 deterministic checks and emit a
 * human-gated JSON manifest (`approved: false` by default).
 */
export async function screenMarketDependencies(
  pairs: MarketPairInput[],
  options: ScreenerOptions = {},
): Promise<DependencyScreenerManifest> {
  const client =
    options.llmClient ?? createDefaultQwenClient(options.model, options.timeoutMs);
  const minEdgeFloor = options.minEdgeFloor ?? MIN_ARBITRAGE_EDGE_FLOOR;
  const entries: DependencyManifestEntry[] = [];

  for (const { marketA, marketB } of pairs) {
    const pairId = `${marketA.marketId}__${marketB.marketId}`;
    let validCombinations: Array<Record<string, boolean>> = [];

    try {
      const prompt = buildDependencyPrompt(marketA, marketB);
      const raw = await client(prompt);
      validCombinations = parseValidCombinations(raw);
    } catch (err) {
      logger.warn('[QwenDependencyScreener] LLM call or parse failed', {
        pairId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const checkResult = runThreeDeterministicChecks(
      marketA,
      marketB,
      validCombinations,
      minEdgeFloor,
    );

    const passedAllChecks =
      checkResult.singleTruePerMarket &&
      checkResult.dependencyExists &&
      checkResult.arbitrageConditionMet;

    entries.push({
      pairId,
      marketAId: marketA.marketId,
      marketBId: marketB.marketId,
      validCombinations,
      inferredConstraints: checkResult.inferredConstraints,
      arbitrageViolations: checkResult.arbitrageViolations,
      checks: {
        singleTruePerMarket: checkResult.singleTruePerMarket,
        dependencyExists: checkResult.dependencyExists,
        arbitrageConditionMet: checkResult.arbitrageConditionMet,
      },
      passedAllChecks,
      approved: false,
      requiresHumanApproval: true,
      autoExecuteAllowed: false,
    });
  }

  return {
    version: '1.0.0',
    generatedAt: new Date().toISOString(),
    requiresHumanApproval: true,
    autoExecuteAllowed: false,
    entries,
  };
}

/**
 * Strictly filter manifest entries to ONLY those explicitly approved by a human
 * (`approved === true`) AND passing all 3 deterministic checks.
 */
export function filterApprovedDependencies(
  manifest: DependencyScreenerManifest,
): DependencyManifestEntry[] {
  return manifest.entries.filter(
    entry => entry.approved === true && entry.passedAllChecks === true,
  );
}
