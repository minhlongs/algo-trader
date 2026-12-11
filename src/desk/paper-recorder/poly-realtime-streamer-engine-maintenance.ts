/**
 * Periodic maintenance layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds the maintenance cycle
 * (MTM flush, CLOB resolution settle, open-trade cache sync, tournament
 * re-evaluation) and the pruned-arm auto-mutation that asks the local LLM to
 * tighten a failing strategy arm's rule. Bodies verbatim from
 * poly-realtime-streamer-engine.ts.
 */
import { logger } from '../../shared/utils/logger';
import { resolveOpenPaperTrades } from './resolution-tracker';
import { evaluateStrategyTournament, evolveStrategyArm, type StrategyLeaderboardEntry } from './strategy-tournament';
import { StreamerBrain } from './poly-realtime-streamer-engine-brain';

export class StreamerMaintenance extends StreamerBrain {
  protected async periodicMaintenance(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    this.flushMtmSnapshot();
    const res = await resolveOpenPaperTrades(this.store, { now });
    if (res.resolved > 0) {
      logger.info(`[SETTLE] Resolved ${res.resolved} open position(s) via CLOB API`);
    }
    this.syncOpenTradesCache();
    const board = evaluateStrategyTournament(this.store, { now });
    await this.autoMutatePrunedArms(board, now);
    await this.refreshSigmaAndSpots();
    await this.refreshMarketUniverse(now);
  }

  private async autoMutatePrunedArms(board: StrategyLeaderboardEntry[], now: number): Promise<void> {
    for (const s of board) {
      const needsMutation =
        s.transition === 'PRUNED_NOW' ||
        (s.status === 'pruned' && s.generation === 1) ||
        (s.status === 'pruned' && s.shadowGenTrades >= 4 && (s.shadowGenAvgClvBps ?? 0) < 0);
      if (!needsMutation) continue;

      const sys = 'Tighten one numeric filter/threshold to fix the failing Polymarket strategy arm. Output JSON ONLY: {"hypothesis":"...","rule":"..."}';
      const usr = `Arm: ${s.name} gen=${s.generation}\nPrune reason: ${s.pruneReason ?? 'negative CLV'}\nCurrent rule: ${s.ruleDirective}`;
      try {
        const resp = await fetch(`${this.llmUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.llmModel,
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: usr },
            ],
            max_tokens: 350,
            temperature: 0.2,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!resp.ok) continue;
        const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const txt = (d.choices?.[0]?.message?.content ?? '').trim();
        const st = txt.indexOf('{');
        const en = txt.lastIndexOf('}');
        if (st === -1 || en <= st) continue;
        const parsed = JSON.parse(txt.slice(st, en + 1)) as { hypothesis?: string; rule?: string };
        if (
          typeof parsed.hypothesis === 'string' &&
          parsed.hypothesis.trim().length >= 10 &&
          typeof parsed.rule === 'string' &&
          parsed.rule.trim().length >= 15
        ) {
          const ev = evolveStrategyArm(this.store, {
            strategy: s.name,
            hypothesis: parsed.hypothesis,
            newRule: parsed.rule,
            now,
          });
          logger.info(`[EVOLVE] Mutated pruned arm ${ev.updated.name} -> gen=${ev.updated.generation}`);
        }
      } catch {
        // non-fatal; retry next maintenance cycle
      }
    }
  }
}