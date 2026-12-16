# Deep Feature Comparison (`/ak-xia`): QuantConnect/Lean vs algo-trader

**Source:** `https://github.com/QuantConnect/Lean` (`master` @ `8d37eb82315f2c806a82cf467a72e335c78bdda8`, Apache-2.0)  
**Local Project:** `algo-trader` (CashClaw / PolyKit / QuantKit RaaS)  
**Date:** 2026-12-16 | **Tracking Issue:** #388  
**Strategic Guardrail:** CashClawKit CEX VIP-0 remains frozen in 100% Paper Lab (`$0` real capital). All adapted modules target **PolyKit Prediction Markets** and **QuantKit RaaS** in pure TypeScript (Node 22 + Cloudflare Workers compatible, zero Python/C# dependencies, zero DB migrations).

---

## Head-to-Head Matrix

| Subsystem | QuantConnect/Lean Source | Local Equivalent (`algo-trader`) | Gap / Verdict | Mode |
|---|---|---|---|---|
| **1. Trade Analytics & Tearsheets** | `Common/Statistics/TradeBuilder.cs`, `TradeStatistics.cs`, `PortfolioStatistics.cs`, `StatisticsBuilder.cs`, `DrawdownMetrics.cs`, `Report/ReportElements/*` | `src/desk/backtesting/metrics-calculator.ts` (11 scalars), `src/platform/raas/subscriber-equity-curve-builder.ts` (flat NAV), `src/desk/paper-recorder/poly-profit-proof-format.ts` | Missing per-trade MAE/MFE, end-trade drawdown, recovery duration, rolling Sharpe, streaks, expectancy, and composable JSON/HTML/MD tearsheets. | `--port` (PR 1) |
| **2. Insight Lifecycle & Post-Hoc Scoring** | `Common/Algorithm/Framework/Alphas/Insight.cs`, `Analysis/InsightManager.cs`, `IInsightScoreFunction.cs` | `src/signal/signal-types.ts`, `signal-publisher.ts`, `signal-ttl-enforcer.ts` | Fire-and-forget TTL signals with no post-hoc accuracy scoring independent of sizing/fills. Needs directional/magnitude + binary-market Brier/CLV scorer. | `--port` (PR 2) |
| **3. PortfolioTarget + Risk-Mutation & Export** | `Portfolio/IPortfolioTarget.cs`, `Risk/*RiskManagementModel.cs`, `SignalExports/SignalExportManager.cs` | `src/signal/telegram-signal-pusher.ts`, `sse-signal-broadcaster.ts`, imperative gates in `src/desk/` | Risk checks are imperative pass/reject; RaaS lacks a unified `PortfolioTarget` transform pipeline + pluggable webhook/Telegram/SSE export manager. | `--port` (PR 3) |
| **4. Constrained Parameter Optimizer** | `Optimizer/Strategies/EulerSearchOptimizationStrategy.cs`, `GridSearchOptimizationStrategy.cs`, `OptimizationStepParameter.cs` | `src/alpha-lab/optimizer/` (`cpcv.ts`, `min-btl.ts`, `tpe-optimizer.ts`), `src/desk/backtesting/deflated-sharpe.ts` | Missing deterministic coordinate-descent (Euler) & grid search with hard constraint pruning wired directly to DSR `nTrials`. | `--port` (PR 4) |
| **Engine Loop & Data Synchronizer** | `Engine/`, `Algorithm/`, `Data/` | Async WebSocket/CLOB + CF Workers | **REJECT:** Monolithic C# equity time-slice loop fights async CLOB/Worker architecture. | Skip |
| **Fill / Slippage / Brokerages** | `Common/Orders/Fills/`, `Slippage/`, `Brokerages/` | `queue-aware-fill-simulator.ts`, `integer-micro-unit-fifo-ledger.ts`, `clob-client.ts` | **REJECT:** Local Polymarket binary CLOB simulators and FIFO micro-unit ledger already outperform Lean's continuous bar models; CEX frozen. | Skip |
| **Portfolio Optimizers & TA Indicators** | `Algorithm.Framework/Portfolio/*`, `Indicators/` | `poly-lockup-kelly-allocator.ts`, `binary-risk-parity-optimizer.ts`, `ledoit-wolf-covariance-estimator.ts` | **REJECT:** Local binary-market allocators already outperform equity MVO/Black-Litterman; TA indicators are CEX bloat. | Skip |

---

## Dependency & Compatibility Matrix

| Component | Status | Local Integration Surface | License / Attribution |
|---|---|---|---|
| `src/desk/analytics/` | `NEW` | `src/desk/backtesting/metrics-calculator.ts`, `src/platform/raas/`, `src/platform/api/routes/subscriber-pnl-routes.ts`, `src/desk/paper-recorder/poly-profit-proof-format.ts` | Apache-2.0 conceptual port from QuantConnect/Lean |
| `src/signal/insights/` | `NEW` | `src/signal/signal-types.ts`, `src/signal/index.ts`, `src/platform/api/routes/subscriber-pnl-routes.ts` (or dedicated RaaS insight route) | Apache-2.0 conceptual port from QuantConnect/Lean |
| `src/desk/portfolio-targets/` | `NEW` | `src/signal/telegram-signal-pusher.ts`, `src/signal/sse-signal-broadcaster.ts`, `src/platform/api/server-routes-core.ts` | Apache-2.0 conceptual port from QuantConnect/Lean |
| `src/alpha-lab/optimizer/` | `EXISTS` (additive) | `src/alpha-lab/optimizer/`, `src/desk/backtesting/deflated-sharpe.ts` | Apache-2.0 conceptual port from QuantConnect/Lean |

---

## Challenge & Risk Assessment

1. **Blast Radius & Merge Safety:** Shipping all 4 subsystems in one PR would exceed 12 files / 600 LOC. **Mitigation:** 4 sequential, independently-tested PRs with isolated code review and green CI before each squash-merge.
2. **Runtime Portability (CF Workers + Node 22):** Lean's `ReportCharts.py` uses Python/Matplotlib. **Mitigation:** Implement pure TypeScript JSON + HTML/SVG + Markdown renderers with zero native or Python dependencies.
3. **Zero Breaking Changes:** Existing `computeMetrics`, `SubscriberEquityCurveBuilder`, `SignalPublisher`, and `polymarket/trading-pipeline.ts` must remain 100% backward-compatible. **Mitigation:** Strictly additive exports, adapters, and routes; zero DB migrations.
4. **Risk Score:** **Low (2/10)** — all 4 subsystems are pure TypeScript, additive, deterministically testable, and isolated from live order execution paths.
