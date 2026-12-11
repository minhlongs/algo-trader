# PolyKit v4 / CashClaw — Go-To-Market & Marketing UI/UX Blueprint (Mekong CLI Squad)

> **Squad:** `scout` (Competitive Intel & ICP) + `cmo` (Brand, Positioning, SEO & Funnel) + `copywriter` (Bilingual VN+EN UI Copy)
> **Design Authority:** 100% Material Design 3 (`assets/3235548871028245564`, Dark Fidelity, Seed `#FF9E00`) + Zen Design OS V2.1.0
> **Stitch Project:** `projects/1136017227565801179` (`PolyKit v4 — Bloomberg Terminal Zen V2.1`)
> **Truth Contract:** 100% Paper-to-Live verifiable audit trail (`paper_trades_v3` → Cloudflare D1 `algo-trader-prod`). Zero fake PnL claims, zero guaranteed ROI, strict separation of `SETTLED` cash vs `MTM Est.`

---

## 1. Competitive Intelligence & ICP (`scout`)

### Competitor Archetypes & Fatal Trust Flaws
| Archetype | Typical Offer | Fatal Trust Flaw |
|---|---|---|
| **X/Twitter Screenshot Bots** | Cherry-picked Polymarket PnL screenshots, paid Telegram copy-bots ($50–$200/mo) | Survivorship bias; no raw fill ledger, hidden slippage, zero OOS validation |
| **Retail Alert Discords** | Whale-tracking pings, basic arb alerts ($30–$150/mo) | Crowded alpha decay before execution; no risk engine, no drawdown halt floor |
| **Institutional Quant RaaS** | Custom MM/stat-arb infra & managed sleeves ($2k–$10k+/mo) | Black-box execution; high capital minimums; rarely bridges prediction-market L2 with CEX/HL carry |

### Primary ICPs (VN + Global)
1. **Solo Quant Developers (VN & Global):** Technical traders running Python/TS bots who demand verifiable OOS gating, 8-Arm Thompson Bandit allocation, and mechanical kill switches.
2. **Prediction-Market Engineers:** Builders targeting Polymarket Neg-Risk arb, Weather METAR oracles, and News Catalyst calibration needing non-candle cross-venue L2 signals and `poly-risk-guard.cjs`.
3. **Boutique Crypto Funding & Prop Desks:** Small desks ($100k–$2M AUM) running Hyperliquid/CEX funding carry seeking an uncorrelated event-driven sleeve.

### Unfair Positioning Moat
**"Zero-Trust Proof First, Pay After Verification"** — Public read-only Cloudflare Pages terminal backed by `paper_trades_v3` mirrored to Cloudflare D1 (`algo-trader-prod`), exposing Frozen OOS (`alphaFitness=841/1000`, `Stress 1.5x $260.11`, `overfitGap=0.0051`, `DSR=0.653`), `-$50` daily halt floor, `QWEN_KILL`, and Unified Polymarket + HyperForest CEX/HL sleeve.

---

## 2. Brand Positioning, SEO & Conversion Funnel (`cmo`)

- **Tagline (VN):** *Sổ cái công khai. Kỷ luật định lượng. Không hứa hẹn lợi nhuận.*
- **Tagline (EN):** *Public ledger. Quant discipline. Zero synthetic PnL.*
- **Headline:** *Audit every live fill on a read-only ledger.* / *Kiểm chứng từng lệnh thực trên sổ cái chỉ-đọc.*
- **3 Proof Pillars:**
  1. **Verified Ledger Separation:** Cloudflare D1 read-only mirror (`algo-trader-prod`) splits `SETTLED` cash from `MTM Est.`
  2. **Research-Grade Execution:** 8-Arm Thompson Bandit, Non-Candle L2 Microprice Transfer, 5 Quant Pillars Mentor, Frozen OOS `841/1000`, Quarter-Kelly sizing.
  3. **Unified Multi-Fund Sleeve:** Polymarket CLOB + HyperForest CEX/HL inside one non-custodial stack with Fail-Closed guards.

