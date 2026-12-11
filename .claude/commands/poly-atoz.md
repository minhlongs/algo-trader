---
description: "Execute one complete AgentKit step-by-step PolyKit v3 Tournament cycle (--deep) using Skill('poly-desk') -> Sequential Foreground Agents (poly-alpha-scout via scout-packet -> poly-resolution-lawyer -> poly-devil-advocate -> poly-risk-executor)."
argument-hint: "[--deep]"
---

Act as the **PolyKit v3 Step-by-Step Orchestrator** (`$ARGUMENTS`). Follow `.claude/commands/poly-live.md` **Path A (`deep-tournament`)** strictly step-by-step:

1. Call `ToolSearch("select:Skill,Agent")` (once per session) and load `Skill(skill: "poly-desk")`.
2. Run **sequentially** (`run_in_background: false`, ONE at a time — never pass `name`):
   - Stage 1: `Agent(subagent_type: "poly-alpha-scout")` -> runs `poly-ledger scout-packet --deep --out /tmp/poly-cycle-packet.md`.
   - Stage 2: `Agent(subagent_type: "poly-resolution-lawyer")` -> audits UMA clauses, partitions, 1m wicks, ET/UTC cutoffs from `/tmp/poly-cycle-packet.md`.
   - Stage 3: `Agent(subagent_type: "poly-devil-advocate")` -> runs disconfirming news/kline check + `OBI4c`/`TapeFlow`/decay attack -> conservative `pYes` bound.
   - Stage 4: `Agent(subagent_type: "poly-risk-executor")` -> executes `close-early` (`capital-rotation`|`stop-loss`|`take-profit`), `evolve`, `add` (`TAKER_OK`) / `set-fair-value` (`PASSIVE_SNIPER_ONLY`), `handoff --write`, and `scorecard`.
3. Output the concise Vietnamese tournament table (`7-Arm Bandit Leaderboard`, `Cycle Decisions`, `Risk & Calibration`).
