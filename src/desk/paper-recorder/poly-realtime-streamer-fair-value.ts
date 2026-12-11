/**
 * Fair-value arming for the PolyKit real-time streamer family: `armMarketFairValue`
 * validates + persists a `poly_fair_values` row (PM-01 inversion and plausible-edge
 * guards included) so the sub-second WS sniper can execute when CLOB asks cross edge.
 * Extracted verbatim from poly-realtime-streamer.ts (EVERGREEN-MOD-POLY-REALTIME-STREAMER).
 */
import { inspectMarketLive, type InspectMarketOptions } from './poly-desk-inspector';
import { DEFAULT_STRATEGY_ARMS } from './strategy-tournament';
import type { FairValueRow, SqlitePaperStore } from './sqlite-paper-store';
import { round2, round4 } from './poly-realtime-streamer-quant';
import {
  MAX_PLAUSIBLE_RAW_EDGE,
  validateThesisSideConsistency,
} from './poly-realtime-streamer-risk-guards';
import { fetchClobMarketMeta } from './poly-realtime-streamer-ws';
import type { ArmFairValueInput } from './poly-realtime-streamer-watch-types';

/**
 * Calibrate and persist a fair-value target in `poly_fair_values` so the sub-second
 * WebSocket sniper (`ws-fair-sniper`) executes immediately when CLOB asks cross edge.
 */
export async function armMarketFairValue(
  store: SqlitePaperStore,
  input: ArmFairValueInput,
): Promise<FairValueRow> {
  const now = input.now ?? Date.now();
  const conditionId = input.conditionId.trim();
  if (!conditionId) {
    throw new Error('--market <conditionId> is required');
  }
  if (!Number.isFinite(input.pYes) || input.pYes <= 0.01 || input.pYes >= 0.99) {
    throw new Error(`--prob must be in (0.01, 0.99) (got ${input.pYes})`);
  }
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
    throw new Error(`--confidence must be in [0, 1] (got ${input.confidence})`);
  }
  const arm = input.strategyArm.trim().toLowerCase();
  const validArms = new Set(DEFAULT_STRATEGY_ARMS.map((a) => a.name));
  if (!validArms.has(arm)) {
    throw new Error(
      `--strategy must be one of: ${Array.from(validArms).join(', ')} (got "${input.strategyArm}")`,
    );
  }
  const thesis = input.thesis.trim();
  if (thesis.length < 10) {
    throw new Error('--thesis must be at least 10 characters');
  }
  const ttlMin = input.ttlMin ?? 30;
  if (!Number.isFinite(ttlMin) || ttlMin <= 0) {
    throw new Error(`--ttl-min must be positive (got ${ttlMin})`);
  }

  const inspectFn =
    input.inspectFn ?? ((cid: string, iOpts?: InspectMarketOptions) => inspectMarketLive(cid, iOpts));
  const clobFetcher = input.clobMarketFetcher ?? fetchClobMarketMeta;

  const [report, clobMeta] = await Promise.all([
    inspectFn(conditionId, { sizeUsd: 25, now }),
    clobFetcher(conditionId),
  ]);

  const tokens = clobMeta?.tokens ?? [];
  const yTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'yes')?.token_id ?? '';
  const nTok = tokens.find((t) => t.outcome.trim().toLowerCase() === 'no')?.token_id ?? '';
  if (!yTok || !nTok) {
    throw new Error(`Unable to resolve YES/NO CLOB token IDs for conditionId=${conditionId}`);
  }

  const mid =
    report.yes.bestBid !== null && report.yes.bestAsk !== null
      ? round4((report.yes.bestBid + report.yes.bestAsk) / 2)
      : report.yes.bestAsk ?? report.yes.bestBid ?? 0.5;

  // PM-01 guard: reject thesis/side probability inversions before arming the WS sniper.
  const yesAskForGuard = report.yes.bestAsk ?? null;
  const inversion = validateThesisSideConsistency(thesis, input.pYes, yesAskForGuard);
  if (inversion) {
    throw new Error(`set-fair-value rejected: ${inversion}`);
  }
  // PM-01 guard: reject implausible raw edge between pYes and live YES ask (>35%).
  if (yesAskForGuard !== null) {
    const rawEdge = input.pYes - yesAskForGuard;
    if (rawEdge > MAX_PLAUSIBLE_RAW_EDGE) {
      throw new Error(
        `set-fair-value rejected: rawEdge ${(rawEdge * 100).toFixed(1)}% > ${(MAX_PLAUSIBLE_RAW_EDGE * 100).toFixed(0)}% plausible cap (prob/side inversion suspected)`,
      );
    }
  }

  const row: FairValueRow = {
    condition_id: conditionId,
    question: report.question || clobMeta?.question || conditionId,
    yes_token_id: yTok,
    no_token_id: nTok,
    fair_prob_yes: round4(input.pYes),
    confidence: round2(input.confidence),
    strategy_arm: arm,
    theme: report.theme,
    thesis: thesis.slice(0, 300),
    calibrated_mid: mid,
    updated_at: now,
    expires_at: now + Math.round(ttlMin * 60_000),
  };

  store.upsertFairValue(row);
  return row;
}
