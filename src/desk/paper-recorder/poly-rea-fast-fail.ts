/**
 * poly-rea-fast-fail.ts — REA Fast-Fail Factory Core for PolyKit (Reverse-Engineered Alpha).
 *
 * Grounded in 2025-2026 empirical Polymarket public wallet forensics (`mo-money`, `RN1`, NegRisk audit):
 *   - Favorite-only hard floor (`>= 0.50`) for quant-math arms (`barrier-vol-quant`, `crypto-candle-favorite-maker`)
 *   - LLM Devil Gate bypass for pure quant-math arms (0ms deterministic pre-gate stays enforced)
 *   - Uncapped $1 Dual Shadow Book (Book A: Taker pure alpha vs Book B: Strict-Cross Maker adverse selection)
 *   - NegRisk `event_id` deduplication so sister-market conversions never inflate resolved counts
 *   - Single-Arm Go-Live Gate (cluster-robust t-stat >= 2.5, >= 80 unique events, CLV >= +100bps)
 */

export const FAVORITE_ONLY_MIN_ENTRY_PRICE = 0.50;

/** Quant-math directional arms locked strictly to >= 0.50 favorites (zero sub-0.50 longshots). */
export const FAVORITE_ONLY_QUANT_ARMS: ReadonlySet<string> = new Set([
  'barrier-vol-quant',
  'crypto-candle-favorite-maker',
  'sports-flb-passive-maker',
]);

/**
 * All pure quant-math & hard-oracle arms exempt from synchronous LLM Devil Gate.
 * Governed 100% by 0ms deterministic Binh Phap guards + <1ms SQLite uma_semantic_cache.
 */
export const QUANT_MATH_DEVIL_EXEMPT_ARMS: ReadonlySet<string> = new Set([
  'barrier-vol-quant',
  'crypto-candle-favorite-maker',
  'sports-flb-passive-maker',
  'negrisk-structural-arb',
  'cross-venue-price-transfer',
  'weather-metar',
]);

/** Uncapped $1 strict-cross REA shadow arms (bypass 40/4 shadow cap without starving standard shadow arms). */
export const UNCAPPED_REA_SHADOW_ARMS: ReadonlySet<string> = new Set([
  'crypto-candle-favorite-maker',
  'sports-flb-passive-maker',
  'sports-flb-taker-benchmark',
]);

/** Negative-CLV high-N maker arms paused by default; require explicit opt-in to dispatch. */
export const PAUSED_NEGATIVE_CLV_MAKER_ARMS: ReadonlySet<string> = new Set([
  'sports-flb-passive-maker',
  'crypto-candle-favorite-maker',
]);

/**
 * Check whether a strategy arm is enabled for dispatch.
 * Arms in `PAUSED_NEGATIVE_CLV_MAKER_ARMS` default to OFF unless explicitly opted in via
 * `enableResearchMakers: true` or `POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS=1` (or arm-specific env flag).
 */
export function isNegativeClvMakerArmEnabled(
  armName: string,
  opts?: { readonly enableResearchMakers?: boolean; readonly env?: NodeJS.ProcessEnv },
): boolean {
  const norm = String(armName || '').trim().toLowerCase();
  if (!PAUSED_NEGATIVE_CLV_MAKER_ARMS.has(norm)) return true;
  if (opts?.enableResearchMakers === true) return true;
  if (opts?.enableResearchMakers === false) return false;
  const env = opts?.env ?? process.env;
  if (env.POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS === '1' || env.POLYKIT_ENABLE_NEGATIVE_CLV_MAKERS === 'true') {
    return true;
  }
  if (norm === 'crypto-candle-favorite-maker' && env.POLYKIT_ENABLE_CRYPTO_CANDLE_BOT === 'true') {
    return true;
  }
  if (norm === 'sports-flb-passive-maker' && env.POLYKIT_ENABLE_SPORTS_FLB_BOT === 'true') {
    return true;
  }
  return false;
}

export const SPORTS_FLB_MIN_PRICE = 0.60;
export const SPORTS_FLB_MAX_PRICE = 0.80;
export const SPORTS_FLB_MIN_HOURS_PRE_MATCH = 0.5;

