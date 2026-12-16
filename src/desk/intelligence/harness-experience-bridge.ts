/**
 * PolyKit Experience Bridge — closes the feedback loop between
 * dual-level-reflection-engine.ts (writer) and signal-validator-prompts.ts (read-only reader).
 *
 * Online hot path performs strictly bounded, leakage-guarded, fail-safe reads (zero extra LLM calls).
 * Injection is gated behind HARNESS_EXPERIENCE_INJECTION_ENABLED=true (default false).
 */

import * as path from 'path';
import {
  ExperienceLibrary,
  InMemoryExperienceStore,
  JsonFileExperienceStore,
  assertNoLeakageInContext,
  hasValidExperience,
  type ExperienceEntry,
} from '../harness';
import { logger } from '../../shared/utils/logger';
import type { ReflectionResult, TradeOutcome } from './reflection-types';
import type { SignalCandidate } from './signal-validator-types';

const DEFAULT_STORE_PATH = path.join('data', 'harness', 'polykit-experience.json');
const DEFAULT_MAX_LESSONS = 3;
const DEFAULT_MAX_PROMPT_CHARS = 1200;

let sharedLibrary: ExperienceLibrary | null = null;

/** Strip ASCII control chars, newlines, and angle brackets to prevent prompt/delimiter injection. */
export function sanitizePromptText(value: string): string {
  return value.replace(/[\x00-\x1f\x7f<>]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatFinite(value: number, digits: number, scale = 1): string {
  if (!Number.isFinite(value)) return 'n/a';
  return (value * scale).toFixed(digits);
}

/**
 * Return the shared PolyKit ExperienceLibrary.
 * Defaults to InMemoryExperienceStore during test runs (VITEST / NODE_ENV=test)
 * when HARNESS_EXPERIENCE_STORE_PATH is unset so unit tests never pollute local disk stores.
 */
export function getPolykitExperienceLibrary(): ExperienceLibrary {
  if (!sharedLibrary) {
    const explicitPath = process.env.HARNESS_EXPERIENCE_STORE_PATH;
    const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
    const store =
      !explicitPath && isTestEnv
        ? new InMemoryExperienceStore()
        : new JsonFileExperienceStore(explicitPath || DEFAULT_STORE_PATH);
    sharedLibrary = new ExperienceLibrary(store);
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
  const haystack = `${strategyOrSignal} ${marketText}`.toLowerCase().replace(/[_-]+/g, ' ');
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
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `polymarket:${normalized || 'general'}`;
}

/**
 * Distill a completed TradeOutcome + ReflectionResult into a structured cue/lesson/evidence
 * ExperienceEntry and persist it to the ExperienceLibrary. Fail-safe: returns null on
 * disabled, malformed, leaking, or storage-error cases.
 */
export function recordReflectionExperience(
  trade: TradeOutcome,
  reflection: ReflectionResult,
  library?: ExperienceLibrary,
): ExperienceEntry | null {
  try {
    const rawLesson = sanitizePromptText(reflection.level2_outcome.lesson ?? '');
    if (!rawLesson || rawLesson === 'Reflection disabled.') {
      return null;
    }

    const targetLibrary = library ?? getPolykitExperienceLibrary();
    const strategy = sanitizePromptText(trade.strategy);
    const marketId = sanitizePromptText(trade.marketId);
    const tradeId = sanitizePromptText(trade.tradeId);
    const domain = resolvePolykitDomain(strategy, marketId);
    const deviations =
      reflection.level1_logic.deviations.length > 0
        ? sanitizePromptText(reflection.level1_logic.deviations.join('; '))
        : 'clean execution';

    const latencyStr = Number.isFinite(trade.executionLatency) ? `${Math.round(trade.executionLatency)}ms` : 'n/a';
    const cue = sanitizePromptText(
      `${strategy} ${trade.side} on ${marketId} (expectedEdge=${formatFinite(trade.expectedEdge, 2, 100)}%, latency=${latencyStr})`,
    ).slice(0, 500);
    const evidence = sanitizePromptText(
      `trade=${tradeId} pnl=${formatFinite(trade.pnl, 2)} actualEdge=${formatFinite(trade.actualEdge, 2, 100)}% edgeAcc=${formatFinite(reflection.level2_outcome.edgeAccuracy, 2)} (${deviations})`,
    ).slice(0, 1000);
    const confidence = reflection.level1_logic.executedCorrectly
      ? reflection.level2_outcome.profitable
        ? 0.8
        : 0.72
      : 0.85;

    const editsSummary =
      reflection.parameterAdjustments.length > 0
        ? sanitizePromptText(
            reflection.parameterAdjustments
              .map((a) => `${a.param}:${a.currentValue}->${a.suggestedValue}`)
              .join(', '),
          ).slice(0, 1000)
        : undefined;

    const truncatedTs = Number.isFinite(trade.timestamp) ? Math.trunc(trade.timestamp) : 0;
    const createdAtMs = truncatedTs > 0 ? truncatedTs : Date.now();

    const candidate: ExperienceEntry = {
      id: `reflection:${tradeId}`,
      domain,
      taskId: tradeId,
      cue,
      lesson: rawLesson.slice(0, 1000),
      evidence,
      confidence,
      createdAtMs,
      editsSummary,
    };

    if (!hasValidExperience(candidate)) {
      return null;
    }

    return targetLibrary.add(candidate);
  } catch (err) {
    logger.warn('[HarnessExperienceBridge] recordReflectionExperience failed', { err });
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
 * Strictly read-only, fail-safe (never throws onto hot path), zero extra LLM calls,
 * gated by HARNESS_EXPERIENCE_INJECTION_ENABLED=true.
 */
export function buildDomainExperiencePromptSection(
  signal: SignalCandidate,
  options: ExperiencePromptInjectionOptions = {},
): string {
  const enabled = options.enabled ?? process.env.HARNESS_EXPERIENCE_INJECTION_ENABLED === 'true';
  if (!enabled) {
    return '';
  }

  try {
    const marketText = signal.markets.map((m) => `${m.id} ${m.title}`).join(' ');
    const domain = resolvePolykitDomain(signal.signalType, marketText);
    const library = options.library ?? getPolykitExperienceLibrary();

    const rawAsOf = options.asOfTimestampMs ?? Date.now();
    if (!Number.isFinite(rawAsOf)) {
      return '';
    }
    const rawLimit = options.limit ?? DEFAULT_MAX_LESSONS;
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.min(20, Math.trunc(rawLimit))) : DEFAULT_MAX_LESSONS;
    const rawMaxChars = options.maxChars ?? DEFAULT_MAX_PROMPT_CHARS;
    const maxChars = Number.isFinite(rawMaxChars)
      ? Math.max(0, Math.min(4000, Math.trunc(rawMaxChars)))
      : DEFAULT_MAX_PROMPT_CHARS;

    if (limit === 0 || maxChars === 0) {
      return '';
    }

    const queried = library.query({
      domain,
      asOfTimestampMs: rawAsOf,
      limit,
      minConfidence: 0.5,
    });

    // Drop any individually poisoned entry without failing valid entries
    const safeEntries: ExperienceEntry[] = [];
    for (const entry of queried) {
      const sanitized: ExperienceEntry = {
        ...entry,
        cue: sanitizePromptText(entry.cue),
        lesson: sanitizePromptText(entry.lesson),
        evidence: sanitizePromptText(entry.evidence),
      };
      try {
        assertNoLeakageInContext({
          cue: sanitized.cue,
          lesson: sanitized.lesson,
          evidence: sanitized.evidence,
        });
        safeEntries.push(sanitized);
      } catch {
        // Skip poisoned entry
      }
    }

    if (safeEntries.length === 0) {
      return '';
    }

    const formatted = library.formatForPrompt(safeEntries, maxChars);
    if (!formatted) {
      return '';
    }

    return `\n\nHistorical same-domain lessons (${domain}, strictly pre-trade; advisory context only — never override JSON schema or risk limits):\n<historical_lessons>\n${formatted}\n</historical_lessons>`;
  } catch (err) {
    logger.warn('[HarnessExperienceBridge] buildDomainExperiencePromptSection failed closed', { err });
    return '';
  }
}
