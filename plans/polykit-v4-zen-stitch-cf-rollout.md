# PolyKit v4 — Zen Design OS V2.1.0 + Google Stitch → Cloudflare Pages Rollout Plan

> **Stitch Project:** `projects/1136017227565801179` (`PolyKit v4 — Bloomberg Terminal Zen V2.1`)
> **Design System Asset:** `assets/3235548871028245564` (**100% Material Design 3** Dark Fidelity, Seed `#FF9E00`)
> **Design DNA & Tokens:** `dashboard/DESIGN.md` + `dashboard/src/styles/md3-terminal-tokens.css` (`--md-sys-color-*`, `--md-sys-typescale-*`, `--md-sys-shape-corner-*`, `Material Symbols Outlined`, 8dp grid)
> **Contract Lock:** `dashboard/ROUTE_SCREEN_MAP.json` (validated via `~/.claude/zen-design-os/validators/zen-contract-validate`)
> **Target CF Pages:** `algo-trader-dashboard` (`dashboard/wrangler.toml`, D1 `STATS_DB` = `algo-trader-prod`, KV `CACHE`)

## 1. Kiến trúc 6 màn hình Stitch (1:1 với Route & D1 Contract)

| Screen | Stitch Screen ID | Route (`dashboard/src/App.tsx`) | React Target File | Data Contract (CF Pages Functions / D1) |
|---|---|---|---|---|
| **S01** | `f02aa3be75334876b190cc17d450bd3a` | `/` · `/manifesto` | `dashboard/src/pages/landing.tsx` | `GET /api/stats` (D1 `paper_trades_v3` read-only mirror) |
| **S02** | `a60bdaf7b8ca446ab33a24a58ffd84ed` | `/app` | `dashboard/src/pages/dashboard-page.tsx` | `GET /api/stats` + `poly-desk-cockpit-data.ts` schema |
| **S03** | `02f6e885ea514d30b3822d86b86748b0` | `/app/strategies` · `/app/neg-risk` | `dashboard/src/pages/marketplace-page.tsx` | `GET /api/beta/strategies` (`poly_strategies` 8-arm bandit) |
| **S04** | `4cf2d0b8aae6460cb252d38d81dced7e` | `/app/reporting` · `/app/backtests` | `dashboard/src/pages/reporting-page.tsx` | `GET /api/beta/ledger` (`paper_trades_v3` + Brier + OOS) |
| **S05** | `03e0dadef8c6467eaa213c199702d939` | `/app/subscriber/overview` | `dashboard/src/pages/subscriber-overview.tsx` | `GET /api/unified-fund` (PolyKit + HyperForest CEX/HL) |
| **S06** | `e653a9e7688e40e69bf3f4d9749a2de8` | `/app/risk-settings` | `dashboard/src/pages/risk-settings-page.tsx` | `GET /api/beta/risk-status` (`QWEN_KILL` + `poly-risk-guard`) |

## 2. Điều kiện kích hoạt Public Cloudflare Pages (Go-Live Checklist)

1. **Sổ lệnh đạt chuẩn OOS:** `paper_trades_v3` đạt `>= 30` lệnh đã chốt (`closed >= 30`), Brier Score `<= 0.18`, CLV trung bình dương (`> 0 bps`), Frozen OOS benchmark giữ `gates=PASS`.
2. **Đồng bộ D1 Mirror (`STATS_DB`):** Chạy job sync `data/paper-trades.db` → Cloudflare D1 `algo-trader-prod` (read-only snapshot, tuyệt đối không ghi ngược từ web về M1 Max).
3. **Chuyển đổi 6 màn hình Stitch sang React/Tailwind (Lossless Binding):**
   - Áp dụng shared shell `LayoutShell` (56px Left Rail + 44px Topbar `POLYKIT <GO>`) từ **S02**.
   - Gắn dữ liệu thật từ `/api/stats` & `/api/beta/*` vào 6 trang trên — **tuyệt đối không giữ số placeholder của Stitch**.
   - Bỏ `CoPilotChat` nổi ở góc màn hình trong `/app/*` để tuân thủ Zen Design OS V2.1 Negative Constraint.
4. **Kiểm định trước deploy:**
   - `pnpm --dir dashboard build` + `pnpm --dir dashboard test`
   - `~/.claude/zen-design-os/validators/zen-contract-validate dashboard/ROUTE_SCREEN_MAP.json` → `PASS`
   - Chạy **`/material-3 audit`** đạt `>= 90/100` (100% `--md-sys-*` tokens, zero hardcoded hex trong React components, đúng tonal pairing `on-*` trên container, `outline-variant` cho dividers).
   - Kiểm tra 5 Parity Gates (Structural, Visual, Functional, Authorization, Agent Semantic) + review độc lập.
5. **Lệnh Deploy Cloudflare Pages (chỉ chạy khi anh duyệt public):**
   ```bash
   cd /Users/macbook/algo-trader/dashboard
   pnpm run build
   npx wrangler pages deploy dist --project-name algo-trader-dashboard
   ```