const SPORTS_FLB_INCLUDE_RE =
  /(?:^|\s)vs\.?(?:\s|$)|\b(win on|premier league|serie a|la liga|ligue 1|nba|nfl|nhl|mlb|ufc|fc|champions league)\b/i;
const SPORTS_PROP_CORE_RE = /\b(o\/u|over\/under|total goals|total points|handicap)\b/i;
const SPORTS_SPREAD_RE = /(?:^|\s)spread\s*:|\bspread\b\s*(?:\([+-]?\d+(?:\.\d+)?\)|[+-]\d+(?:\.\d+)?)/i;
const CRYPTO_CANDLE_RE = /(bitcoin|btc|ethereum|eth|solana|sol|xrp|doge).*(up or down)/i;
const GENERIC_UP_DOWN_RE = /\bup or down\b/i;
const COMMODITY_INTRADAY_NOISE_RE =
  /\b(natural gas|wti crude|crude oil|brent crude|gold|silver|copper|platinum|palladium)\b.*(?:\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*[-–]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|(?<!\$)\b(?:5|15)\s*m(?:in)?\b)/i;

/** Classifier for sports O/U, spread, and handicap prop markets (excluded from both Bot 5 FLB and Qwen GPU calibration). */
export function isSportsPropMarketQuestion(question: string): boolean {
  if (SPORTS_PROP_CORE_RE.test(question) || SPORTS_SPREAD_RE.test(question)) return true;
  return SPORTS_FLB_INCLUDE_RE.test(question) && /\bspread\b/i.test(question);
}

/** Shared classifier for pre-match sports moneyline / match-winner markets (Bot 5 RN1 FLB). */
export function isSportsFlbMarketQuestion(question: string): boolean {
  return SPORTS_FLB_INCLUDE_RE.test(question) && !isSportsPropMarketQuestion(question);
}

/** Shared classifier for 5m/15m/1h crypto Up/Down candle markets (Bot 4 mo-money). */
export function isCryptoCandleMarketQuestion(question: string): boolean {
  return CRYPTO_CANDLE_RE.test(question);
}

/**
 * Parse candle duration (300s / 900s / 3600s) from Polymarket "Up or Down" titles.
 * Handles both explicit time windows (`"11:35AM-11:40AM ET"` -> 300s, `"11:30AM-11:45AM"` -> 900s)
 * and shorthand labels (`"5m"`, `"15 min"`), defaulting to 3600s.
 */
export function parseCryptoCandleDurationSec(question: string): 300 | 900 | 3600 {
  const rangeMatch = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[-–]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(question);
  if (rangeMatch) {
    const toMins = (hStr: string, mStr: string | undefined, mer: string): number => {
      let h = Number.parseInt(hStr, 10) % 12;
      if (mer.toLowerCase() === 'pm') h += 12;
      return h * 60 + (mStr ? Number.parseInt(mStr, 10) : 0);
    };
    const endMer = rangeMatch[6];
    const startMer = rangeMatch[3] ?? endMer;
    const startMin = toMins(rangeMatch[1], rangeMatch[2], startMer);
    let endMin = toMins(rangeMatch[4], rangeMatch[5], endMer);
    if (endMin <= startMin) endMin += 24 * 60;
    const diffMin = endMin - startMin;
    if (diffMin <= 7) return 300;
    if (diffMin <= 20) return 900;
    return 3600;
  }
  const qLower = question.toLowerCase();
  if (/\b5\s*m(in)?\b/.test(qLower)) return 300;
  if (/\b15\s*m(in)?\b/.test(qLower)) return 900;
  return 3600;
}

/** True for any short-horizon Up/Down candle or intraday commodity noise market unsuitable for Qwen 4 calibration. */
export function isShortHorizonNoiseMarketQuestion(question: string): boolean {
  return GENERIC_UP_DOWN_RE.test(question) || COMMODITY_INTRADAY_NOISE_RE.test(question);
}

/** True for any market excluded from Qwen 4 GPU calibration (0ms REA arms, sports props, and short-horizon Up/Down candles). */
export function isQwenGpuExcludedMarketQuestion(question: string): boolean {
  return (
    isSportsFlbMarketQuestion(question) ||
    isCryptoCandleMarketQuestion(question) ||
    isSportsPropMarketQuestion(question) ||
    isShortHorizonNoiseMarketQuestion(question)
  );
}

