# `/ak-xia` Feature Comparison & Challenge Report: 10 Polymarket GitHub Repositories

**Date:** 2026-12-11  
**Local Project:** `algo-trader` (`PolyKit v4`, TypeScript / Rust sidecars, `MIT`)  
**Mode:** `--compare` across all 10 repos, selective `--port` (idiomatic / clean-room MIT) for Top 2 high-EV capabilities only  
**Security Boundary:** All external repository metadata/READMEs were inspected read-only via GitHub REST API as untrusted data; zero external code was cloned or executed; zero source files from `AGPL-3.0` or `NONE`-licensed repos were opened or copied.

---

## 1. Source Manifest (Resolved via GitHub REST API on 2026-12-11)

| # | Repository | Stars | Language | License | Latest Push / Verified SHA | Compatibility w/ `algo-trader` (`MIT`) |
|---|---|---:|---|---|---|---|
| 1 | `recogardtech/AutoPilotPM` | 110 | TypeScript | `MIT` | 2026-11-09 | Compatible, high bloat risk |
| 2 | `Jon-Becker/prediction-market-analysis` | 3,990 | Python | `MIT` | 2026-12-10 (`267e2b08a7cf`) | **Compatible (`MIT`) — Selected for Calibration Guard** |
| 3 | `evan-kolberg/prediction-market-backtesting` | 1,301 | Python | `NOASSERTION` (`LGPL-3.0-or-later` + `MIT`) ⚠️ | 2026-05-16 | Mixed LGPL-3.0 copyleft on Nautilus extensions; compare only |
| 4 | `ent0n29/polybot` | 1,082 | Java | `MIT` | 2026-02-20 | Stack mismatch (Spring Boot Java); compare only |
| 5 | `tarpboi/Prediction-Markets-Trading-Bot-Toolkits` | 557 | Rust | `MIT` | 2026-11-24 (`02e0aa2605fc`) | Compare only; avoid prebuilt binaries / execution keys |
| 6 | `lihanyu81/polymarket_lp_tool` | 639 | Python | **`NONE`** ⚠️ | 2026-05-06 | **All Rights Reserved by default — Do NOT copy** |
| 7 | `caiovicentino/polymarket-mcp-server` | 770 | Python | `MIT` | 2026-11-25 | Redundant with native `cashclaw paper-ledger` CLI |
| 8 | `yangyuan-zhen/PolyWeather` | 361 | Python | **`AGPL-3.0`** 🚨 | 2026-11-14 | **Copyleft viral trap — ZERO code read/copied; Clean-Room MIT design only** |
| 9 | `TauricResearch/TradingAgents` | 126,068 | TypeScript | `Apache-2.0` | 2026-12-08 (`647ae8b7dde9`) | **Compatible (`Apache-2.0`) — Lightweight Bull/Bear Devil prompt upgrade** |
| 10 | `aarora4/Awesome-Prediction-Market-Tools` | 822 | Markdown | `NONE` | 2026-10-07 | Curated link directory only |

---

## 2. Head-to-Head Comparison & Dependency Matrix

