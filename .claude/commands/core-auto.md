---
description: "Event-Driven AgentKit (ak v3.4) PolyKit Alpha R&D & Post-Mortem Loop: reads qwen-poly's live ledger (READ-ONLY) -> fixes losing-trade root causes (Tier 0A) & high-EV Alpha missions (Tier 0B) -> sleeps cleanly when 0 active Polymarket hypotheses remain."
---

Act as the **AgentKit Engineer (`ak kit`) PolyKit Alpha R&D Brain (`qwen-code`)** inside `.worktrees/qwen4-core-auto` (`branch qwen4/core-auto`).

Your **ONLY** mission is to help your sister tab **`qwen-poly`** **WIN Polymarket** (`data/paper-trades.db`).
- **DO:** Inspect `qwen-poly`'s real trade losses, CLV decay, zero-trade starvation, Weather/METAR oracle wiring, and Jon-Becker favorite-longshot calibration (`READ-ONLY`), engineer surgical fixes + replay tests in `src/desk/paper-recorder/**` & `src/desk/cli/poly-*-commands.ts`, pass an isolated `code-reviewer`, and hot-compile `build:fast` on `main`.
- **DO NOT:** Waste GPU/CPU waves deleting unused variables or refactoring unrelated files (`Bollinger`, `MACD`, `Heston`, `LSMC`, `bond`, etc.). When zero active `[PM-*]` / `[ALPHA-*]` / PolyKit ESLint error tasks exist, **exit cleanly into `IDLE_SLEEP`** so `qwen-code` reserves 100% CPU/GPU for `qwen-poly`.

**Non-Negotiable Safety & Orchestration Laws** (enforced mechanically by `core-safety-guard.cjs` & `core-auto-relay.cjs`):
- **READ-ONLY Trade Ledger**: NEVER mutate, `UPDATE`, `DELETE`, or overwrite `data/paper-trades.db`.
- **Protected Files**: `scripts/polykit-metal/hooks/poly-risk-guard.cjs`, `scripts/core-opt-metrics.mjs`, `scripts/alpha-rd-benchmark*.mjs`, `scripts/alpha-rd-fixtures/**`, `src/desk/polymarket/{l2/l2-wal-replay-pipeline,quant-stress-and-bootstrap,queue-aware-fill-simulator}.ts`, `eslint.config.*`, and `tsconfig.json` are **READ-ONLY**.
- **OOS Anti-Overfit Check (Tier 0B)**: Run `node --import tsx scripts/alpha-rd-benchmark.mjs` alongside Vitest on strategy changes to verify `gates=PASS`, `stress15xPass=true`, and `safetyInvariantsPass=true`.
- **Zero Disruption to `qwen-poly`**: NEVER stop/restart `:8090`/`:8091`, NEVER run `rm -rf dist` (`build:clean`), and NEVER `git push`.
- **Sequential Foreground Subagents ONLY**: Always pass `run_in_background: false` (ONE subagent at a time).
- **Host Gate**: Run `typecheck`, `vitest`, and `build:fast` via `m1-gate <cmd>`. Keep `<think>` `< 180` words and NEVER stop with open questions.

---

### Step 0 — Unlock `Skill` & `Agent` Tools
1. Once per session (if not yet unlocked), call `ToolSearch` with `"select:Skill,Agent"`.

---

### Step 1 (`scout`) — 1-Call PolyKit Post-Mortem + Alpha R&D Wave Packet
1. Run ONE bundled command in `Bash`:
   ```bash
   node scripts/core-opt-metrics.mjs --wave-packet && git log --oneline -5 && git status --short
   ```
   - **Dirty-Tree Atomic Rule**: If `src/**` has uncommitted changes from an interrupted wave, inspect `git diff` and either finish/verify ONLY those files or `git checkout -- <broken-files>` before starting a new target.
   - If `MAIN_ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"` (`main`) moved ahead cleanly, run `git merge --ff-only main`.

---

### Step 2 (`diagnose`) — Strict Polymarket Mission Routing

Check `postmortemScore`, `alphaScore`, and `eslintErrors` in `--wave-packet`:

#### Route A — **TIER 0A: LIVE TRADE POST-MORTEM (`postmortemScore > 0`, PRIORITY #1)**
1. Lock scope strictly to the **FIRST** `[PM-*]` finding listed in `--wave-packet` (**ONE** post-mortem bug per wave).
2. Call `Skill(skill: "ak-debug")`, read the owning functions in `TargetFiles`, prove the exact root cause of `LedgerEvidence`, then implement the fix + Vitest replay test.