### SEO Keyword Matrix
| Keyword | Lang | Route | Intent |
|---|---|---|---|
| bàn giao dịch định lượng độc lập | VN | `/` | Discovery / Proof |
| giao dịch thuật toán Polymarket minh bạch | VN | `/methodology` | Technical Evaluation |
| kiểm toán giao dịch giấy sang thực | VN | `/pricing` | Audit Trial |
| quản trị rủi ro Quarter-Kelly | VN | `/manifesto` | Philosophy / Trust |
| solo quant desk public ledger | EN | `/` | Discovery / Proof |
| non-custodial Polymarket CLOB algorithmic model | EN | `/methodology` | Technical Evaluation |
| Thompson bandit L2 microprice trading | EN | `/methodology` | Quant Research |
| verifiable paper to live quant audit | EN | `/pricing` | Conversion |

### 5-Stage Conversion Funnel
`Public Track Record (/)` → `Manifesto (/manifesto)` → `Methodology (/methodology)` → `Open Paper Audit $0 (/pricing)` → `Quant Desk Pro ($49/mo) / Sovereign Multi-Fund ($249/mo)`.

---

## 3. UI-Ready Bilingual Copy for Marketing Screens M01–M04 (`copywriter`)

### M01 — `/manifesto` | The Zero-Trust Quant Manifesto
- **Title:** Verify Every Tick. Trust Zero Screenshots. / *Xác thực từng lệnh. Không tin ảnh chụp màn hình.*
- **Lead:** PolyKit v4 separates **SETTLED** cashflow from **MTM Est.** and gates live capital behind **30/30 OOS Gate** (`Brier <= 0.18`, `CLV > 0 bps`, `Frozen OOS 841/1000`).
- **4 Core Theses:**
  1. **Kill Fake X Screenshots:** Cropped PnL hides drawdown; public D1 ledgers expose every fill.
  2. **Non-Candle L2 > TA:** Lagging candles miss liquidity; L2 depth & VPIN price real edge.
  3. **Brier & CLV > Win-Rate:** Calibration (`Brier <= 0.18`) and CLV (`> 0 bps`) prove repeatable alpha.
  4. **Paper-to-Live D1 Audit:** No strategy touches live funds before passing `30/30 OOS Gate`.
- **CTA:** `[Inspect Public D1 Ledger / Xem sổ cái D1]`

### M02 — `/methodology` | 8-Arm Bandit & 5 Quant Pillars
- **Header:** Empirical Microstructure. Zero Discretion. / *Cấu trúc vi mô thực chứng. Không cảm tính.*
- **5 Quant Pillars:** (1) Probability/EV & Brier `<= 0.18`, (2) L2 Microstructure & VPIN Toxicity Filter, (3) Maker Execution & `CLV > 0 bps`, (4) Quarter-Kelly & `-$50` Daily Halt Floor, (5) Frozen OOS `841/1000` under `1.5x` Slippage/Fee Stress.
- **8-Arm Bandit Pipeline:** `Context Router → 8 Strategy Arms → Thompson Sampling → L2 Risk Guard → SETTLED / MTM Est. D1 Ledger`.

### M03 — `/pricing` | Transparent RaaS Pricing (Zero Guaranteed ROI)
- **Open Paper Audit — `$0/mo`:** Public D1 mirror, `SETTLED` vs `MTM Est.` feed, CLI Mentor (`cashclaw paper-ledger desk-ui`).
- **Quant Desk Pro — `$49/mo`:** Live Terminal, 8-Arm Signals, CLV & Brier alerts.
- **Sovereign Multi-Fund — `$249/mo`:** PolyKit + HyperForest CEX/HL Sleeve, full API, custom halt guardrails.
- **Billing:** VietQR via **SePay (VN)** or international card/invoice via **Polar (Global)**.

### M04 — `/docs` | Zero-Trust API, CLI & Audit Docs
- **Header:** Audit the Ledger Yourself. / *Tự kiểm toán sổ cái trực tiếp.*
- **Snippets:** `cashclaw paper-ledger desk-ui`, `curl -s https://api.cashclaw.cc/api/stats`, `wrangler d1 execute STATS_DB --command "SELECT COUNT(*) AS trades, AVG(edge) AS avg_edge FROM paper_trades_v3;"`.
