/**
 * Qwen 4 brain layer of the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Holds the continuous
 * 1-slot brain loop, live market calibration (inspect + news + fair-value
 * upsert + P0 stop re-audit + immediate entry), the LLM JSON query helper
 * with thinking-mode fallback, and the breaking-news delta poller. Bodies
 * verbatim from poly-realtime-streamer-engine.ts.
 */
import { logger } from '../../shared/utils/logger';
import { inspectMarketLive } from './poly-desk-inspector';
import { isQwenGpuExcludedMarketQuestion } from './poly-rea-fast-fail';
import { fetchMarketNewsHeadlines, type NewsHeadline } from './qwen-batch-runner';
import { evaluateStrategyTournament } from './strategy-tournament';
import { round4 } from './poly-realtime-streamer-quant';
import { parseBrainVerdict } from './poly-realtime-streamer-engine-parse';
import type { BrainVerdict } from './poly-realtime-streamer-watch-types';
import type { FairValueRow } from './sqlite-paper-store';
import type { BrainTask, TrackedMarket } from './poly-realtime-streamer-types';
import { StreamerWs } from './poly-realtime-streamer-engine-ws';

/**
 * Fail-closed numeric sanitizers (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENGIN).
 * The live CLOB report (`report.yes/no.bestBid|bestAsk`) and the tracked-market
 * `lastMid` are externally sourced and can carry NaN/Infinity when a book price
 * is malformed. `round4` and `??` do NOT guard against NaN, so an unsanitized
 * value leaks into the persisted `fairValues.calibrated_mid` (REAL NOT NULL) and
 * — worse — into the thesis-broken re-audit comparison, where `pWin < NaN` is
 * always false and the early-exit silently never fires (fail-OPEN on a bleeding
 * position). These helpers mirror the `finiteOr`/`seqLabel` pattern locked in
 * poly-quant-mentor-explainer.ts: every consumed number is finite-checked.
 */