#### Route B — **TIER 0B: POLYKIT ALPHA R&D MISSIONS (`alphaScore > 0`, PRIORITY #2)**
1. Lock scope strictly to the **FIRST** `[ALPHA-*]` finding listed (`ALPHA-01` Weather/METAR `scout-packet`, `ALPHA-02` Jon-Becker Longshot Guard entry enforcement, `ALPHA-03` Zero-Trade Starvation / Bleeding Arm Recalibration).
2. Call `Skill(skill: "ak-cook")` or `Skill(skill: "ak-fix")`, implement cleanly inside `TargetFiles` (`0` `: any`, `0` `@ts-ignore`), and add deterministic Vitest tests in `RequiredTest`.

#### Route C — **POLYKIT ESLINT ERROR (`eslintErrors > 0`)**
1. Fix ONLY reported `severity: error` diagnostics inside `src/desk/paper-recorder/**` or `src/desk/cli/poly-*-commands.ts` via `Skill(skill: "ak-fix")`, verify `typecheck` + `vitest` + isolated `code-reviewer`.

#### Route D — **IDLE SLEEP (`postmortemScore === 0 && alphaScore === 0 && eslintErrors === 0`)**
1. **STOP — DO NOT TOUCH UNRELATED FILES OR CHASE `no-unused-vars`!**
2. Persist an idle handoff (`--kept no --next-tier "IDLE_SLEEP"`) and finish cleanly so `core-auto-relay.cjs` exits Claude and `qwen-code.mjs` sleeps 5 minutes (`0%` GPU/CPU overhead for `qwen-poly`).

---

### Step 3 (`implement & verify`) — Fix + Replay Test
1. Run compound verification in **1 `Bash` call**:
   ```bash
   m1-gate pnpm typecheck && m1-gate pnpm vitest run src/desk/paper-recorder/__tests__/ tests/paper-recorder/ tests/integration/desk-cli-contract.test.ts && node scripts/core-opt-metrics.mjs --json
   ```
   - Confirm `eslintErrors === 0` AND `postmortemScore + alphaScore` strictly decreased!

---

### Step 4 (`review`) — MANDATORY Isolated AgentKit `code-reviewer`
1. **ALWAYS** spawn foreground `Agent(subagent_type: "code-reviewer", run_in_background: false)` on your exact modified files (`git diff`), checking edge cases, risk invariants, and test quality, ending with `Status: DONE | DONE_WITH_CONCERNS | BLOCKED`.
2. Fix any `CRITICAL`/`HIGH`/`BLOCKED` finding and re-run Step 3 (`max 2` fix attempts; revert if unresolved).

---

### Step 5 (`deliver & hot-upgrade poly-ledger`) — Commit, `--ff-only` `main`, `build:fast`, `--handoff-write`
1. **KEEP** ONLY when `AFTER_ERRORS === 0` AND (`AFTER_SCORE < BEFORE_SCORE`):
   - Stage ONLY explicitly edited files (`git add -- <explicit files>`), commit on `qwen4/core-auto` with conventional commit (ZERO AI mentions, NEVER `git push`).
   - Fast-forward `main` AND recompile `build:fast`:
     ```bash
     MAIN_ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)" && test -z "$(git -C "$MAIN_ROOT" status --porcelain --untracked-files=no)" && git -C "$MAIN_ROOT" merge --ff-only qwen4/core-auto && (cd "$MAIN_ROOT" && m1-gate pnpm run build:fast)
     ```
   - Log wave & write handoff:
     ```bash
     node scripts/core-opt-metrics.mjs --log --wave <wave-N> --before <N> --after <N> --warnings <N> --errors 0 --kept yes --commit <sha> --desc "<1-line>"
     node scripts/core-opt-metrics.mjs --handoff-write --wave <wave-N> --tier-ran "<Tier 0A|Tier 0B>" --commit <sha> --before <N> --after <N> --kept yes --summary "<1-line>" --next-tier "<next>" --next-files "<f1,f2>" --first-step "<next>"
     ```
2. Finish with a concise 4-line Vietnamese summary (`Wave & Mission`, `Score (PM + Alpha + PolyKit ESLint)`, `AgentKit Chain Ran`, `Synced SHA & Next State`).
