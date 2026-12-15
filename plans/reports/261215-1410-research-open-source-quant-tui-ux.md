# Open-Source Quant & Financial TUI/UX Landscape (2025–2026)

- **Generated:** 2026-12-15 14:12 (Asia/Saigon)
- **Scope:** Open-source Quant / Crypto / Stock Trading TUIs & TUI frameworks suitable to adopt or port (`/ak-xia`) into QuantKit (`qk canvas`) on macOS Retina terminals (eliminating visual clutter and empty bottom void).

## Outcome (TL;DR)

Do **not** keep hand-rolling raw `key=value | key=value` monospace boxes. The 2025–2026 open-source Quant TUI ecosystem has already solved Bloomberg-grade multi-pane layouts, Braille sparklines, mirrored orderbook depth ladders, and zero-flicker rendering (`DEC 2026` synchronized output).

**Top 3 fastest paths to pull (`/ak-xia`):**
1. **Fastest in existing JS/TS stack (1–2 days):** Pull **`@oakoliver/ntcharts`** (TypeScript port of `NimbleMarkets/ntcharts` v2.9.0 — renders plain-string sparklines, heatmaps, Braille line/equity charts, bar charts directly into our existing `qk-tui` or Ink/OpenTUI) + steal the **2D Bento Multi-Pane + Card/Heatmap grid grammar** from **`makeev/alphai-tui`** and **`jules-verdez/quant-terminal` (`qterm`)**.
2. **Best Institutional Single-Binary RaaS Upgrade (3–5 days, doubles as IP protection for Mỹ Tho RaaS customer):** Ship a compiled arm64 **`Ratatui` (Rust)** or **`Bubble Tea v2 + Lip Gloss v2` (Go)** TUI binary (`qk-ui`) reading the exact same read-only JSON/JSONL snapshots (`quant-daemon.json`, `shadow_state.json`, `hf-shadow-records.jsonl`, `binh-phap-*.json`), modeled directly on **`makeev/alphai-tui`** (MIT), **`jules-verdez/quant-terminal`** (MIT), or **`stxkxs/mkt`** (MIT).
3. **Sub-cell JS/TS Desk Prototype:** **`voidfab/opentui-tape`** (OpenTUI + `Candle`, `Sparkline`, `DepthLadder`, `OrderBook`, `TradeTape`, `Heatmap`, `PerfHud`) — note it is currently `0.2.0-alpha` and targets Bun/Zig OpenTUI.

## 1. Top Open-Source Quant / Trading TUI Repositories

