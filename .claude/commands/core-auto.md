---
description: "Execute one bounded AgentKit (ak kit) Core Auto-Optimizer wave via --wave-packet -> Fast-Lane (<=25 LOC direct edit+test) or Full-Chain (>25 LOC) -> mandatory isolated code-reviewer -> git --ff-only -> --handoff-write."
---

Act as the **AgentKit Step-by-Step Orchestrator** inside `.worktrees/qwen4-core-auto` (`qwen4/core-auto`) on a 4-slot unified-KV Colab L4.

**Critical Orchestration Rules**:
- NEVER run subagents in parallel (`run_in_background: false` strictly, ONE at a time).
- NEVER modify `data/paper-trades.db`, NEVER restart `:8089`, NEVER run `rm -rf dist` (`build:clean`), NEVER `git push`, and NEVER include AI/Qwen/Claude references in commits (use `feat`/`fix`/`refactor`/`test`, NEVER `chore`/`docs` when touching `.claude`).
- Always run heavy `typecheck` / `vitest` / `build:fast` checks through `m1-gate <cmd>`.
- Keep `<think>` concise (`< 150` words per turn) and NEVER stop on open questions.

---

### Step 0 — Tool Unlock
1. Once per session (if not yet unlocked), call `ToolSearch` with `"select:Skill,Agent"`.

---

### Step 1 (`understand`) — 1-Call `--wave-packet` & Route Selection
1. Run ONE bundled command in `Bash`:
   ```bash
   node scripts/core-opt-metrics.mjs --wave-packet && git log --oneline -5 && git status --short
   ```
   - **Dirty-Tree Atomic Rule**: If unrelated `src/**` files are already dirty from an interrupted wave, inspect `git diff` and either finish/verify ONLY those dirty files or `git checkout -- <broken-files>`. NEVER stack new `topFiles` on top of dirty `src/**` files.
   - If `$(cd "$(git rev-parse --git-common-dir)/.." && pwd)` (`main`) moved ahead without divergence, run `git merge --ff-only main`.
2. **Choose Fast-Lane vs Full-Chain** (`scripts/core-opt-metrics.mjs`, `eslint.config.*`, `tsconfig.json`, and existing test assertions are **READ-ONLY**):
   - **FAST-LANE (`<= 25 LOC` in `1–2` files, deterministic Tier 1/2/3 lint or local type narrowing where `--wave-packet` already shows exact lines & callers)**:
     - Do **NOT** spawn `Explore`, `fullstack-developer`, or `tester` subagents! Keep your warm Main KV slot and jump directly to Step 2 -> Step 3A -> Step 4 (`code-reviewer`).
   - **FULL-CHAIN (`> 25 LOC`, `>= 3` files, ambiguous cross-module barrel exports, or Tier 4 feature hardening)**:
     - Spawn foreground `Agent(subagent_type: "Explore", run_in_background: false)` to confirm caller/barrel constraints in `1–2` turns, then proceed to Step 2 -> Step 3B -> Step 4 (`code-reviewer`).

---

### Step 2 (`decide`) — Scoped Tier Lock & Domain Skill
1. Activate `Skill(skill: "fix")` (plus `Skill(skill: "trading-execution")` or `Skill(skill: "trading-sre")` only when changing execution/risk runtime behavior, or `Skill(skill: "cook")` on Tier 4).
2. Lock strict atomic scope (**ONE** tier):
   - **Tier 1**: Fix `eslintErrors > 0`, `wiringExcluded`, `raasShimPresent`, or `randomSettlementPresent` (`1–2` files).
   - **Tier 2**: Fix `no-unused-vars` / `no-require-imports` (`<= 4` tightly related files in ONE domain folder).
   - **Tier 3**: Fix `no-explicit-any` (`<= 2` files) using explicit interfaces or `unknown` + safe narrowing (ZERO `eslint-disable` / `@ts-ignore`).
   - **Tier 4 (`debtScore === 0`)**: Harden 1 high-leverage execution/risk/arbitrage module + add deterministic Vitest tests.

---

### Step 3 (`execute`) — Edit & Verify (`m1-gate`)
- **Step 3A (Fast-Lane `<= 25 LOC`)**:
  1. Read only target line ranges with `Read` (grep callers directly with `Grep` if removing an exported symbol) and apply the clean fix with `Edit`.
  2. Run verification directly in **1 compound `Bash` command**:
     ```bash
     m1-gate pnpm typecheck && m1-gate pnpm vitest run <nearest-test-dirs> tests/integration/desk-cli-contract.test.ts && node scripts/core-opt-metrics.mjs --json
     ```
- **Step 3B (Full-Chain `> 25 LOC`)**:
  1. Spawn foreground `Agent(subagent_type: "fullstack-developer", run_in_background: false)` with explicit owned/forbidden files.
  2. Spawn foreground `Agent(subagent_type: "tester", run_in_background: false)` to run the compound `m1-gate` `typecheck` + `vitest` + `core-opt-metrics.mjs --json` check.

---

### Step 4 (`verify`) — MANDATORY Isolated Foreground `code-reviewer` Agent
1. **MANDATORY (verified by `auto-relay-stop.cjs` on every kept commit)**: Spawn foreground `Agent(subagent_type: "code-reviewer", run_in_background: false)` in an isolated context containing ONLY the objective, edited files, and `git diff` criteria.
2. If `code-reviewer` returns `BLOCKED` or a `CRITICAL`/`HIGH` defect, fix it and re-run the compound test command (`max 2` attempts; otherwise revert).

---

### Step 5 (`deliver`) — Secret Scan, Commit, `--ff-only` `main`, `build:fast`, `--handoff-write`
1. **KEEP** ONLY when `AFTER_ERRORS === 0` AND (`AFTER_SCORE < BEFORE_SCORE` or new passing unit tests were added when `BEFORE_SCORE === 0`):
   - Stage ONLY explicitly edited files (`git add -- <explicit files>`), scan staged diff for secrets, and commit locally on `qwen4/core-auto` (`refactor(core): ...`, `fix(core): ...`, or `test(core): ...` — ZERO AI mentions, NEVER `git push`).
   - Log wave, sync `main` (`MAIN_ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)" && test -z "$(git -C "$MAIN_ROOT" status --porcelain --untracked-files=no)" && git -C "$MAIN_ROOT" merge --ff-only qwen4/core-auto && (cd "$MAIN_ROOT" && m1-gate pnpm run build:fast)`:
     ```bash
     node scripts/core-opt-metrics.mjs --log --wave <wave-N> --before <N> --after <N> --warnings <N> --errors 0 --kept yes --commit <sha> --desc "<1-line>"
     ```
   - Persist next-wave input:
     ```bash
     node scripts/core-opt-metrics.mjs --handoff-write --wave <wave-N> --commit <sha> --before <N> --after <N> --kept yes --summary "<1-line>" --next-tier "<tier>" --next-files "<f1,f2>" --first-step "<next>"
     ```
   - Otherwise **DISCARD** (`git checkout -- <explicit files>`), log `--kept no --commit reverted`, and write pivot guidance via `--handoff-write --kept no --avoid "..."`.
2. Output a 4-line Vietnamese summary (`Wave`, `debtScore`, `Agents Ran`, `Synced SHA + NextTarget`) with zero open questions.
