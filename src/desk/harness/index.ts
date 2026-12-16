/**
 * QuantKit RaaS Recursive Harness SDK (`src/desk/harness/`).
 * Ports core domain-agnostic primitives from google-research/harness2 (Apache 2.0):
 *  - Typed HarnessConfig schema (zero arbitrary code mutation)
 *  - Lookahead & temporal causality leakage guards
 *  - Domain-scoped ExperienceLibrary (cue / lesson / evidence + retain/forget)
 *  - BudgetLedger (duplicate-label guard + R=4k / P=3k compute identity)
 *  - AnonymizedSelector (SHA-1 assignIds + empirical-first + neutral base fallback)
 *  - Contrastive Propose-Probe-Compose recursion (parallel & sequential)
 *  - LlmRouterSubstrate adapter
 */

export * from './harness-config-schema';
export * from './leakage-guard';
export * from './experience-library';
export * from './budget-ledger';
export * from './anonymized-selector';
export * from './llm-router-substrate';
export * from './propose-probe-compose';
export * from './empirical-evaluator';
export * from './postgres-experience-store';
