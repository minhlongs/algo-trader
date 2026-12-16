# Plan: Port 4 QuantConnect/Lean Subsystems (`/ak-xia --deep --ship`)

- **Tracking Issue:** #388
- **Source:** `QuantConnect/Lean` (`master` @ `8d37eb82315f2c806a82cf467a72e335c78bdda8`, Apache-2.0)
- **Comparison Report:** `plans/reports/261216-1616-xia-quantconnect-lean-deep-comparison.md`
- **Status:** In Progress

## Phases (4 Sequential PRs to `main`)

### Phase 1 — PR 1: Institutional Trade Analytics & Composable Tearsheet Engine
- **Branch:** `feat/xia-lean-analytics-tearsheet`
- **New modules (`src/desk/analytics/`):**
  - `trade-builder.ts` — FIFO/LIFO fill-to-trade matcher computing MAE, MFE, intra-trade drawdown, end-trade drawdown, duration, and fees (supporting binary `$0/$1` settlements and partial fills).
  - `drawdown-metrics.ts` — Underwater curve, max drawdown, peak-to-trough duration, recovery days, average drawdown, and Calmar/return-over-max-DD.
  - `statistics-builder.ts` — Full `TradeStatistics` + `PortfolioStatistics` (25+ metrics: expectancy, profit factor, consecutive win/loss streaks, rolling Sharpe, Sortino, turnover, plus optional DSR/PSR via `src/desk/backtesting/deflated-sharpe.ts`).
  - `tearsheet-report.ts` — Composable `ReportElement` renderer emitting structured JSON, self-contained HTML (zero external assets), and Markdown.
  - `index.ts` — Clean barrel exports.
- **Additive wiring:**
  - `src/desk/backtesting/metrics-calculator.ts` — additive `computeTearsheet(...)` helper.
  - `src/desk/paper-recorder/poly-profit-proof-format.ts` — optional MAE/MFE forensic summary formatter helper.
  - `src/platform/api/routes/subscriber-pnl-routes.ts` — `GET /api/v1/subscriber/:id/tearsheet` (`?format=json|html|markdown`, `requireTier('PRO')`, `assertTenantAccess`).
- **Verification:** `pnpm run typecheck`, Vitest on `src/desk/analytics/__tests__/`, isolated `code-reviewer`, CI green, squash-merge.

### Phase 2 — PR 2: Decoupled `Insight` Lifecycle & Post-Hoc Signal Scorer
- **Branch:** `feat/xia-lean-insight-scorer`
- **New modules (`src/signal/insights/`):**
  - `insight-types.ts` — `Insight`, `InsightDirection`, `InsightScore`, `InsightSummary` contracts.
  - `insight-score-functions.ts` — `DefaultDirectionalMagnitudeScorer` (Lean-style) + `BinaryMarketBrierClvScorer` (PolyKit Brier score + CLV bps).
  - `insight-manager.ts` — Time-stepped lifecycle manager (`addInsights`, `step(timeMs, priceMap)`, `expire`, `getSummaryBySource`).
  - `index.ts` — Clean barrel exports.
- **Additive wiring:**
  - `src/signal/index.ts` — re-export insight module.
  - `src/platform/api/routes/raas-insights-routes.ts` + mount in `src/platform/api/server-routes-core.ts` (`GET /api/v1/raas/insights/scores`, `POST /api/v1/raas/insights/evaluate`).
- **Verification:** `pnpm run typecheck`, Vitest, isolated `code-reviewer`, CI green, squash-merge.

### Phase 3 — PR 3: `PortfolioTarget` + Risk-Mutation Pipeline & `SignalExportManager`
- **Branch:** `feat/xia-lean-portfolio-target-export`
- **New modules (`src/desk/portfolio-targets/`):**
  - `portfolio-target.ts` — `PortfolioTarget` + `PortfolioTargetCollection` (percentage/quantity targets with tags & expiry).
  - `risk-mutation-pipeline.ts` — Composable `IRiskManagementModel` (`manageRisk(targets, context) => adjustedTargets`) with built-in `MaxDrawdownPerSecurityRiskModel`, `MaxSectorExposureRiskModel`, and `TrailingStopRiskModel`.
  - `signal-export-manager.ts` — Pluggable `ISignalExporter` fan-out manager (`WebhookSignalExporter`, `SseSignalExporter`, `TelegramSignalExporter` adapters) with timeout/error isolation.
  - `index.ts` — Clean barrel exports.
- **Additive wiring:**
  - `src/platform/api/routes/raas-targets-routes.ts` + mount in `src/platform/api/server-routes-core.ts` (`POST /api/v1/raas/targets/export`).
- **Verification:** `pnpm run typecheck`, Vitest, isolated `code-reviewer`, CI green, squash-merge.

### Phase 4 — PR 4: Constrained Coordinate-Descent Parameter Optimizer
- **Branch:** `feat/xia-lean-constrained-optimizer`
- **New modules (`src/alpha-lab/optimizer/`):**
  - `optimizer-types.ts` — `OptimizationStepParameter`, `OptimizationConstraint`, `OptimizationResult`, `ParameterSet`.
  - `constraint-pruner.ts` — Hard constraint evaluator (`minTrades`, `maxDrawdown`, custom predicates) + `ParameterSet` dedup key.
  - `grid-search-optimizer.ts` — Deterministic Cartesian grid search with constraint pruning & DSR `nTrials` accounting.
  - `euler-search-optimizer.ts` — Lean-style coordinate-descent (`EulerSearchOptimizationStrategy`) iteratively refining each parameter axis around best incumbent, reporting total `nTrials` for `deflated-sharpe.ts`.
  - `index.ts` — Clean barrel exports (including existing `cpcv`, `min-btl`, `tpe-optimizer`).
- **Verification:** `pnpm run typecheck`, Vitest, isolated `code-reviewer`, CI green, squash-merge.

## Acceptance Criteria
1. All 4 PRs merged to `main` via squash-merge with green CI and clean isolated code review.
2. Zero `:any`, pure TypeScript, `<= 200 LOC` target per new file, zero DB migrations, zero prod deploys.
3. Tracking issue #388 updated through `in progress` -> `in review` -> `done` -> `shipped`, and all temporary worktrees removed.
