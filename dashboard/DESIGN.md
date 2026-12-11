# Design System — PolyKit v4 / CashClaw Bloomberg Terminal (Zen Design OS V2.1.0)

> Project ID: `polykit-v4` | Stitch Project: `projects/1136017227565801179`
> Visual DNA Source: Localhost Bloomberg Quant Mentor Cockpit (`http://127.0.0.1:4190`)
> Governance: Zen Design OS V2.1.0 (L0–L5) — High-Density Operational Terminal (`D2` / `D3` / `D4`)

## 1. Color Tokens (Dark Obsidian + Bloomberg Amber — Zero Pure `#FFF` on `#000`)
- `--bg-obsidian`: `#090C12` — primary canvas background (prevents halation)
- `--bg-panel`: `#111621` — primary surface / table / panel container
- `--bg-panel-elevated`: `#161C2A` — elevated inspector / pillar / hover surface
- `--border-hairline`: `#222C3F` — 1px structural hairline dividers (never nested thick borders)
- `--accent-amber`: `#FF9E00` — Bloomberg `<GO>` badge, primary section headers, active focus, warning/defensive posture
- `--semantic-profit`: `#00E676` — positive PnL, positive CLV (`+bps`), active strategy arm, healthy status
- `--semantic-loss`: `#FF3D57` — negative PnL, negative CLV, `AN_BINH` halt posture, P0/P1 exception, VETO glossary
- `--semantic-cyan`: `#00D4FF` — live SSE pulse, OOS sample progress, next safe step, secondary technical accent
- `--text-primary`: `#E6EDF7` — primary text (`>= 13.5:1` contrast on `#090C12`)
- `--text-muted`: `#8B9BB4` — secondary labels, timestamps, headers (`>= 5.8:1` WCAG AA contrast on `#111621`)

## 2. Typography Roles
- **Primary UI Sans:** `Inter` (`has_tnum=true`, `font-variant-numeric: tabular-nums`)
- **Technical Mono:** `JetBrains Mono` (slashed zero, `tabular-nums`, set 1px smaller than adjacent sans)
- **Page Title:** `20px/28px` SemiBold (600)
- **Section / Table Title:** `12px/18px` Bold uppercase (`letter-spacing: 0.08em`, Amber `#FF9E00`)
- **Compact Truth KPI:** `22px/28px` Bold `tabular-nums` (NEVER > 28px; zero oversized 48px vanity numbers)
- **Table Cells (D2/D3):** `13px/18px` (`D3`, 32px row) or `14px/20px` (`D2`, 40px row); numbers right-aligned with fixed decimals (`+$5.01`, `+210bps`, `0.420`)
- **Vietnamese Diacritic Safety:** `line-height >= 1.38` on all Vietnamese text (`ệ, ở, ữ, Ế` never clipped)

## 3. Density, Geometry & Motion
- **Corner Radius:** `4px` (`ROUND_FOUR`) crisp institutional edges (NEVER 28–48px expressive pill cards)
- **Shell Geometry:** Left compact nav rail (`56px` collapsed / `220px` expanded), Topbar (`44px` with `POLYKIT <GO>`, War Posture badge, `Cmd+K`, live SSE freshness), Primary data surface (`>= 65%` viewport), Right Contextual Inspector (`420–440px`)
- **Motion:** Productive transitions `<= 150ms` ease; zero decorative animations, zero wavy loaders
- **Data Truth & Provenance:** Always visually separate `SETTLED` (solid) vs `MTM / ESTIMATED` (dashed border + `Est.` badge); always combine Color + Text + Geometric Icon on status badges

## 4. Strict Negative Constraints
- NO landing-page hero bloat inside `/app/*` workspaces
- NO pie/donut charts or radial gauges (use inline SVG sparklines, 2D CLV heatmap bars, bullet gauges only)
- NO floating corner chatbot bubble covering data tables
- NO `Approve All` bulk button for HIGH/CRITICAL risk actions
- NO copying fonts/colors/shells from DuriOS, Sophia, or SaDecBloom