/**
 * Resolve the winning binary side (`YES` | `NO`) from Polymarket CLOB `tokens[]`.
 * Priority: exact `YES`/`NO` outcome name match first (handles 1- or 2-element arrays);
 * fallback to positional `tokens[0] -> YES`, `tokens[1] -> NO` ONLY for strict 2-outcome
 * binary markets (e.g. `["Spurs", "Cavaliers"]` or `["Up", "Down"]`) with exactly 1 winner.
 * Fails closed (`null`) on 0 winners, 2+ winners, 3+ outcomes, or duplicate/empty labels.
 */
export function resolveBinaryClobOutcome(
  tokens?: ReadonlyArray<{ outcome: string; winner: boolean }>,
): 'YES' | 'NO' | null {
  if (!tokens || tokens.length === 0 || tokens.length > 2) return null;
  const winners = tokens.filter((t) => t.winner === true);
  if (winners.length !== 1) return null;
  const upper = String(winners[0].outcome ?? '').trim().toUpperCase();
  if (upper === 'YES' || upper === 'NO') return upper;
  if (tokens.length !== 2) return null;
  const o0 = String(tokens[0]?.outcome ?? '').trim().toLowerCase();
  const o1 = String(tokens[1]?.outcome ?? '').trim().toLowerCase();
  if (!o0 || !o1 || o0 === o1) return null;
  return tokens[0].winner === true ? 'YES' : 'NO';
}

/**
 * Resolve `[yesTokenId, noTokenId]` from Polymarket CLOB `tokens[]`.
 * Prefers exact `yes`/`no` outcome labels; falls back to positional `[0]/[1]`
 * for strict 2-outcome binary markets (team-vs-team sports, Up/Down crypto candles).
 */
export function resolveBinaryTokenIds(
  tokens?: ReadonlyArray<{ outcome: string; token_id: string }>,
): { yesTokenId: string; noTokenId: string } | null {
  if (!tokens || tokens.length !== 2) return null;
  const yExact = tokens.find((t) => String(t.outcome ?? '').trim().toLowerCase() === 'yes');
  const nExact = tokens.find((t) => String(t.outcome ?? '').trim().toLowerCase() === 'no');
  const yId = String(yExact?.token_id ?? '').trim();
  const nId = String(nExact?.token_id ?? '').trim();
  if (yId && nId && yId !== nId) {
    return { yesTokenId: yId, noTokenId: nId };
  }
  const t0 = String(tokens[0]?.token_id ?? '').trim();
  const t1 = String(tokens[1]?.token_id ?? '').trim();
  const o0 = String(tokens[0]?.outcome ?? '').trim().toLowerCase();
  const o1 = String(tokens[1]?.outcome ?? '').trim().toLowerCase();
  if (!t0 || !t1 || t0 === t1 || !o0 || !o1 || o0 === o1) return null;
  return { yesTokenId: t0, noTokenId: t1 };
}

export interface SportsFlbSignalInput {
  readonly hoursToExpiry: number;
  readonly side: 'YES' | 'NO';
  readonly bestBid: number;
  readonly bestAsk: number;
  readonly fairProbSide: number;
  readonly minEdge?: number;
}

export interface SportsFlbSignal {
  readonly enter: boolean;
  readonly limitPrice: number;
  readonly edgeBps: number;
  readonly reason: string;
}

/**
 * Reverse-engineered `RN1` sports favorite-longshot bias (FLB) passive maker rule:
 *   - Strictly pre-match (`hoursToExpiry >= 0.5h`) to avoid in-play goal/red-card adverse selection
 *   - Favorite sweet spot `$0.60 <= limitPrice <= $0.80` (verified OOS +35.99%, t=4.26, p=0.01)
 *   - Passive post-only limit strictly below `bestAsk` (>= 1 tick) so maker fee = 0%
 */
