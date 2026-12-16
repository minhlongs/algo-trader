/**
 * PolyKit Experience Bridge — closes the feedback loop between
 * dual-level-reflection-engine.ts (writer) and signal-validator-prompts.ts (read-only reader).
 *
 * Online hot path performs strictly bounded, leakage-guarded reads (zero extra LLM calls).
 * Injection is gated behind HARNESS_EXPERIENCE_INJECTION_ENABLED=true (default false).
 */

import * as path from 'path';
import {
  ExperienceLibrary,
  JsonFileExperienceStore,
  assertNoLeakageInContext,
  hasValidExperience,
  type ExperienceEntry,
} from '../harness';
import type { ReflectionResult, TradeOutcome } from './reflection-types';
import type { SignalCandidate } from './signal-validator-types';

const DEFAULT_STORE_PATH = path.join('data', 'harness', 'polykit-experience.json');
const DEFAULT_MAX_LESSONS = 3;
const DEFAULT_MAX_PROMPT_CHARS = 1200;

let sharedLibrary: ExperienceLibrary | null = null;

/** Return the shared PolyKit ExperienceLibrary (lazy-initialized JSON file store). */
export function getPolykitExperienceLibrary(): ExperienceLibrary {
  if (!sharedLibrary) {
    const storePath = process.env.HARNESS_EXPERIENCE_STORE_PATH || DEFAULT_STORE_PATH;
    sharedLibrary = new ExperienceLibrary(new JsonFileExperienceStore(storePath));
  }
  return sharedLibrary;
}

/** Override the shared ExperienceLibrary (useful for tests or custom stores). */
export function setPolykitExperienceLibrary(library: ExperienceLibrary): void {
  sharedLibrary = library;
}

/** Reset the shared singleton so next call re-reads env config. */
export function resetPolykitExperienceLibrary(): void {
  sharedLibrary = null;
}

/**
 * Derive a deterministic domain partition key from strategy/signal type and market text.
 */
export function resolvePolykitDomain(strategyOrSignal: string, marketText = ''): string {
  const haystack = `${strategyOrSignal} ${marketText}`.toLowerCase();
  if (/\b(btc|eth|sol|crypto|bitcoin|ethereum|token|defi)\b/.test(haystack)) {
    return 'polymarket:crypto';
  }
  if (/\b(election|senate|president|congress|trump|biden|politic|vote|fed|tariff)\b/.test(haystack)) {
    return 'polymarket:politics';
  }
  if (/\b(nba|nfl|mlb|nhl|soccer|ufc|tennis|match|game|sport|championship)\b/.test(haystack)) {
    return 'polymarket:sports';
  }
  const normalized = strategyOrSignal
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `polymarket:${normalized || 'general'}`;
}

/**
 * Distill a completed TradeOutcome + ReflectionResult into a structured cue/lesson/evidence
 * ExperienceEntry and persist it to the ExperienceLibrary. Returns null if the lesson is
 * empty/disabled or fails schema/leakage validation.
 */
export function recordReflectionExperience(
  trade: TradeOutcome,
  reflection: ReflectionResult,
  library: ExperienceLibrary = getPolykitExperienceLibrary(),
): ExperienceEntry | null {
  const rawLesson = reflection.level2_outcome.lesson.trim();
  if (!rawLesson || rawLesson === 'Reflection disabled.') {
    return null;
  }

  const domain = resolvePolykitDomain(trade.strategy, trade.marketId);
  const deviations =
    reflection.level1_logic.deviations.length > 0
      ? reflection.level1_logic.deviations.join('; ')
      : 'clean execution';

  const cue = `${trade.strategy} ${trade.side} on ${trade.marketId} (expectedEdge=${(trade.expectedEdge * 100).toFixed(2)}%, latency=${trade.executionLatency}ms)`.slice(
    0,
    500,
  );
  const evidence = `trade=${trade.tradeId} pnl=${trade.pnl.toFixed(2)} actualEdge=${(trade.actualEdge * 100).toFixed(2)}% edgeAcc=${reflection.level2_outcome.edgeAccuracy.toFixed(2)} (${deviations})`.slice(
    0,
    1000,
  );
  const confidence = reflection.level1_logic.executedCorrectly
    ? reflection.level2_outcome.profitable
      ? 0.8
      : 0.72
    : 0.85;

  const editsSummary =
    reflection.parameterAdjustments.length > 0
      ? reflection.parameterAdjustments
          .map((a) => `${a.param}:${a.currentValue}->${a.suggestedValue}`)
          .join(', ')
          .slice(0, 1000)
      : undefined;

  const candidate: ExperienceEntry = {
    id: `reflection:${trade.tradeId}`,
    domain,
    taskId: trade.tradeId,
    cue,
    lesson: rawLesson.slice(0, 1000),
    evidence,
    confidence,
    createdAtMs: Number.isFinite(trade.timestamp) && trade.timestamp > 0 ? Math.trunc(trade.timestamp) : Date.now(),
    editsSummary,
  };

  if (!hasValidExperience(candidate)) {
    return null;
  }

  try {
    return library.add(candidate);
  } catch {
    return null;
  }
}

export interface ExperiencePromptInjectionOptions {
  /** Strictly enforce temporal causality (only entries created before this timestamp). */
  asOfTimestampMs?: number;
  limit?: number;
  maxChars?: number;
  library?: ExperienceLibrary;
  /** Explicit override for tests; defaults to env HARNESS_EXPERIENCE_INJECTION_ENABLED === 'true'. */
  enabled?: boolean;
}

/**
 * Retrieve bounded, same-domain historical lessons for signal-validator prompt injection.
 * Strictly read-only, zero extra LLM calls, gated by HARNESS_EXPERIENCE_INJECTION_ENABLED=true.
 */
export function buildDomainExperiencePromptSection(
  signal: SignalCandidate,
  options: ExperiencePromptInjectionOptions = {},
): string {
  const enabled = options.enabled ?? process.env.HARNESS_EXPERIENCE_INJECTION_ENABLED === 'true';
  if (!enabled) {
    return '';
  }

  const marketTitles = signal.markets.map((m) => m.title).join(' ');
  const domain = resolvePolykitDomain(signal.signalType, marketTitles);
  const library = options.library ?? getPolykitExperienceLibrary();
  const asOfTimestampMs = options.asOfTimestampMs ?? Date.now();
  const limit = options.limit ?? DEFAULT_MAX_LESSONS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_PROMPT_CHARS;

  const entries = library.query({
    domain,
    asOfTimestampMs,
    limit,
    minConfidence: 0.5,
  });
  if (entries.length === 0) {
    return '';
  }

  const formatted = library.formatForPrompt(entries, maxChars);
  if (!formatted) {
    return '';
  }

  assertNoLeakageInContext(formatted);
  return `\n\nHistorical same-domain lessons (${domain}, strictly pre-trade):\n${formatted}`;
}
