# Design System — PolyKit v4 / CashClaw (100% Material Design 3 + Zen Design OS V2.1.0)

> **Project ID:** `polykit-v4` | **Stitch Project:** `projects/1136017227565801179`
> **Design System Asset:** `assets/3235548871028245564` (100% Material Design 3 Dark Scheme, `FIDELITY` variant, seed `#FF9E00`)
> **Governance:** 100% Material Design 3 (`--md-sys-*` tokens, tonal surfaces, `Material Symbols Outlined`, 8dp grid) + Zen Design OS V2.1.0 (`D2/D3/D4` operational density & productive motion `<= 150ms`)

## 1. 100% Material Design 3 Color Roles (`--md-sys-color-*`)
All components MUST consume `var(--md-sys-color-*)` tokens (never raw hex values) and strictly obey tonal pairings (`on-*` on container):

| MD3 Role | Dark Token (`assets/3235548871028245564`) | Terminal Usage |
|---|---|---|
| `primary` / `on-primary` | `#ffc586` / `#482900` | High-emphasis accent text & active focus |
| `primary-container` / `on-primary-container` | `#ff9e00` / `#663c00` | `[POLYKIT <GO>]` pill, active nav rail indicator, HARVEST badge |
| `secondary` / `secondary-container` | `#a2e7ff` / `#00d2fd` | Live SSE pulse, OOS progress, MTM Est. cyan accent |
| `tertiary` / `tertiary-container` | `#1fee7d` / `#00cf6a` | Profit PnL, positive CLV (`+bps`), PASS/SETTLED badges |
| `error` / `error-container` | `#ffb4ab` / `#93000a` | Loss PnL, negative CLV, `QWEN_KILL`, P0/P1 VETO exceptions |
| `surface` / `on-surface` | `#10131a` / `#e1e2eb` | Default canvas background & primary text (zero pure `#FFF` on `#000`) |
| `surface-container-lowest` | `#0b0e14` | Top app bar, nav rail, chart canvas, sticky table headers |
| `surface-container-low` | `#191c22` | Primary cards, KPI truth strip, table containers |
| `surface-container` | `#1d2026` | Default elevated panel, hover row tint |
| `surface-container-high` | `#272a31` | Active tab chip, selected inspector row |
| `surface-container-highest` | `#32353c` | Highest tonal surface, badge fills |
| `on-surface-variant` | `#dac2ad` | Lower-emphasis labels, timestamps, table column headers |
| `outline` / `outline-variant` | `#a28d79` / `#544433` | `outline` for input borders; `outline-variant` for 1px hairline dividers |

## 2. Typography Scale (`--md-sys-typescale-*`)
- **Primary UI Sans:** `Inter` (`has_tnum=true`, `font-variant-numeric: tabular-nums`)
- **Technical Mono (`label`):** `JetBrains Mono` (`tabular-nums slashed-zero` for IDs, prices, CLV bps, W3C trace IDs)
- **Roles:** Title Large (`20px/28px`), Title Medium (`14–16px/22px`), Body Medium (`13–14px/20px`), Label Small/Medium (`10–12px/16px` mono)
- **Vietnamese Diacritic Safety:** `line-height >= 1.38` on all Vietnamese text

## 3. Shape, Elevation, Spacing & Motion (MD3 + Zen V2.1 Operational Override)
- **Shape Tokens (`--md-sys-shape-corner-*`):** `extra-small` (`4dp` — operational cards/tables/buttons in D2/D3 terminal), `small` (`8dp` — inputs/menus), `medium` (`12dp` — dialogs), `full` (`9999px` — status dots/badges). Per Zen Design OS V2.1, operational dashboards avoid 28–48dp expressive pill cards inside data tables.
- **Tonal Elevation:** Communicate depth via `surface-container-lowest` → `surface-container-highest` tonal steps (no drop shadows by default).
- **8dp Spacing System:** All margins, padding, and gaps derive from `4dp/8dp` multiples (`8px`, `12px`, `16px`, `24px`).
- **Icons:** 100% `Material Symbols Outlined` (`opsz 20`, `wght 400`, `FILL 1` on active rail item).
- **Motion:** Productive transitions `<= 150ms` using MD3 Standard easing `cubic-bezier(0.2, 0, 0, 1)`.

## 4. Strict Governance Constraints
- 100% Material Design 3 token architecture (zero MD2 `@material/mdc-*`, zero hardcoded colors in React components).
- Separate `ACTUAL_CASH_SETTLED` (solid border) from `ESTIMATED / MTM` (dashed border + `Est.` chip).
- NO pie/donut charts, NO floating chatbot bubble, NO `Approve All` bulk button for HIGH/CRITICAL risk actions.
