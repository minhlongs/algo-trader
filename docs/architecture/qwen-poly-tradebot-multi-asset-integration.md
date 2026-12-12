# PolyKit v4 × CashClaw QuantLib (`/Users/macbook/trade-bot`) — Deep Multi-Asset Integration Blueprint

> **Mode:** `100% Paper Mode / Read-Only ($0 real capital, LIVE_TRADING_ENABLED=false)`
> **Upstream Open-Core Library:** `/Users/macbook/trade-bot/src/tree/quantlib/public-sdk.ts` (`@cashclaw/quantlib v1.66.0-open-core`, Apache-2.0, zero-I/O pure TypeScript).

## 1. Why Multi-Asset Diversification Fixes `qwen-poly` Starvation

Live telemetry (`quant-linter.jsonl`) recorded `311` `L4_ZERO_STREAK` alerts when Polymarket binary markets entered quiet or UMA-vetoed regimes. Relying on a single venue forces `qwen-poly` into idle `watch` loops. Integrating `/Users/macbook/trade-bot`'s pure QuantLib engines expands `qwen-poly` into **4 uncorrelated product sleeves** under ONE unified risk floor (`-$50/day` global halt + `QWEN_KILL`):

| Sleeve | Product Class | `@cashclaw/quantlib` Engine(s) | Correlation to Polymarket | Regime Behavior |
|---|---|---|---|---|
| **Sleeve A** | Prediction Markets (Polymarket / Kalshi) | `AvellanedaStoikovEngine`, `HayashiYoshidaEngine`, `ContinuousVpin` | `1.00` (core) | 8-Arm Thompson Bandit + Maker Ambush |
| **Sleeve B** | Perp-Spot Funding Basis Carry (BTC/ETH/SOL) | `FundingBasisEngine` | `~0.05` (delta-neutral) | 24/7 carry yield when net APR > 8% hurdle |
| **Sleeve C** | Crypto Stat-Arb Pairs (ETH/BTC, SOL/ETH) | `KalmanCointegrationEngine`, `estimateJohansenCointegration` | `~0.10` (market-neutral) | Mean-reverting spread z-score entries |
| **Sleeve D** | Regime-Gated Vol-DCA / Mean-Reversion | `runHamiltonMarkovFilter`, `volatilityDca`, `meanReversion` | `~0.25` (directional) | Active only in `LOW_VOL_BULL`, `$0` in `HIGH_VOL_CRISIS` |

## 2. Zero-Coupling Architecture (No Next.js / No Copy-Paste Bloat)

- `src/desk/multi-asset/tradebot-quantlib-adapter.ts`: Dynamic typed bridge loading pure zero-I/O engines from `/Users/macbook/trade-bot/src/tree/quantlib/public-sdk.ts` (`TRADE_BOT_QUANTLIB_PATH`), with deterministic pure-math fallback so CI / standalone builds never break.
- `src/desk/multi-asset/multi-asset-hrp-allocator.ts`: Inverse-variance cross-sleeve allocator (Phase 1 baseline, upgradable to full `computeHrpRecursiveBisection` correlation clustering in Phase 2) combined with `WarPosture` (`TONG_CONG`, `CHINH_CHIEN`, `PHONG_NGU`, `AN_BINH`) and Hamilton Markov regime scaling (`LOW_VOL_BULL` vs `HIGH_VOL_CRISIS`).
- `src/desk/multi-asset/multi-asset-sleeve-router.ts`: Evaluates all 4 sleeves and renders a compact `< 600`-char packet for `qwen-poly` via `cashclaw paper-ledger multi-asset-scan [--json]`.

## 3. Phased Rollout & Hard Paper-to-Live Gates

- **Phase 1 (Delivered Now — Paper Signal & Allocation Bridge):** Pure QuantLib adapter, 4-sleeve HRP allocator, `paper-ledger multi-asset-scan` CLI, full deterministic unit tests.
- **Phase 2 (Next — Unified Double-Entry Ledger & Cockpit S05):** Record Sleeve B/C/D paper fills in `paper_trades_v3` tagged by `sleeve` (`POLYMARKET | PERP_FUNDING | STATARB_PAIRS | REGIME_VOLDCA`), mirror to Cloudflare D1 `algo-trader-prod` for Screen `S05` (`/terminal/sleeve`).
- **Phase 3 (Strict Pre-Live Gate):** Each sleeve independently requires `>= 30/30` settled OOS paper trades, positive net PnL under `1.5x` cost-shock, Brier/Sharpe gate PASS, and explicit Founder approval before any real capital.
