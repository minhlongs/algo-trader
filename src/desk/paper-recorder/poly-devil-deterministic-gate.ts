import type { MarketInspectionReport } from './poly-desk-inspector';
import { computeReferenceMid, evaluateLongshotCalibrationGuard } from './poly-longshot-guard';

export interface DeterministicDevilDecision {
  readonly verdict: 'KILL' | 'CAUTION';
  readonly adjPYes: number;
  readonly reason: string;
  readonly hardVeto: boolean;
}

export interface DevilEndpointConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly model: string;
  readonly route: 'cross-model' | 'local-metal';
}

function clampProb(value: number): number {
  return Number.isFinite(value) ? Math.min(0.99, Math.max(0.01, Math.round(value * 10000) / 10000)) : 0.5;
}

/**
 * Desk 4 Deterministic-First Pre-Gate (0ms, 0 LLM calls).
 * Runs BEFORE any LLM Devil call on BOTH `subagent` and `inline` arms so quantitative traps
 * (UMA HIGH risk, retail YES longshot <0.25 failing Jon-Becker calibration, thin book < sizeUsd,
 * or strong opposing OBI + tape) are blocked deterministically instead of rubber-stamped.
 */
export function evaluateDeterministicDevilGate(
  report: MarketInspectionReport,
  side: 'YES' | 'NO',
  priorProbYes: number,
  sizeUsd: number,
): DeterministicDevilDecision | null {
  const cleanPrior = clampProb(priorProbYes);
  const sideBook = side === 'YES' ? report.yes : report.no;
  // EVERGREEN-INVARIANT: sanitize non-finite entryPx — fall through the ?? chain on non-finite
  // values so a corrupted effectiveCostWithFee doesn't mask valid vwapPrice/bestAsk fallbacks.
  const entryPx = [sideBook.effectiveCostWithFee, sideBook.vwapPrice, sideBook.bestAsk]
    .find((v): v is number => v != null && Number.isFinite(v)) ?? null;

  // 1. Hard Veto: UMA HIGH resolution ambiguity
  if (report.uma.riskLevel === 'HIGH') {
    const flags = report.uma.flags.map((f) => f.code).slice(0, 3).join(',') || 'high-uma';
    return {
      verdict: 'KILL',
      adjPYes: cleanPrior,
      reason: `deterministic-veto: UMA HIGH risk (${flags})`.slice(0, 220),
      hardVeto: true,
    };
  }

  // 2. Hard Veto: Jon-Becker Empirical Longshot / Negative-Edge Calibration Guard
  let makerOnlyDecision: DeterministicDevilDecision | null = null;
  if (entryPx !== null && entryPx !== undefined && entryPx > 0 && entryPx < 1) {
    const winProb = side === 'YES' ? cleanPrior : 1 - cleanPrior;
    const referenceMid = computeReferenceMid(sideBook.bestBid, sideBook.bestAsk);
    const guard = evaluateLongshotCalibrationGuard({
      side,
      entryPrice: entryPx,
      rawNetEdge: winProb - entryPx,
      executionStyle: 'TAKER',
      referenceMid,
    });
    if (!guard.allowTaker || guard.action === 'BLOCK_TAKER_LONGSHOT' || guard.action === 'SKIP_NEGATIVE_EDGE') {
      const haircut = guard.haircutBps / 10_000;
      const adjPYes = side === 'YES' ? clampProb(cleanPrior - haircut) : clampProb(cleanPrior + haircut);
      // P0-2: When entryPx < 0.25 has positive adjusted edge, block Taker (`add`) via
      // MAKER_ONLY tag in `poly-risk-guard.cjs` while allowing passive Maker (`ambush`)
      // instead of deadlocking both paths with a hard KILL. Deferred until after Step 3
      // so thin-book KILL still takes precedence, and `hardVeto: true` so subagent arm
      // cannot overwrite and drop the `MAKER_ONLY` tag.
      const isMakerOnlyEligible =
        (guard.action === 'PASSIVE_MAKER_ONLY' || guard.action === 'BLOCK_TAKER_LONGSHOT') &&
        guard.adjustedNetEdge > 0;
      if (isMakerOnlyEligible) {
        makerOnlyDecision = {
          verdict: 'CAUTION',
          adjPYes,
          reason: `deterministic-caution: MAKER_ONLY (${guard.action}: ${guard.reason})`.slice(0, 220),
          hardVeto: true,
        };
      } else {
        const invHint =
          side === 'NO' && cleanPrior > 0.8 && entryPx > 0.5
            ? ` — did you pass pNo=${cleanPrior.toFixed(2)} instead of --prob <pYes=${(1 - cleanPrior).toFixed(2)}>?`
            : '';
        return {
          verdict: 'KILL',
          adjPYes,
          reason: `deterministic-veto: ${guard.action} (${guard.reason})${invHint}`.slice(0, 220),
          hardVeto: true,
        };
      }
    }
  }

  // 3. Hard Veto: Thin orderbook (cannot safely absorb target size within 4c)
  // EVERGREEN-INVARIANT: sanitize non-finite depthWithin4cUsd — NaN < reqSize is false (fail-open)
  const reqSizeRaw = Number(sizeUsd || report.targetSizeUsd || 25);
  const reqSize = Math.max(1, Number.isFinite(reqSizeRaw) ? reqSizeRaw : 25);
  const depthD4c = Number.isFinite(sideBook.depthWithin4cUsd) ? sideBook.depthWithin4cUsd : 0;
  if (!sideBook.sufficientDepth || depthD4c < reqSize) {
    return {
      verdict: 'KILL',
      adjPYes: cleanPrior,
      reason: `deterministic-veto: thin book d4c=$${depthD4c.toFixed(0)} < $${reqSize.toFixed(0)}`.slice(0, 220),
      hardVeto: true,
    };
  }

  if (makerOnlyDecision) {
    return makerOnlyDecision;
  }

  // 4. Deterministic CAUTION: Strong opposing orderbook imbalance + opposing live tape flow
  const opposingObi = sideBook.obi4c !== null && sideBook.obi4c !== undefined && sideBook.obi4c <= -0.35;
  const opposingTape =
    Boolean(report.tape) &&
    report.tape!.dominantSide !== side &&
    Math.abs(report.tape!.tapeImbalance) >= 0.4;
  if (opposingObi && opposingTape) {
    return {
      verdict: 'CAUTION',
      adjPYes: cleanPrior,
      reason: `deterministic-caution: opposing OBI=${sideBook.obi4c?.toFixed(2)} & tape=${report.tape!.dominantSide} (${report.tape!.tapeImbalance.toFixed(2)})`.slice(0, 220),
      hardVeto: false,
    };
  }

  return null;
}