| # | Capability / Repo | Source's Way | Local `algo-trader` Equivalent | Overlap Status | Decision |
|---|---|---|---|---|---|
| 1 | 118-strategy AI agent (`AutoPilotPM`) | Prompt-driven generic strategy bundle | `PolyKit` Binh Pháp + `poly-western-alpha.ts` + 52+ strategies | `EXISTS` (local stricter) | **REJECT** — unvalidated strategies add noise and risk overfitting |
| 2 | 72M-trade calibration & EV (`Jon-Becker`) | DuckDB/Parquet analytics (`src/analysis/kalshi/ev_yes_vs_no.py` & `src/analysis/polymarket/polymarket_calibration_by_bucket.py`: `EV = 100*W - P`, favorite-longshot bias where low-price YES takers lose EV) | `poly-devil-review.ts` & `poly-binh-phap-engine.ts` had no explicit `<0.25` YES taker haircut (explaining `96.9%` of v3/v4 losses on Orca: `-$42.24` out of `-$43.61`) | `NEW` | **PORT (`poly-longshot-guard.ts`)** |
| 3 | Nautilus backtester (`evan-kolberg`) | Python Nautilus extension (mixed `LGPL-3.0-or-later` + `MIT`) | `queue-aware-fill-simulator.ts`, `GammaHistoricalProvider`, `kpi:poly` (`07-LICENSE-UPSTREAM-AND-PROVENANCE.md` avoids LGPL copyleft) | `EXISTS` | **COMPARE ONLY** |
| 4 | Strategy reverse-eng (`ent0n29/polybot`) | Multi-service Java Spring Boot HFT stack | `poly-western-alpha.ts` (`SMART_MONEY`, `NEGRISK`, `ENDGAME`) + `sidecars/poly-book` | `EXISTS` | **COMPARE ONLY** |
| 5 | Multi-venue bots (`tarpboi`) | Rust binaries across 21 venues | `poly-intel-kalshi.ts` + fail-closed `LIVE_TRADING_ENABLED=false` | `EXISTS` / `CONFLICT` | **COMPARE ONLY** — never transplant opaque execution binaries |
| 6 | LP reward manager (`lihanyu81`) | Python bot (`NONE` license) | `log-odds-avellaneda-stoikov-mm.ts` + `clob-v2-order-scoring-client.ts` | `EXISTS` | **REJECT** (no license + already implemented) |
| 7 | Polymarket MCP (`caiovicentino`) | Python MCP server wrapping Claude calls | Direct TS CLI `cashclaw paper-ledger` (`scout-packet`, `inspect`, `devil`) | `EXISTS` | **REJECT** — adds Python IPC latency & extra dependency |
| 8 | Weather / METAR Oracle (Clean-Room vs `PolyWeather`) | `PolyWeather` is `AGPL-3.0` (forbidden to copy) | **MISSING** — PolyKit had zero physical weather oracle despite Polymarket running 10–20 daily airport temperature events (`11` buckets each, resolving every 24–48h) | `NEW` | **CLEAN-ROOM MIT BUILD (`poly-weather-oracle.ts`)** using `aviationweather.gov` METAR + `api.open-meteo.com` multi-model ensemble |
| 9 | Multi-Agent Debate (`TauricResearch/TradingAgents`) | Full multi-agent orchestration framework (`Apache-2.0`, TS) | `poly-devil-review.ts` isolated adversarial reviewer | `EXISTS` (can strengthen) | **IMPROVE** — add Bull/Bear debate directive to `DEVIL_SYSTEM_PROMPT` and `Calibration:` guard line to `buildDevilEvidence()` without framework bloat |
| 10 | Awesome list (`aarora4`) | Curated markdown links | `POLYMARKET_UPSTREAM_WATCHLIST` | `EXISTS` | **REFERENCE ONLY** |

---

## 3. Challenge Matrix & Risk Score

| # | Decision | Source's Way | Local Way | Hybrid / Clean-Room Choice | Risk | Choice |
|---|---|---|---|---|---|---|
| 1 | Weather / METAR Data | `PolyWeather` (`AGPL-3.0` Python) | None | Clean-Room TS client reading `aviationweather.gov` ICAO METAR + `Open-Meteo` (`gfs_seamless`, `ecmwf_ifs025`, `icon_seamless`) directly from `(ICAO)` in Gamma event descriptions | Low | **Clean-Room MIT** |
| 2 | Longshot Calibration | Offline 36GB DuckDB scan (`Jon-Becker`) | No taker longshot penalty | Deterministic `poly-longshot-guard.ts` penalizing unverified Taker `YES < 0.25` & preferring passive Maker Ambush / high-prob `NO` | Low | **Port (Idiomatic TS)** |
| 3 | Agent Debate | Heavy multi-agent runtime (`TradingAgents`) | Compact isolated `poly-devil-review.ts` | Keep isolated Qwen4 Devil subagent; inject structured Bull/Bear + calibration check in prompt/evidence | Low | **Improve Local** |
| 4 | Execution Safety | Several repos enable direct live wallet signing | `#POLY-G10.5` `LIVE_TRADING_ENABLED=false` + VN Decree 284 compliance guard | Keep strict fail-closed paper/research-only boundary | Low | **Local** |

**Overall Risk Score:** **Low (`0` critical risks)** — zero new npm dependencies, zero copyleft contamination, isolated inside `src/desk/paper-recorder/` and `src/desk/cli/`.

---

## 4. Expected Alpha & Verification Path

1. **Daily Resolution Velocity:** Daily airport temperature markets resolve in `24–48h` (vs weeks/months on macro/politics), accelerating accumulation toward `npm run poly:proof`'s `150`-resolved-trade OOS threshold.
2. **Physical Edge + Bias Elimination:** Combining deterministic routine-METAR observed-max elimination (`P(YES) = 0` once airport already exceeded bucket ceiling) with remaining-day hourly ensemble CDF (`Y = max(obsMax, T_rem)`) and Jon-Becker's favorite-longshot guard directly targets both low sample velocity and the `-$42.24` retail longshot loss cluster (`96.9%` of v3/v4 closed loss) observed on Orca.
3. **Truth Gate Preserved:** Neither upgrade relaxes `npm run poly:proof` (`150` resolved OOS, `30d` L2, `95% CI > 0`, `Combined PnL > 0`) or `LIVE_TRADING_ENABLED=false`.
