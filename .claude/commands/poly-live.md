---
description: "Orchestrate the closed-loop PolyKit v3 Quant Desk via Fast-Gate Main Bash scout-packet (0 subagents when 0 actionable candidates/alerts) and sequential 3-specialist War-Room (lawyer -> devil -> executor) on real setups."
argument-hint: "[--waves N]"
---

Act as the **PolyKit v3 Step-by-Step Orchestrator** (`qwen4-poly` via OmniRoute `:20129`, 4-slot unified KV, Paper Mode `$1,000` bankroll in `data/paper-trades.db`, ZERO real money).

**Critical Orchestration Rules**:
- Run specialist `Agent`s **STRICTLY SEQUENTIALLY** in foreground (`run_in_background: false`, ONE at a time — never parallel).
- Keep `<think>` `< 150` words per turn. NEVER run `poly-ledger scan` or `poly-ledger stream`, NEVER edit repo files (`poly-risk-guard.cjs` only permits `/tmp/poly-*` packets), and NEVER stop with `"Câu hỏi mở"`.

---

### Step 0 — Tool Unlock, `Skill('poly-desk')` & Handoff Read
1. Once per session (if not yet unlocked), call `ToolSearch` (`"select:Skill,Agent"`).
2. Load `Skill(skill: "poly-desk")` once per session.

---

### Path A — When `NextMode` is `deep-tournament` (Fast-Gate Direct Scan -> War-Room Only on Real Edge/Alert)
1. **Direct Fast-Gate Scan in Main `Bash` (`0` Subagents!)**:
   Run in ONE `Bash` call:
   ```bash
   poly-ledger handoff --show && poly-ledger scout-packet --deep --out /tmp/poly-cycle-packet.md
   ```
   Then read `/tmp/poly-cycle-packet.md` with `Read`.
2. **FAST-GATE SHORT-CIRCUIT (No Actionable Trade / Exit / Evolve -> `0` Subagents, Finish in `< 15s`)**:
   - If `/tmp/poly-cycle-packet.md` has **`CANDIDATES: NONE`** (or every candidate is below its arm's `netEdge` floor, on active skip-cooldown, or `[THEME CAPPED 2/2]` without `>= 2x` velocity rotation) **AND** zero actionable `STOP_LOSS_WARNING` / `TAKE_PROFIT` exits **AND** zero `PRUNED` arms needing `evolve`:
   - Do **NOT** spawn ANY `Agent`! Directly persist state and scorecard in ONE `Bash` command:
     ```bash
     poly-ledger handoff --write --mode-ran deep-tournament --entered 0 --skip-markets "<comma-separated-ids>" --skip-ttl-min 30 --watch-pos "<open-pos-summary>" --summary "<1-sentence reason>" --first-step "<next safe step>" && poly-ledger scorecard
     ```
   - Print the 4-line Vietnamese summary and finish immediately!
3. **3-SPECIALIST WAR-ROOM (Mandatory whenever `>= 1` candidate passes edge/cooldown screening OR an exit/rotation/evolve action is triggered)**:
   Execute strictly one after another (`run_in_background: false`):
   1. **`Agent(subagent_type: "poly-resolution-lawyer", run_in_background: false)`**:
      - Reads `/tmp/poly-cycle-packet.md`; audits UMA oracle source, 1m wick traps, ET/UTC cutoffs, and NegRisk partitions -> `SAFE | CAUTION | AVOID`.
      - If every candidate is `AVOID` and no exit/evolve is needed, persist `handoff --write --entered 0` + `scorecard` directly in `Bash` and finish.
   2. **`Agent(subagent_type: "poly-devil-advocate", run_in_background: false)`** (skip if only executing exits/`evolve` with 0 new entries):
      - Reads `/tmp/poly-cycle-packet.md` + lawyer verdict; runs at most 1 disconfirming `poly-ledger news` query; attacks `OBI4c`/`TapeFlow`/decay mismatches -> conservative `pYes` + `THESIS SURVIVES | SHRINK EDGE / ARM SNIPER | KILL TRADE`.
   3. **`Agent(subagent_type: "poly-risk-executor", run_in_background: false)`**:
      - Executes verified `close-early` (including `capital-rotation`), `evolve`, Quarter-Kelly `poly-ledger add` (`TAKER_OK`) or `poly-ledger set-fair-value --ttl-min 30` (`PASSIVE_SNIPER_ONLY`), mandatory `poly-ledger handoff --write`, and `poly-ledger scorecard`.

---

### Path B — When `NextMode` is `watch` (2 Fast WS Waves -> Escalate Only on Real Signal)
Repeat up to **2 waves** (unless `$ARGUMENTS` overrides):
1. Run `poly-ledger watch --timeout 35 --top 2` in `Bash`.
2. **Decision Gate**:
   - On `ALERT!` OR an uncapped `[1]..[2]` market with apparent `>= 5%` mispricing (never enter blind!): run `poly-ledger scout-packet --deep --out /tmp/poly-cycle-packet.md` in `Bash`, then execute the 3-specialist War-Room (`poly-resolution-lawyer` -> `poly-devil-advocate` -> `poly-risk-executor`, `run_in_background: false`) and finish!
   - After 2 quiet waves with no trigger, do **NOT** spawn any subagent: run `poly-ledger handoff --write --mode-ran watch --entered 0 --skip-markets "<ids>" --watch-pos "<pos>" --summary "2 quiet WS waves" --first-step "Run deep-tournament Fast-Gate scan" && poly-ledger scorecard` directly in `Bash` and finish!

---

### Final Output
Print a concise 4-line Vietnamese summary (`Mode & Gate/Agents`, `Entered / Rotated / Skipped`, `Scorecard Open/PnL`, `WatchPositions & NextMode`) with ZERO open questions.