export function evaluateSportsFlbSignal(input: SportsFlbSignalInput): SportsFlbSignal {
  const minEdge =
    typeof input.minEdge === 'number' && Number.isFinite(input.minEdge) && input.minEdge >= 0
      ? input.minEdge
      : 0.03;
  if (!Number.isFinite(input.hoursToExpiry) || input.hoursToExpiry < SPORTS_FLB_MIN_HOURS_PRE_MATCH) {
    return { enter: false, limitPrice: 0, edgeBps: 0, reason: `in_play_or_imminent(${input.hoursToExpiry}h)` };
  }
  if (
    !Number.isFinite(input.bestBid) ||
    !Number.isFinite(input.bestAsk) ||
    !Number.isFinite(input.fairProbSide) ||
    input.bestBid <= 0 ||
    input.bestAsk >= 0.99 ||
    input.bestBid >= input.bestAsk
  ) {
    return { enter: false, limitPrice: 0, edgeBps: 0, reason: 'invalid_book' };
  }
  const limitPrice = Math.round(Math.max(input.bestBid, Math.min(input.bestAsk - 0.01, input.fairProbSide - minEdge)) * 100) / 100;
  if (limitPrice < SPORTS_FLB_MIN_PRICE || limitPrice > SPORTS_FLB_MAX_PRICE || limitPrice >= input.bestAsk) {
    return { enter: false, limitPrice, edgeBps: 0, reason: `outside_sports_flb_band(${limitPrice.toFixed(2)})` };
  }
  const edge = input.fairProbSide - limitPrice;
  const edgeBps = Math.round(edge * 10_000);
  if (!Number.isFinite(edge) || edge < minEdge - 1e-6) {
    return { enter: false, limitPrice, edgeBps, reason: `edge_below_floor(${edgeBps}bps)` };
  }
  return { enter: true, limitPrice, edgeBps, reason: 'rn1_sports_flb_pre_match_maker' };
}

export interface CryptoCandleFavoriteInput {
  readonly candleDurationSec: 300 | 900 | 3600;
  readonly remainingSec: number;
  readonly side: 'YES' | 'NO';
  readonly bestBid: number;
  readonly bestAsk: number;
  readonly fairProbSide: number;
  readonly minEdge?: number;
}

export interface CryptoCandleFavoriteSignal {
  readonly enter: boolean;
  readonly limitPrice: number;
  readonly edgeBps: number;
  readonly reason: string;
}

/**
 * Reverse-engineered `mo-money` passive maker favorite rule:
 *   - Only enter favorite side (`>= 0.50`), never sub-0.50 longshots
 *   - Prefer late window (last 2m of 5m, last 5m of 15m, last 15m of 1h) where ROI doubles
 *   - Post passive limit strictly below `bestAsk` (>= 1 tick) so maker fee = 0%
 */
export function evaluateCryptoCandleFavoriteSignal(input: CryptoCandleFavoriteInput): CryptoCandleFavoriteSignal {
  const lateWindowSec = input.candleDurationSec === 300 ? 120 : input.candleDurationSec === 900 ? 300 : 900;
  const minEdge = typeof input.minEdge === 'number' && Number.isFinite(input.minEdge) ? input.minEdge : 0.03;

  if (!Number.isFinite(input.remainingSec) || input.remainingSec <= 5 || input.remainingSec > lateWindowSec) {
    return { enter: false, limitPrice: 0, edgeBps: 0, reason: `outside_late_window(${input.remainingSec}s/${lateWindowSec}s)` };
  }
  if (
    !Number.isFinite(input.bestBid) ||
    !Number.isFinite(input.bestAsk) ||
    !Number.isFinite(input.fairProbSide) ||
    input.bestBid <= 0 ||
    input.bestAsk >= 0.99 ||
    input.bestBid >= input.bestAsk
  ) {
    return { enter: false, limitPrice: 0, edgeBps: 0, reason: 'invalid_book' };
  }
  const limitPrice = Math.round(Math.max(input.bestBid, Math.min(input.bestAsk - 0.01, input.fairProbSide - minEdge)) * 100) / 100;
  if (limitPrice < FAVORITE_ONLY_MIN_ENTRY_PRICE || limitPrice >= input.bestAsk) {
    return { enter: false, limitPrice, edgeBps: 0, reason: `below_favorite_floor_or_crossing(${limitPrice.toFixed(2)})` };
  }
  const edge = input.fairProbSide - limitPrice;
  const edgeBps = Math.round(edge * 10_000);
  if (!Number.isFinite(edge) || edge < minEdge - 1e-6) {
    return { enter: false, limitPrice, edgeBps, reason: `edge_below_floor(${edgeBps}bps)` };
  }
  return { enter: true, limitPrice, edgeBps, reason: 'mo_money_late_favorite_maker' };
}