const finiteOr = (v: unknown, fb: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fb;

/** Finite-or-null: used where "no usable value" must short-circuit a comparison. */
const finiteOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const EXTERNAL_ANCHOR_ONLY_ARMS = new Set([
  'barrier-vol-quant',
  'cross-venue-price-transfer',
  'negrisk-structural-arb',
  'weather-metar',
]);
const FRESH_NEWS_MAX_AGE_MS = 6 * 3_600_000;

/**
 * Prevents Qwen4 LLM calibration from hallucinating external-anchor arms (which require
 * verified Kalshi/NegRisk/METAR feeds) or claiming `catalyst-news-lag` without fresh <6h news.
 */
export function sanitizeBrainStrategyArm(
  rawArm: string,
  headlines: readonly NewsHeadline[],
  nowMs: number,
): string {
  const norm = String(rawArm || '').trim().toLowerCase();
  if (EXTERNAL_ANCHOR_ONLY_ARMS.has(norm)) {
    return 'macro-consensus-arb';
  }
  if (norm === 'catalyst-news-lag') {
    const hasFreshNews = headlines.some((h) => {
      const ts = Date.parse(h.pubDate);
      return Number.isFinite(ts) && ts <= nowMs + 5 * 60_000 && nowMs - ts <= FRESH_NEWS_MAX_AGE_MS;
    });
    if (!hasFreshNews) return 'overreaction-fade';
  }
  return norm || 'overreaction-fade';
}

export class StreamerBrain extends StreamerWs {
  protected async runQwenBrainLoop(): Promise<void> {
    while (!this.stopped) {
      const task = this.brainQueue.shift();
      if (!task) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }

      const tm = this.marketsByCondition.get(task.conditionId);
      if (!tm) continue;

      try {
        await this.calibrateWithQwenBrain(tm, task);
      } catch (err) {
        logger.warn('[QWEN:ERR] Brain task failed', {
          conditionId: task.conditionId,
          err: (err as Error).message,
        });
      }

      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private async calibrateWithQwenBrain(tm: TrackedMarket, task: BrainTask): Promise<void> {
    const now = Date.now();
    // I-C: lastMid is externally sourced; coerce NaN/Infinity to the 0.5 prior
    // so the news-prompt yesPrice/noPrice never carry NaN into the LLM query.
    const midApprox = finiteOr(tm.lastMid, 0.5);
    const [inspectRes, newsRes] = await Promise.allSettled([
      inspectMarketLive(tm.conditionId, { sizeUsd: 40 }),
      this.disableNews
        ? Promise.resolve([] as NewsHeadline[])
        : fetchMarketNewsHeadlines(
            {
              conditionId: tm.conditionId,
              question: tm.question,
              description: tm.description,
              yesPrice: midApprox,
              noPrice: 1 - midApprox,
              volume24hr: tm.volume24hr,
              liquidity: tm.liquidity,
              endDateIso: tm.endDateIso,
            },
            now,
          ),
    ]);
    const report = inspectRes.status === 'fulfilled' ? inspectRes.value : null;
    const headlines = newsRes.status === 'fulfilled' ? newsRes.value : tm.headlines;
    if (!report) return;
    tm.headlines = headlines;

    const board = evaluateStrategyTournament(this.store, { now });
    const armSummary = board
      .map((s) => `${s.name} [${s.status.toUpperCase()} kelly=${s.kellyMultiplier.toFixed(2)}x]: ${s.ruleDirective}`)
      .join('\n');

    const yAsk = report.yes.vwapPrice ?? report.yes.bestAsk;
    const nAsk = report.no.vwapPrice ?? report.no.bestAsk;
    const newsLines =
      headlines.length > 0
        ? headlines.slice(0, 4).map((h) => `- [${h.source}] ${h.title}`).join('\n')
        : '- none in last 3d';

    const spotContext =
      this.spotPrices.BTC > 0
        ? `Live crypto spots: BTC=$${this.spotPrices.BTC} ETH=$${this.spotPrices.ETH} SOL=$${this.spotPrices.SOL}`
        : '';

    const systemPrompt = [
      'You are the continuous real-time Polymarket calibration brain (Paper Mode).',
      'Think concisely (<350 words) and respond ONLY with valid JSON:',
      '{"probability": <float 0.02..0.98>, "confidence": <float 0.0..1.0>, "strategyArm": "<one of the 4 LLM arm names>", "reasoning": "<catalyst + main risk in <=160 chars>"}',
      'Use strategyArm ONLY from: catalyst-news-lag (ONLY if fresh <6h breaking news), endgame-bond, overreaction-fade, macro-consensus-arb. NEVER output barrier-vol-quant, cross-venue-price-transfer, negrisk-structural-arb, or weather-metar.',
    ].join('\n');

    const userPrompt = [
      `Trigger: ${task.reason} | Theme: ${report.theme} | Expiry: ${report.endDateIso ?? '?'} (${report.hoursToExpiry ?? '?'}h left)`,
      `Question: ${report.question}`,
      `YES book: bid=${report.yes.bestBid ?? '-'} ask=${yAsk ?? '-'} effPrice=$${report.yes.effectiveCostWithFee ?? '-'} (slip=${report.yes.slippageBps}bps)`,
      `NO  book: bid=${report.no.bestBid ?? '-'} ask=${nAsk ?? '-'} effPrice=$${report.no.effectiveCostWithFee ?? '-'} (slip=${report.no.slippageBps}bps)`,
      `UMA Risk: ${report.uma.riskLevel} ${report.uma.flags.map((f) => f.code).join(',') || 'NONE'}`,
      spotContext,
      `Recent news:\n${newsLines}`,
      `Rules: ${report.description.replace(/\s+/g, ' ').trim().slice(0, 550)}`,
      `5 Strategy Arms:\n${armSummary}`,
    ]
      .filter(Boolean)
      .join('\n');

    const verdict = await this.queryQwenJson(systemPrompt, userPrompt);
    if (!verdict) return;

    const effectiveArm = sanitizeBrainStrategyArm(verdict.strategyArm, headlines, now);
    this.qwenCalibrationsCount++;
    // I-A: bestBid/bestAsk can be NaN from a malformed CLOB book. round4 does not
    // guard NaN, so finite-check both sides before averaging; fall back to a
    // finite lastMid (then 0.5) so calibrated_mid is ALWAYS finite.
    const yesBid = finiteOrNull(report.yes.bestBid);
    const yesAsk = finiteOrNull(report.yes.bestAsk);
    const midNow =
      yesBid !== null && yesAsk !== null
        ? round4((yesBid + yesAsk) / 2)
        : finiteOr(tm.lastMid, 0.5);

    const fvRow: FairValueRow = {
      condition_id: tm.conditionId,
      question: tm.question,
      yes_token_id: tm.yesTokenId,
      no_token_id: tm.noTokenId,
      fair_prob_yes: verdict.probability,
      confidence: verdict.confidence,
      strategy_arm: effectiveArm,
      theme: report.theme,
      thesis: verdict.reasoning,
      calibrated_mid: midNow,
      updated_at: now,
      expires_at: now + this.fairTtlMs,
    };
    try {
      this.store.upsertFairValue(fvRow);
    } catch (err) {
      if (this.stopped && err instanceof Error && /not open/i.test(err.message)) {
        return;
      }
      throw err;
    }
    this.fairValues.set(tm.conditionId.trim().toLowerCase(), fvRow);

    logger.info(
      `[QWEN:CAL] pYes=${verdict.probability.toFixed(3)} conf=${verdict.confidence.toFixed(2)} arm=${effectiveArm} mktMid=${midNow.toFixed(3)} (${task.reason}) | ${tm.question.slice(0, 58)}`,
    );

    // P0 Stop Re-Audit on bleeding open position
    // PM-LIVE-MUOCI: calibration-hold positions are exempt from thesis-broken-reaudit
    // exit. They are designed to "hold to binary settle" — the brain's live probability
    // verdict should not override the hold-to-settle strategy on moderate adverse moves.
    if (task.tradeId) {
      const openTrade = this.openTrades.get(task.tradeId);
      if (openTrade) {
        const isCalHold = String(openTrade.strategy || '').trim().toLowerCase() === 'calibration-hold';
        if (isCalHold || this.disableMtmStopLoss) {
          // PM-LIVE-MUOCI: explicit return to prevent fall-through to entry evaluation.
          // While the tick guards now prevent calibration-hold re-audit tasks from being
          // enqueued, this defensive return ensures that if such a task ever existed,
          // it would not trigger a second position on the same market. The active-mode
          // entry gate has a same-conditionId duplicate-open check, but shadow-mode
          // calibration-hold trades are not visible to it, so fall-through could open
          // a second active position on the same market.
          return;
        }
        const pWin = openTrade.side === 'YES' ? verdict.probability : 1 - verdict.probability;
        // I-B: liveBid can be NaN from a malformed book. `pWin < NaN` is always
        // false, which would silently skip the thesis-broken re-audit exit
        // (fail-OPEN). finiteOrNull coerces NaN to null so the guard below
        // short-circuits deterministically instead of leaking the comparison.
        const liveBid = finiteOrNull(openTrade.side === 'YES' ? report.yes.bestBid : report.no.bestBid);
        if (liveBid !== null && pWin < liveBid - 0.02) {
          await this.executeVerifiedEarlyExit(openTrade, tm, 'thesis-broken-reaudit', now);
          return;
        }
      }
    }

    // Attempt immediate L2 entry if live book clears edge right now
    await this.fireEntryFromBot(
      {
        conditionId: tm.conditionId,
        question: tm.question,
        description: tm.description,
        endDateIso: tm.endDateIso,
        yesTokenId: tm.yesTokenId,
        noTokenId: tm.noTokenId,
        pYes: verdict.probability,
        confidence: verdict.confidence,
        strategyArm: effectiveArm,
        thesis: verdict.reasoning,
        triggerSource: `qwen-${task.reason.split(' ')[0]}`,
      },
      now,
    );
  }

  private async queryQwenJson(systemPrompt: string, userPrompt: string): Promise<BrainVerdict | null> {
    const endpoint = `${this.llmUrl}/chat/completions`;
    const runCall = async (extra: Record<string, unknown>) => {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: this.llmHeaders(),
        body: JSON.stringify({
          model: this.llmModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.15,
          ...extra,
        }),
        signal: AbortSignal.timeout(70_000),
      });
      if (!resp.ok) return null;
      const d = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return parseBrainVerdict(d.choices?.[0]?.message?.content ?? '');
    };

    try {
      const primary = await runCall({ max_tokens: 1536 });
      if (primary) return primary;
      return await runCall({
        max_tokens: 400,
        temperature: 0.1,
        chat_template_kwargs: { enable_thinking: false },
      });
    } catch {
      return null;
    }
  }

  protected async pollBreakingNewsDeltas(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const topSlice = Array.from(this.marketsByCondition.values())
      .filter((m) => !isQwenGpuExcludedMarketQuestion(m.question))
      .sort((a, b) => b.volume24hr - a.volume24hr)
      .slice(0, 18);

    for (const tm of topSlice) {
      if (this.stopped) break;
      const headlines = await fetchMarketNewsHeadlines(
        {
          conditionId: tm.conditionId,
          question: tm.question,
          description: tm.description,
          yesPrice: finiteOr(tm.lastMid, 0.5),
          noPrice: 1 - finiteOr(tm.lastMid, 0.5),
          volume24hr: tm.volume24hr,
          liquidity: tm.liquidity,
          endDateIso: tm.endDateIso,
        },
        now,
      );
      if (headlines.length === 0) continue;

      let prevSeen = this.seenHeadlines.get(tm.conditionId);
      if (!prevSeen) {
        prevSeen = new Set(headlines.map((h) => h.title.toLowerCase()));
        this.seenHeadlines.set(tm.conditionId, prevSeen);
        tm.headlines = headlines;
        continue;
      }

      const fresh = headlines.filter((h) => !prevSeen!.has(h.title.toLowerCase()));
      if (fresh.length > 0) {
        for (const f of fresh) prevSeen.add(f.title.toLowerCase());
        tm.headlines = headlines;
        logger.info(`[NEWS:DELTA] ${fresh.length} new headline(s) for ${tm.question.slice(0, 50)} -> P2 Qwen`);
        this.enqueueBrainTask({
          conditionId: tm.conditionId,
          priority: 2,
          reason: `news-delta: ${fresh[0].title.slice(0, 40)}`,
          queuedAt: now,
        });
      }
    }
  }
}