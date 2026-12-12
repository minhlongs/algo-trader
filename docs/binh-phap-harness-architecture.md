# Binh Pháp Tôn Tử Agent Harness Architecture (PolyKit v4)

> Reference architecture contrasting a standard reactive agent harness with a deterministic-first, state-adaptive, adversarially-gated **Binh Pháp Tôn Tử** control plane.

## 1. Core Thesis

A standard agent harness is a **reactive execution loop** (`prompt -> LLM tool call -> static boundary guardrail -> retry`) optimizing for **task completion**.

A **Binh Pháp Harness** is a **deterministic-first, closed-loop control plane** optimizing for **survival-adjusted expected value**. The LLM is scoped to a bounded tactical officer; posture transitions, weapon selection, adversarial vetoes, risk ceilings, resource logistics, and strategy evolution live in **0-token deterministic code** and **mechanical PreToolUse hooks (`exit 2`)**.

> **Litmus test:** Strip every classical label (`TONG_CONG`, `TUYET_DIA`, `TU_GIAN`). If the state machines, math, and hooks still enforce the exact same invariants, it is real engineering. If the logic only exists as prose in a prompt, it is prompt theater.

## 2. Six Architectural Axes

| Axis | Standard Harness | Binh Pháp Harness (PolyKit v4) | Primary Code Anchors |
|---|---|---|---|
| **1. Pre-Battle Math (*Miếu Toán*)** | LLM reasons first; checks run at the edge | 0-token pre-computation (`WarPosture`, `Terrain`, `FiveSpies`, deterministic Devil Gate) + PreToolUse `exit 2` hooks | `src/desk/paper-recorder/poly-binh-phap-engine.ts`, `poly-devil-deterministic-gate.ts`, `scripts/polykit-metal/hooks/poly-risk-guard.cjs` |
| **2. Adaptive Posture (*Quân Hình*)** | Static risk thresholds | 4-state posture machine (`TONG_CONG` → `CHINH_CHIEN` → `PHONG_NGU` → `AN_BINH` + `$0 SHADOW_PROBE`). `TONG_CONG` requires proven calibration (`brierScore <= 0.18`, never cold-start `null`). | `poly-binh-phap-engine.ts`, `poly-binh-phap-tactics.ts` |
| **3. Terrain → Weapon (*Binh Thế*)** | Single execution path (direct action) | 5 terrains (`TUYET_DIA`..`TRANH_DIA`) mapped to 5 weapons (`BAT_CHIEN`, `PHUC_KICH_MAKER` w/ adverse auto-cancel, `KY_CHINH_BASKET` atomic 2-leg, `HOA_CONG_TAKER`, `SHADOW_PROBE`) + `DOI_QUAN` velocity swap + dynamic equity-scaled Quarter-Kelly (`resolveEffectiveBankrollUsd`) | `poly-binh-phap-tactics.ts`, `poly-binh-phap-ambush.ts`, `poly-binh-phap-basket.ts` |
| **4. Adversarial Independence (*Dụng Gián*)** | Same-context self-reflection (echo chamber) | 5-source intelligence + Anti-Decoy (`TU_GIAN`) + context-isolated / cross-model Devil Advocate + immutable benchmark/guard locks (`core-safety-guard.cjs`) | `poly-devil-review.ts`, `scripts/core-auto/hooks/core-safety-guard.cjs` |
| **5. Resource Logistics (*Tác Chiến*)** | Blind cron & infinite restart loops | 0-token supervisor preflight (`hw-brake`, `quiet-watch-bypass`, separate `heartbeatAtMs`) + watchdog hysteresis, exponential backoff, hourly restart budget (`DEGRADED_HALT` + 30m auto-probe) | `scripts/polykit-metal/poly-supervisor-preflight.mjs`, `desk-watchdog-core.mjs` |
| **6. Closed-Loop Evolution (*Binh Vô Thường Thế*)** | Static prompts, manual tuning | 9-arm Strategy Tournament with live MTM/CLV scoring, Beta-posterior mean Kelly weighting (`0.50x..1.35x`), automatic `PRUNE` (`0x` shadow-only) and generation-2 `RE-PROMOTE` (`0.6x`) | `src/desk/paper-recorder/strategy-tournament-tick.ts` |

## 3. When to Use vs. Avoid

- **High-ROI fit:** Irreversible or costly mistakes (trading, production infra, 24/7 autonomous agents); adversarial / non-stationary environments; objective quantitative feedback loops (PnL, CLV, Brier, frozen OOS); local/small models (`Qwen4-35B`) needing external mathematical discipline.
- **Over-engineering traps to avoid:**
  1. Short-lived human-in-the-loop tasks (CRUD, summarization, internal Q&A).
  2. Cosmetic Sun Tzu (classical slogans in prompts with no `exit 2` hooks or deterministic gates).
  3. Hardcoded static sizing or uncalibrated cold-start leverage (mitigated via `resolveEffectiveBankrollUsd` and strict `brierScore <= 0.18` gating for `TONG_CONG`).
  4. Analysis paralysis from stacking too many simultaneous gates until sample count stalls at zero.

## 4. Three Golden Principles

1. **Deterministic First, Hook-Enforced (*Phế Quyền Mềm*):** Every survival invariant belongs in 0-token code and mechanical `exit 2` hooks/DB constraints — never only in prompt prose.
2. **Separation of Powers (*Tách Biệt Quyền Lực*):** Proposer, context-isolated Devil Advocate, Risk Guard/Watchdog, and Frozen OOS Scorer must be four independent entities unable to modify one another's rules.
3. **Closed-Loop State & Ratchet (*Vòng Kín Có Ký Ức*):** Convert every action into measurable state (MTM, CLV, Brier, benchmark scores) that automatically scales risk posture and prunes/promotes strategies.