export interface DualShadowFillInput {
  readonly limitPrice: number;
  readonly bestAsk: number;
  readonly takerFeeRate?: number;
  /** Lowest traded print price observed after quote placement; strict cross requires <= limitPrice - 0.01. */
  readonly minSubsequentTradePrice: number | null;
  readonly outcomeWon: boolean;
  readonly midAfter5m?: number | null;
  readonly midAfter30m?: number | null;
}

export interface DualShadowFillResult {
  readonly takerFillPrice: number;
  readonly takerPnlPerDollar: number;
  readonly makerStrictFilled: boolean;
  readonly makerPnlPerDollar: number;
  readonly markout5mBps: number | null;
  readonly markout30mBps: number | null;
}

/**
 * Uncapped $1 Dual Shadow Book:
 *   - Book A (Taker): 100% fill at `bestAsk * (1 + takerFeeRate)` to measure raw alpha without fill-rate noise.
 *   - Book B (Strict-Cross Maker): fills ONLY when subsequent trade print strictly crosses `limitPrice - 0.01`
 *     to prevent optimistic queue-touch bias and measure real adverse-selection markout.
 */
export function evaluateDualShadowFill(input: DualShadowFillInput): DualShadowFillResult {
  const fee = typeof input.takerFeeRate === 'number' && Number.isFinite(input.takerFeeRate) ? Math.max(0, input.takerFeeRate) : 0.01;
  const takerFillPrice = Math.min(0.999, input.bestAsk * (1 + fee));
  const takerPnlPerDollar = Number(((input.outcomeWon ? 1 / takerFillPrice - 1 : -1)).toFixed(4));

  const makerStrictFilled =
    typeof input.minSubsequentTradePrice === 'number' &&
    Number.isFinite(input.minSubsequentTradePrice) &&
    input.minSubsequentTradePrice <= input.limitPrice - 0.01 + 1e-9;

  const makerPnlPerDollar = makerStrictFilled
    ? Number((input.outcomeWon ? 1 / input.limitPrice - 1 : -1).toFixed(4))
    : 0;

  const markout5mBps =
    makerStrictFilled && typeof input.midAfter5m === 'number' && Number.isFinite(input.midAfter5m)
      ? Math.round((input.midAfter5m - input.limitPrice) * 10_000)
      : null;
  const markout30mBps =
    makerStrictFilled && typeof input.midAfter30m === 'number' && Number.isFinite(input.midAfter30m)
      ? Math.round((input.midAfter30m - input.limitPrice) * 10_000)
      : null;

  return { takerFillPrice: Number(takerFillPrice.toFixed(4)), takerPnlPerDollar, makerStrictFilled, makerPnlPerDollar, markout5mBps, markout30mBps };
}

/**
 * Deduplicate NegRisk sister-market conversions by canonical `event_id` so multi-outcome
 * conversions count as 1 independent decision rather than inflating resolved market counts.
 */