| Repo | Stack | License | Key Visual Patterns Worth Stealing (`/ak-xia`) |
|---|---|---|---|
| **[makeev/alphai-tui](https://github.com/makeev/alphai-tui)** | Rust · `ratatui` | MIT | Bloomberg-style 2-pane split + **Cards / Heatmap / Compare** summary grid that fills 100% of wide macOS screens; half-block candles + Braille MA overlays + volume bars. |
| **[jules-verdez/quant-terminal](https://github.com/jules-verdez/quant-terminal)** (`qterm`) | Rust · `ratatui` | MIT | True Quant terminal: Monitor / Portfolio / Backtest / Risk / Optimizer screens, Braille canvas, correlation heatmap, dark + amber institutional theme. |
| **[stxkxs/mkt](https://github.com/stxkxs/mkt)** | Go · Bubble Tea v2 + Lip Gloss v2 | MIT | Single binary, 9 tabs, **backfilled sparklines** on watchlist, volume profile gutter, sector heatmap, correlation matrix, 7 themes. |
| **[013Meta/hyperliquid-tui](https://github.com/013Meta/hyperliquid-tui)** | Rust · `ratatui` | MIT | Exact Hyperliquid desk layout: Top chart + Account Summary side-by-side, Orderbook depth below, Positions/Open Orders full-width footer. |
| **[thiras/clobster](https://github.com/thiras/clobster)** | Rust · `ratatui` | MIT | Polymarket CLOB TUI with Redux/Elm unidirectional state (`Events → Actions → Store → UI`). |
| **[voidfab/opentui-tape](https://github.com/voidfab/opentui-tape)** | TS/Bun · OpenTUI | MIT (alpha) | Sub-cell eighth-block `Candle`, `Sparkline`, `DepthLadder`, `OrderBook`, `TradeTape`, `Heatmap`, `PerfHud`. |
| **[oakoliver/ntcharts](https://github.com/oakoliver/ntcharts)** | TypeScript | MIT | Plain-string & TUI charts (`sparkline`, `barchart`, `heatmap`, `braille`, `timeserieslinechart`, `candlesticks`) — zero rewrite needed to embed in Node. |
| **[tarkah/tickrs](https://github.com/tarkah/tickrs)** (1.68k★) | Rust · `ratatui` | MIT | Battle-tested 1s realtime ticker + summary mode + line/candle/kagi charts. |
| **[achannarasappa/ticker](https://github.com/achannarasappa/ticker)** (6.28k★) | Go · Bubble Tea | GPLv3 (reference only — copyleft!) | Cleanest compact position/cost-basis/P&L summary card formatting. |
| **[Co-Messi/HyperData-Terminal](https://github.com/Co-Messi/HyperData-Terminal)** | Python · Rich | Apache-2.0 | Multi-exchange (Hyperliquid, Binance, Bybit, OKX) feed freshness badges (`LIVE`/`PARTIAL`/`STALE`/`DRIFT`) and CVD order-flow tables. |

## 2. Framework Trade-offs for QuantKit macOS + RaaS

| Criterion | Node + `@oakoliver/ntcharts` / Custom 24-bit ANSI | Rust (`ratatui` 0.30+) Sidecar Binary | Go (`Bubble Tea v2` + `Lip Gloss v2`) Sidecar Binary | Node `Ink` / Python `Textual` |
|---|---|---|---|---|
| **Speed to ship** | **Fastest (1–2 days)** | Medium (3–5 days) | Fast-Medium (2–4 days) | Medium |
| **Visual density & 2D Bento** | Good if rebuilt with 2D grid + Braille + Truecolor | **Best (native `Layout::horizontal/vertical`, `Canvas`, `Sparkline`, `Table`, `BarChart`)** | Very Good (`Lip Gloss` + `ntcharts`) | Ink weak on high-freq multi-pane; Textual heavy Python runtime |
| **macOS Flicker-Free 1s** | Needs `DEC 2026` (`\x1b[?2026h`..`\x1b[?2026l`) + diffing | **Native cell-buffer diffing (0 flicker)** | **Native v2 diff renderer + `DEC 2026`** | Ink re-renders full tree |
| **RaaS IP Protection (Mỹ Tho)** | JS source visible unless bundled/SEA | **Compiled arm64 Mach-O binary (notarizable)** | **Compiled arm64 binary** | Source exposed |

## 3. Why the Current Screenshot Looked Cluttered (Root Visual Diagnosis)

1. **Key=Value Concatenation Noise:** Lines like `N= 0 | B= n/a | CLV= n/a | CYC=12510 | RT= 5 | UW= 0.0% | DD=0.03%` force the eye to parse labels on every row instead of scanning aligned tabular columns with a muted header row.
2. **Vertical Void (70% empty space):** Stacking 1–2 line strips vertically leaves 45+ blank rows on a Retina macOS window. Every top open-source Quant TUI (`alphai-tui`, `qterm`, `hyperliquid-tui`, `mkt`) uses a **2-column or 3-column proportional Bento Grid** (e.g., 35% left KPI/Watchlist/Venue-Matrix + 65% right Live Braille Equity/Edge Chart + Bottom 2-column Positions Blotter | Live Execution Tape).
3. **No Visual Hierarchy (Flat 16-color ANSI):** Without 24-bit Truecolor muted borders (`#334155`), dimmed labels (`#94a3b8`), bright white KPI hero numbers, and semantic green/red depth bars, every character competes equally for attention.
4. **Missing Synchronized Output (`DEC 2026`):** Wrapping each frame in `\x1b[?2026h` ... `\x1b[?2026l` eliminates macOS Terminal/Ghostty/iTerm2 tearing on 1s updates.

## 4. Recommended Next Steps

1. **Wait for Kongming's architectural pick** between:
   - **Option 1 (Fastest — 1 PR):** Keep `qk` Node.js, adopt `DEC 2026` + Truecolor 24-bit Bloomberg Dark/Amber palette + true 2D Bento Grid (proportional 2-col × 2-row panes with **Braille sparklines**, **horizontal spread depth bars**, and **aligned columnar tables** inspired by `qterm` + `alphai-tui`), OR
   - **Option 2 (Institutional RaaS Gold Standard):** Fork/adapt `jules-verdez/quant-terminal` or `makeev/alphai-tui` (both MIT, Rust `ratatui`) into a lightweight read-only `qk-ui` arm64 binary reading our existing `~/.local/share/quantkit/` JSON/JSONL snapshots.
2. **Avoid GPLv3/AGPLv3 code copying:** Never copy code from `achannarasappa/ticker` (GPLv3) or `idrode/HyperT` (AGPLv3) into commercial RaaS — only reference MIT (`alphai-tui`, `qterm`, `mkt`, `hyperliquid-tui`, `clobster`, `tickrs`, `ntcharts`) or Apache-2.0 (`HyperData-Terminal`, `cointop`) repos.

## Unresolved Questions
- Does the user prefer **Option 1** (ship in ~1–2 hours in Node.js by porting `qterm`/`alphai-tui` 2D Bento + Braille Sparklines + Truecolor directly into `qk canvas`) or **Option 2** (build a dedicated Rust `ratatui` / Go `Bubble Tea v2` single binary `qk-ui` sidecar for maximum visual polish + Mỹ Tho RaaS binary packaging)?