/**
 * Opt-in Cross-Model Investment Committee router for Desk 4.
 * When `POLYKIT_DEVIL_CROSS_MODEL_URL` + `POLYKIT_DEVIL_CROSS_MODEL` are configured AND
 * `sizeUsd >= POLYKIT_DEVIL_CROSS_MODEL_MIN_USD` (default $30), routes isolated Devil review
 * to a non-Qwen4 model family (e.g., via OmniRoute `:20129`) to break same-model echo chamber.
 * Otherwise defaults 100% offline to Local Metal `:8091`.
 */
export function resolveDevilModelEndpoint(
  opts: { baseUrl?: string; apiToken?: string; model?: string; sizeUsd?: number },
  env: NodeJS.ProcessEnv = process.env,
): DevilEndpointConfig {
  const crossUrl = String(env.POLYKIT_DEVIL_CROSS_MODEL_URL || '').trim();
  const crossModel = String(env.POLYKIT_DEVIL_CROSS_MODEL || '').trim();
  const minUsdRaw = Number(env.POLYKIT_DEVIL_CROSS_MODEL_MIN_USD ?? 30);
  const minUsd = Number.isFinite(minUsdRaw) && minUsdRaw >= 0 ? minUsdRaw : 30;
  const sizeUsd = Number(opts.sizeUsd ?? 25);

  if (!opts.baseUrl && !opts.model && crossUrl && crossModel && sizeUsd >= minUsd) {
    return {
      baseUrl: crossUrl.replace(/\/+$/, ''),
      token: String(opts.apiToken || env.POLYKIT_DEVIL_CROSS_MODEL_TOKEN || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim(),
      model: crossModel,
      route: 'cross-model',
    };
  }

  return {
    baseUrl: (opts.baseUrl || env.POLYKIT_DEVIL_BASE_URL || env.ANTHROPIC_BASE_URL || 'http://127.0.0.1:8091').replace(/\/+$/, ''),
    token: String(opts.apiToken || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim(),
    model: opts.model || env.ANTHROPIC_MODEL || 'Qwen4-35B-A3B',
    route: 'local-metal',
  };
}