export function normalizeEventDedupeKey(row: {
  readonly id: string;
  readonly market_id: string | null;
  readonly strategy: string | null;
  readonly resolution_source?: string | null;
}): string {
  const marketId = (row.market_id ?? '').trim().toLowerCase();
  const strat = (row.strategy ?? '').trim().toLowerCase();
  if (strat.includes('negrisk')) {
    const src = (row.resolution_source ?? '').trim().toLowerCase();
    const evMatch = /event:([a-z0-9._-]+)/i.exec(src);
    if (evMatch) return `negrisk:${evMatch[1]}`;
    const root = marketId.split(/[:#]/)[0];
    if (root) return `negrisk:${root}`;
  }
  return marketId || row.id;
}

export interface SingleArmShadowSample {
  readonly eventId: string;
  readonly dayKey: string;
  readonly pnlUsd: number;
  readonly stakeUsd: number;
  readonly clvBps: number;
  readonly makerQuoted: boolean;
  readonly makerStrictFilled: boolean;
  readonly markoutBps?: number | null;
}

export interface SingleArmGoLiveVerdict {
  readonly status: 'GO_MICRO_LIVE' | 'KILL_EARLY' | 'COLLECTING';
  readonly closedN: number;
  readonly uniqueEvents: number;
  readonly meanClvBps: number;
  readonly clusterTStat: number;
  readonly netRoiPct: number;
  readonly maxDdPct: number;
  readonly makerFillRate: number;
  readonly avgMarkoutBps: number | null;
  readonly failedChecks: string[];
}

export function evaluateSingleArmGoLiveGate(
  samples: readonly SingleArmShadowSample[],
  baseBankrollUsd = 1000,
): SingleArmGoLiveVerdict {
  const closedN = samples.length;
  const uniqueEvents = new Set(samples.map((s) => s.eventId)).size;
  const meanClvBps = closedN > 0 ? Number((samples.reduce((a, s) => a + s.clvBps, 0) / closedN).toFixed(1)) : 0;

  // Cluster-robust t-statistic grouped by dayKey to eliminate same-day BTC/ETH/SOL correlation inflation
  const byDay = new Map<string, number[]>();
  for (const s of samples) {
    const arr = byDay.get(s.dayKey) ?? [];
    arr.push(s.clvBps);
    byDay.set(s.dayKey, arr);
  }
  const dayMeans = [...byDay.values()].map((vals) => vals.reduce((a, b) => a + b, 0) / vals.length);
  let clusterTStat = 0;
  if (dayMeans.length >= 2) {
    const grand = dayMeans.reduce((a, b) => a + b, 0) / dayMeans.length;
    const variance = dayMeans.reduce((a, v) => a + (v - grand) ** 2, 0) / (dayMeans.length - 1);
    const se = Math.sqrt(variance / dayMeans.length);
    clusterTStat = se > 1e-9 ? Number((grand / se).toFixed(2)) : (grand > 0 ? 99 : 0);
  }

  const totalPnl = samples.reduce((a, s) => a + s.pnlUsd, 0);
  const totalStake = samples.reduce((a, s) => a + Math.max(0, s.stakeUsd), 0);
  const netRoiPct = totalStake > 0 ? Number(((totalPnl / totalStake) * 100).toFixed(2)) : 0;

  let eq = baseBankrollUsd;
  let peak = baseBankrollUsd;
  let maxDdPct = 0;
  for (const s of samples) {
    eq += s.pnlUsd;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;
  }
  maxDdPct = Number(maxDdPct.toFixed(2));

  const quoted = samples.filter((s) => s.makerQuoted);
  const filled = quoted.filter((s) => s.makerStrictFilled);
  const makerFillRate = quoted.length > 0 ? Number((filled.length / quoted.length).toFixed(3)) : 1;
  const markouts = filled.map((s) => s.markoutBps).filter((m): m is number => typeof m === 'number' && Number.isFinite(m));
  const avgMarkoutBps = markouts.length > 0 ? Number((markouts.reduce((a, b) => a + b, 0) / markouts.length).toFixed(1)) : null;

  const failedChecks: string[] = [];
  if (closedN < 150) failedChecks.push(`closedN=${closedN}<150`);
  if (uniqueEvents < 80) failedChecks.push(`uniqueEvents=${uniqueEvents}<80`);
  if (!(meanClvBps >= 100)) failedChecks.push(`meanClvBps=${meanClvBps}<100`);
  if (!(clusterTStat >= 2.5)) failedChecks.push(`clusterTStat=${clusterTStat}<2.5`);
  if (!(netRoiPct > 0)) failedChecks.push(`netRoiPct=${netRoiPct}<=0`);
  if (!(maxDdPct <= 12)) failedChecks.push(`maxDdPct=${maxDdPct}>12`);
  if (!(makerFillRate >= 0.15)) failedChecks.push(`makerFillRate=${makerFillRate}<0.15`);
  if (avgMarkoutBps !== null && !(avgMarkoutBps >= -20)) failedChecks.push(`avgMarkoutBps=${avgMarkoutBps}<-20`);

  const earlyKill =
    closedN >= 75 &&
    (!(meanClvBps >= 0) || !(makerFillRate >= 0.08) || (avgMarkoutBps !== null && !(avgMarkoutBps >= -50)));

  const status = failedChecks.length === 0 ? 'GO_MICRO_LIVE' : earlyKill ? 'KILL_EARLY' : 'COLLECTING';
  return { status, closedN, uniqueEvents, meanClvBps, clusterTStat, netRoiPct, maxDdPct, makerFillRate, avgMarkoutBps, failedChecks };
}
