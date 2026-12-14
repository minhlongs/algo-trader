/**
 * poly-realtime-streamer-fair-value.invariant.test.ts — Invariant & Property Tests for
 * the fair-value arming entrypoint `armMarketFairValue`
 * (poly-realtime-streamer-fair-value.ts).
 *
 * EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-FAIR- (wave 200): hunt implicit
 * invariants & counterexamples.
 *
 * `armMarketFairValue` validates a CLI/deep-scan fair-value request, resolves the
 * live CLOB YES/NO token IDs, calibrates `calibrated_mid`, applies the two PM-01
 * guards (thesis/side inversion + plausible raw-edge cap) and persists one
 * `poly_fair_values` row that the sub-second WS sniper consumes. Its correctness
 * depends on GUARD ORDER, `??`-vs-`||` falsy semantics and exact boundary
 * arithmetic — a slip silently arms losing snipes (the PM-LIVE failure class).
 * The companion regression suite (poly-realtime-streamer.test.ts) locks the happy
 * path; THIS suite locks the implicit invariants and counterexamples:
 *
 *   FV1  conditionId is trimmed before validation AND before the fetchers; blank
 *        ('' / whitespace-only) rejects '--market <conditionId> is required'; the
 *        stored condition_id is the TRIMMED value.
 *   FV2  pYes validation is the OPEN interval (0.01, 0.99): endpoints reject,
 *        NaN/±Infinity reject, interior passes; stored fair_prob_yes = round4(pYes).
 *        Rounding is applied AFTER validation, so the stored value may land exactly
 *        on an excluded boundary (0.01004 -> 0.01) — documented, pinned.
 *   FV3  confidence validation is the CLOSED interval [0, 1]: 0 and 1 PASS;
 *        -epsilon/1+epsilon/NaN/±Infinity reject; stored confidence = round2.
 *        round2(0.999) -> 1.0 (stored on the boundary) — documented, pinned.
 *   FV4  strategyArm is normalized trim().toLowerCase() and must be one of
 *        DEFAULT_STRATEGY_ARMS; the stored strategy_arm is the NORMALIZED name.
 *   FV5  thesis is trimmed and must be >= 10 chars; the stored thesis is the
 *        trimmed value sliced to 300 chars.
 *   FV6  ttlMin uses `??` (NOT `||`): undefined falls back to 30, but 0/NaN/
 *        Infinity/negative REJECT (no silent fallback); expires_at =
 *        now + Math.round(ttlMin * 60_000) (fractional ttl works); updated_at = now.
 *   FV7  injected inspectFn/clobMarketFetcher are called with the TRIMMED cid;
 *        inspectFn receives exactly { sizeUsd: 25, now }; both run in Promise.all.
 *   FV8  YES/NO token resolution is trim+lowercase tolerant; a missing token,
 *        empty token_id, null meta or absent tokens array all throw
 *        'Unable to resolve YES/NO CLOB token IDs' and leave the store untouched.
 *   FV9  calibrated_mid: bid+ask both non-null -> round4((bid+ask)/2); else
 *        bestAsk ?? bestBid ?? 0.5 — `??` PRESERVES falsy 0 (ask=0 stays 0, it
 *        does not fall through to bid or the 0.5 default).
 *   FV10 PM-01 inversion guard (validateThesisSideConsistency) runs BEFORE the
 *        raw-edge cap; a null YES ask does NOT bypass it; pYes < 0.75 bypasses
 *        it. Thresholds are pinned ON the boundary (pYes 0.75 / ask 0.30 reject;
 *        0.749 passes). The trim-vs-raw thesis distinction is UNOBSERVABLE here
 *        (the guard is \b-anchored + lowercased — whitespace never changes its
 *        verdict), so FV10c locks padded-thesis rejection, not the trim.
 *   FV11 PM-01 raw-edge cap is STRICTLY > 0.35 (exactly 0.35 passes); negative
 *        edge passes; the cap is skipped entirely when bestAsk is null.
 *   FV12 question fallback is `report.question || clobMeta?.question || conditionId`
 *        (|| semantics: empty-string report.question falls through).
 *   FV13 validation-before-fetch purity: invalid input never calls a fetcher and
 *        never touches the store; a fetcher rejection propagates and leaves the
 *        store untouched. Guard order is pinned: conditionId -> pYes ->
 *        confidence -> arm -> thesis -> ttlMin.
 *   FV14 upsertFairValue is called exactly once with the SAME object that is
 *        returned; the row carries theme from the report and updated_at/expires_at
 *        from the injected clock.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { armMarketFairValue } from '../poly-realtime-streamer-fair-value';
import { DEFAULT_STRATEGY_ARMS } from '../strategy-tournament';
import type { ArmFairValueInput } from '../poly-realtime-streamer-watch-types';
import type {
  ClobMarketMeta,
  MarketInspectionReport,
  VwapSideSummary,
} from '../poly-desk-inspector-types';

/** Deterministic clock: 2026-12-12T09:00:00Z. */
const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);

/** Full VwapSideSummary with overridable book fields (type-complete). */
function side(over: Partial<VwapSideSummary> = {}): VwapSideSummary {
  return {
    bestBid: 0.48,
    bestAsk: 0.5,
    spread: 0.02,
    vwapPrice: 0.5,
    filledUsd: 25,
    filledShares: 50,
    unfilledUsd: 0,
    sufficientDepth: true,
    depthWithin4cUsd: 200,
    bidDepthWithin4cUsd: 100,
    obi4c: 0,
    microPrice: 0.49,
    microLeadBps: 0,
    executionRegime: 'TAKER_OK',
    slippageBps: 0,
    takerFeeRate: 0,
    effectiveCostWithFee: 0.5,
    minRequiredWinProb: 0.55,
    ...over,
  };
}

/** Full MarketInspectionReport with overridable fields (type-complete). */
function report(over: Partial<MarketInspectionReport> = {}): MarketInspectionReport {
  return {
    conditionId: '0xcond',
    question: 'Will the Fed hold rates at the December FOMC?',
    description: 'Official FOMC statement release.',
    endDateIso: new Date(T0 + 48 * 3_600_000).toISOString(),
    hoursToExpiry: 48,
    velocityDays: null,
    category: 'finance',
    theme: 'central-banks',
    targetSizeUsd: 25,
    yes: side(),
    no: side({ bestBid: 0.5, bestAsk: 0.52 }),
    uma: { riskLevel: 'LOW', flags: [], theme: 'central-banks' },
    tape: null,
    ...over,
  };
}

/** CLOB meta with resolvable YES/NO tokens (type-complete). */
function meta(over: Partial<ClobMarketMeta> = {}): ClobMarketMeta {
  return {
    condition_id: '0xcond',
    question: 'Will the Fed hold rates at the December FOMC?',
    tokens: [
      { token_id: 'tok-yes', outcome: 'Yes' },
      { token_id: 'tok-no', outcome: 'No' },
    ],
    ...over,
  };
}

/** Valid arm input with injectable fetchers; overridable per test. */
function armInput(over: Partial<ArmFairValueInput> = {}): ArmFairValueInput {
  return {
    conditionId: '0xcond',
    pYes: 0.62,
    confidence: 0.8,
    strategyArm: 'catalyst-news-lag',
    thesis: 'Market misprices hold odds after a dovish CPI print.',
    now: T0,
    inspectFn: async () => report(),
    clobMarketFetcher: async () => meta(),
    ...over,
  };
}

describe('poly-realtime-streamer-fair-value invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-FAIR-)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-fair-value-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ─── FV1: conditionId trim + blank rejection ────────────────────────────────

  it('FV1a: conditionId is trimmed before validation and before the fetchers; stored id is trimmed', async () => {
    const inspect = vi.fn(async () => report());
    const fetchMeta = vi.fn(async () => meta());
    const saved = await armMarketFairValue(store, armInput({ conditionId: '  0xcond  ', inspectFn: inspect, clobMarketFetcher: fetchMeta }));
    expect(saved.condition_id).toBe('0xcond');
    expect(inspect).toHaveBeenCalledWith('0xcond', { sizeUsd: 25, now: T0 });
    expect(fetchMeta).toHaveBeenCalledWith('0xcond');
    expect(store.getFairValue('0xcond')).not.toBeNull();
  });

  it('FV1b: blank conditionId (empty / whitespace-only) rejects and never fetches or stores', async () => {
    const inspect = vi.fn(async () => report());
    for (const cid of ['', '   ', '\t\n']) {
      await expect(armMarketFairValue(store, armInput({ conditionId: cid, inspectFn: inspect })))
        .rejects.toThrow('--market <conditionId> is required');
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(store.listFairValues()).toHaveLength(0);
  });

  // ─── FV2: pYes OPEN interval (0.01, 0.99) + round4 ─────────────────────────

  it('FV2a: pYes endpoints 0.01 and 0.99 reject (open interval); interior passes', async () => {
    await expect(armMarketFairValue(store, armInput({ pYes: 0.01 })))
      .rejects.toThrow('--prob must be in (0.01, 0.99) (got 0.01)');
    await expect(armMarketFairValue(store, armInput({ pYes: 0.99 })))
      .rejects.toThrow('--prob must be in (0.01, 0.99) (got 0.99)');
    const low = await armMarketFairValue(store, armInput({ pYes: 0.011 }));
    // pYes 0.989 needs a matching ask — against the default 0.5 ask the raw-edge
    // cap (0.489 > 0.35) would reject before the interval invariant is observable.
    const high = await armMarketFairValue(
      store,
      armInput({ pYes: 0.989, inspectFn: async () => report({ yes: side({ bestBid: 0.96, bestAsk: 0.97 }) }) }),
    );
    expect(low.fair_prob_yes).toBe(0.011);
    expect(high.fair_prob_yes).toBe(0.989);
  });

  it('FV2b: pYes NaN / ±Infinity reject', async () => {
    for (const p of [NaN, Infinity, -Infinity]) {
      await expect(armMarketFairValue(store, armInput({ pYes: p })))
        .rejects.toThrow('--prob must be in (0.01, 0.99)');
    }
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV2c: stored fair_prob_yes is round4(pYes); rounding-after-validation may land ON the excluded boundary (documented)', async () => {
    const saved = await armMarketFairValue(store, armInput({ pYes: 0.612345678 }));
    expect(saved.fair_prob_yes).toBe(0.6123);
    // 0.01004 passes the raw-input guard (> 0.01) but round4 -> exactly 0.01.
    const edge = await armMarketFairValue(store, armInput({ pYes: 0.01004 }));
    expect(edge.fair_prob_yes).toBe(0.01);
  });

  // ─── FV3: confidence CLOSED interval [0,1] + round2 ─────────────────────────

  it('FV3a: confidence 0 and 1 PASS (closed interval); stored value is round2', async () => {
    const zero = await armMarketFairValue(store, armInput({ confidence: 0 }));
    const one = await armMarketFairValue(store, armInput({ confidence: 1 }));
    expect(zero.confidence).toBe(0);
    expect(one.confidence).toBe(1);
    const rounded = await armMarketFairValue(store, armInput({ confidence: 0.856 }));
    expect(rounded.confidence).toBe(0.86);
  });

  it('FV3b: confidence outside [0,1] and non-finite reject', async () => {
    for (const c of [-0.001, 1.001, NaN, Infinity, -Infinity]) {
      await expect(armMarketFairValue(store, armInput({ confidence: c })))
        .rejects.toThrow('--confidence must be in [0, 1]');
    }
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV3c: round2(0.999) stores 1.0 — rounding-after-validation may land ON the boundary (documented)', async () => {
    const saved = await armMarketFairValue(store, armInput({ confidence: 0.999 }));
    expect(saved.confidence).toBe(1);
  });

  // ─── FV4: strategyArm normalization + membership ────────────────────────────

  it('FV4a: arm is trim().toLowerCase()-normalized; stored strategy_arm is the normalized name', async () => {
    const saved = await armMarketFairValue(store, armInput({ strategyArm: '  CATALYST-NEWS-LAG ' }));
    expect(saved.strategy_arm).toBe('catalyst-news-lag');
  });

  it('FV4b: unknown / empty arm rejects with the valid-arm list in the message', async () => {
    const msg = await armMarketFairValue(store, armInput({ strategyArm: 'nope' })).catch((e: Error) => e.message);
    expect(msg).toContain('--strategy must be one of:');
    for (const arm of DEFAULT_STRATEGY_ARMS) {
      expect(msg).toContain(arm.name);
    }
    expect(msg).toContain('(got "nope")');
    await expect(armMarketFairValue(store, armInput({ strategyArm: '   ' })))
      .rejects.toThrow('--strategy must be one of:');
  });

  // ─── FV5: thesis trim + >=10 chars + 300-char slice ─────────────────────────

  it('FV5a: thesis boundary is exactly 10 trimmed chars; 9 rejects', async () => {
    const ok = await armMarketFairValue(store, armInput({ thesis: '0123456789' }));
    expect(ok.thesis).toBe('0123456789');
    await expect(armMarketFairValue(store, armInput({ thesis: '012345678' })))
      .rejects.toThrow('--thesis must be at least 10 characters');
    await expect(armMarketFairValue(store, armInput({ thesis: '          ' })))
      .rejects.toThrow('--thesis must be at least 10 characters');
  });

  it('FV5b: stored thesis is the TRIMMED value sliced to 300 chars', async () => {
    const padded = await armMarketFairValue(store, armInput({ thesis: '  0123456789  ' }));
    expect(padded.thesis).toBe('0123456789');
    const long = 'x'.repeat(350);
    const sliced = await armMarketFairValue(store, armInput({ thesis: long }));
    expect(sliced.thesis).toBe('x'.repeat(300));
  });

  // ─── FV6: ttlMin ?? 30 (NOT ||), positivity, expires_at math ────────────────

  it('FV6a: undefined ttlMin falls back to 30; updated_at = injected now', async () => {
    const saved = await armMarketFairValue(store, armInput({ ttlMin: undefined }));
    expect(saved.updated_at).toBe(T0);
    expect(saved.expires_at).toBe(T0 + 30 * 60_000);
  });

  it('FV6b: ttlMin 0 / negative / NaN / Infinity REJECT — ?? does not fall back on falsy numbers', async () => {
    for (const t of [0, -5, NaN, Infinity]) {
      await expect(armMarketFairValue(store, armInput({ ttlMin: t })))
        .rejects.toThrow(`--ttl-min must be positive (got ${t})`);
    }
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV6c: fractional ttlMin arms with Math.round(ttlMin * 60_000) expiry', async () => {
    const half = await armMarketFairValue(store, armInput({ ttlMin: 0.5 }));
    expect(half.expires_at).toBe(T0 + 30_000);
    // 0.00001 min * 60_000 = 0.6 ms — Math.round -> 1, Math.trunc/ceil-no-round -> 0.
    // This is the ONLY fractional value whose product has a .5+ fraction, so it is
    // what actually discriminates round from trunc (0.333*60000 === 19980 exactly).
    const micro = await armMarketFairValue(store, armInput({ ttlMin: 0.00001 }));
    expect(micro.expires_at).toBe(T0 + 1);
  });

  // ─── FV7: fetcher call contract (trimmed cid, {sizeUsd:25, now}, Promise.all) ─

  it('FV7a: inspectFn receives exactly (trimmedCid, { sizeUsd: 25, now }); clobFetcher receives trimmed cid', async () => {
    const inspect = vi.fn(async () => report());
    const fetchMeta = vi.fn(async () => meta());
    await armMarketFairValue(store, armInput({ conditionId: ' 0xcond ', inspectFn: inspect, clobMarketFetcher: fetchMeta }));
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0]).toEqual(['0xcond', { sizeUsd: 25, now: T0 }]);
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(fetchMeta.mock.calls[0]).toEqual(['0xcond']);
  });

  it('FV7b: both fetchers are issued before either resolves (Promise.all, not sequential awaits)', async () => {
    let inspectResolved = false;
    let metaRanWhileInspectPending = false;
    const inspect = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10)); // slow resolver
      inspectResolved = true;
      return report();
    });
    const fetchMeta = vi.fn(async () => {
      // Under Promise.all, fetchMeta's synchronous prefix runs at ISSUE time — while
      // inspect is still mid-flight (inspectResolved===false). Under sequential awaits
      // (await inspectFn before calling clobFetcher), inspect would already be resolved.
      if (!inspectResolved) metaRanWhileInspectPending = true;
      return meta();
    });
    await armMarketFairValue(store, armInput({ inspectFn: inspect, clobMarketFetcher: fetchMeta }));
    expect(metaRanWhileInspectPending).toBe(true);
  });

  // ─── FV8: YES/NO token resolution tolerance + failure purity ────────────────

  it('FV8a: outcome matching is trim+lowercase tolerant ("YES", " No ")', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({
        clobMarketFetcher: async () =>
          meta({ tokens: [{ token_id: 'tok-y', outcome: ' YES ' }, { token_id: 'tok-n', outcome: 'No' }] }),
      }),
    );
    expect(saved.yes_token_id).toBe('tok-y');
    expect(saved.no_token_id).toBe('tok-n');
  });

  it('FV8b: missing NO token / empty token_id / null meta / absent tokens all throw and leave the store untouched', async () => {
    const cases: Array<ClobMarketMeta | null> = [
      meta({ tokens: [{ token_id: 'tok-y', outcome: 'Yes' }] }),
      meta({ tokens: [{ token_id: '', outcome: 'Yes' }, { token_id: 'tok-n', outcome: 'No' }] }),
      null,
      meta({ tokens: undefined }),
    ];
    for (const m of cases) {
      await expect(armMarketFairValue(store, armInput({ clobMarketFetcher: async () => m })))
        .rejects.toThrow('Unable to resolve YES/NO CLOB token IDs for conditionId=0xcond');
    }
    expect(store.listFairValues()).toHaveLength(0);
  });

  // ─── FV9: calibrated_mid math + ?? falsy survival ───────────────────────────

  it('FV9a: bid+ask both non-null -> round4((bid+ask)/2)', async () => {
    const saved = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: 0.48123, bestAsk: 0.50123 }) }) }));
    expect(saved.calibrated_mid).toBe(0.4912);
    const exact = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: 0.48, bestAsk: 0.5 }) }) }));
    expect(exact.calibrated_mid).toBe(0.49);
  });

  it('FV9b: one-sided books fall back bestAsk ?? bestBid; both null -> 0.5', async () => {
    const askOnly = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: 0.52 }) }) }));
    expect(askOnly.calibrated_mid).toBe(0.52);
    const bidOnly = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: 0.44, bestAsk: null }) }) }));
    expect(bidOnly.calibrated_mid).toBe(0.44);
    const none = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: null }) }) }));
    expect(none.calibrated_mid).toBe(0.5);
  });

  it('FV9c: ?? preserves falsy 0 — bestAsk=0 (bid null) stores mid 0, NOT the 0.5 default', async () => {
    // pYes 0.3 keeps rawEdge (0.3 - 0 = 0.3) under the PM-01 0.35 cap so the
    // zero-ask mid path is observable (a 0.62 pYes would be rejected by the cap).
    const zeroAsk = await armMarketFairValue(store, armInput({ pYes: 0.3, inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: 0 }) }) }));
    expect(zeroAsk.calibrated_mid).toBe(0);
    const zeroBid = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: 0, bestAsk: null }) }) }));
    expect(zeroBid.calibrated_mid).toBe(0);
    // M-5 discriminator: bestBid=0 with a NON-NULL ask — the `!== null` branch must
    // take the average path (round4((0+0.5)/2)=0.25); a truthiness mutant
    // (Boolean(bestBid) && Boolean(bestAsk)) would fall through to bestAsk=0.5.
    const zeroBidWithAsk = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ yes: side({ bestBid: 0, bestAsk: 0.5 }) }) }));
    expect(zeroBidWithAsk.calibrated_mid).toBe(0.25);
  });

  // ─── FV10: PM-01 inversion guard — order, trimmed thesis, null-ask bypass ───

  it('FV10a: no-side thesis with pYes>=0.75 and cheap YES ask rejects via the INVERSION message (guard runs before the raw-edge cap)', async () => {
    // rawEdge = 0.80 - 0.20 = 0.60 > 0.35 would ALSO reject, but the inversion
    // guard is checked first — the error must name the inversion, not the cap.
    await expect(
      armMarketFairValue(
        store,
        armInput({
          thesis: 'we have edge on NO side here, the book is wrong',
          pYes: 0.8,
          inspectFn: async () => report({ yes: side({ bestBid: 0.18, bestAsk: 0.2 }) }),
        }),
      ),
    ).rejects.toThrow(/thesis claims edge on NO side/);
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV10b: pYes < 0.75 bypasses the inversion guard (null-ask path, raw-edge cap inapplicable)', async () => {
    // With ask null the inversion guard still runs (yesAsk 'n/a') but the pYes<0.75
    // branch returns null first; the raw-edge cap is skipped for a null ask.
    const saved = await armMarketFairValue(
      store,
      armInput({
        thesis: 'we have edge on NO side here, the book is wrong',
        pYes: 0.7,
        inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: null }) }),
      }),
    );
    expect(saved.fair_prob_yes).toBe(0.7);
  });

  it('FV10c: a whitespace-padded no-side thesis still rejects (guard is \\b-anchored, trim-insensitive)', async () => {
    // NOTE: the trim-vs-raw distinction is UNOBSERVABLE through this entrypoint —
    // validateThesisSideConsistency lowercases and \\b-anchors, so leading/trailing
    // whitespace never changes its verdict. This test locks the padded-thesis
    // rejection + message, not the trim.
    await expect(
      armMarketFairValue(
        store,
        armInput({
          thesis: '   edge on no side   ',
          pYes: 0.8,
          inspectFn: async () => report({ yes: side({ bestBid: 0.18, bestAsk: 0.2 }) }),
        }),
      ),
    ).rejects.toThrow(/thesis claims edge on NO side/);
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV10f: inversion thresholds are pinned — pYes 0.75 (>= boundary) and YES ask 0.30 (<= boundary) REJECT via the inversion message', async () => {
    // pYes 0.75 sits exactly on the `pYes < 0.75` bypass boundary: it must NOT
    // bypass. ask 0.30 sits on the `yesAskPrice > 0.30` bypass boundary: it must
    // NOT bypass. Both rejections must name the INVERSION (guard runs before the
    // raw-edge cap, which would otherwise fire at rawEdge 0.45/0.50).
    await expect(
      armMarketFairValue(
        store,
        armInput({
          thesis: 'we have edge on NO side here, the book is wrong',
          pYes: 0.75,
          inspectFn: async () => report({ yes: side({ bestBid: 0.28, bestAsk: 0.3 }) }),
        }),
      ),
    ).rejects.toThrow(/thesis claims edge on NO side/);
    // pYes 0.79 (just under the 0.8 mutant threshold) with a NULL ask: the
    // inversion guard still fires — kills a `pYes < 0.75` -> `pYes < 0.8` mutant.
    await expect(
      armMarketFairValue(
        store,
        armInput({
          thesis: 'we have edge on NO side here, the book is wrong',
          pYes: 0.79,
          inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: null }) }),
        }),
      ),
    ).rejects.toThrow(/thesis claims edge on NO side/);
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV10g: pYes 0.749 (just under the 0.75 bypass boundary) PASSES with a null ask', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({
        thesis: 'we have edge on NO side here, the book is wrong',
        pYes: 0.749,
        inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: null }) }),
      }),
    );
    expect(saved.fair_prob_yes).toBe(0.749);
  });

  it('FV10d: a NULL YES ask does NOT bypass the inversion guard (pYes>=0.75 + no-side thesis rejects)', async () => {
    await expect(
      armMarketFairValue(
        store,
        armInput({
          thesis: 'value on the NO side is clear here',
          pYes: 0.8,
          inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: null }) }),
        }),
      ),
    ).rejects.toThrow(/thesis claims edge on NO side/);
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV10e: no-side thesis with an expensive YES ask (> 0.30) passes the inversion guard', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({
        thesis: 'we have edge on NO side here, the book is wrong',
        pYes: 0.8,
        inspectFn: async () => report({ yes: side({ bestBid: 0.53, bestAsk: 0.55 }) }),
      }),
    );
    expect(saved.fair_prob_yes).toBe(0.8);
  });

  // ─── FV11: PM-01 raw-edge cap — strict >, negative edge, null-ask skip ──────

  it('FV11a: rawEdge exactly 0.35 PASSES (cap is strictly greater-than)', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({ pYes: 0.7, inspectFn: async () => report({ yes: side({ bestBid: 0.33, bestAsk: 0.35 }) }) }),
    );
    expect(saved.fair_prob_yes).toBe(0.7);
  });

  it('FV11b: rawEdge > 0.35 rejects with the exact percentage message', async () => {
    await expect(
      armMarketFairValue(
        store,
        armInput({ pYes: 0.71, inspectFn: async () => report({ yes: side({ bestBid: 0.33, bestAsk: 0.35 }) }) }),
      ),
    ).rejects.toThrow('set-fair-value rejected: rawEdge 36.0% > 35% plausible cap (prob/side inversion suspected)');
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV11c: negative raw edge (pYes below ask) passes — the cap only bounds upside', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({ pYes: 0.3, inspectFn: async () => report({ yes: side({ bestBid: 0.63, bestAsk: 0.65 }) }) }),
    );
    expect(saved.fair_prob_yes).toBe(0.3);
  });

  it('FV11d: null YES ask skips the raw-edge cap entirely (pYes 0.9 arms)', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({ pYes: 0.9, inspectFn: async () => report({ yes: side({ bestBid: null, bestAsk: null }) }) }),
    );
    expect(saved.fair_prob_yes).toBe(0.9);
  });

  // ─── FV12: question fallback chain (|| semantics) ───────────────────────────

  it('FV12a: report.question wins when non-empty', async () => {
    const saved = await armMarketFairValue(store, armInput({ inspectFn: async () => report({ question: 'Q from report' }) }));
    expect(saved.question).toBe('Q from report');
  });

  it('FV12b: empty report.question falls through to clobMeta.question (|| not ??)', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({
        inspectFn: async () => report({ question: '' }),
        clobMarketFetcher: async () => meta({ question: 'Q from clob' }),
      }),
    );
    expect(saved.question).toBe('Q from clob');
  });

  it('FV12c: empty report.question AND empty clob question fall through to the trimmed conditionId', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({
        conditionId: ' 0xfallback ',
        inspectFn: async () => report({ question: '' }),
        clobMarketFetcher: async () => meta({ question: '' }),
      }),
    );
    expect(saved.question).toBe('0xfallback');
    expect(saved.condition_id).toBe('0xfallback');
  });

  // ─── FV13: validation-before-fetch purity + guard order + fetch-failure purity ─

  it('FV13a: EVERY validator (conditionId/pYes/confidence/arm/thesis/ttlMin) rejects before any fetcher runs and before the store is touched', async () => {
    // One invalid field per case — if ANY guard block were moved after the
    // Promise.all, its case would call a fetcher and fail the spy assertion.
    const invalidCases: Array<[Partial<ArmFairValueInput>, RegExp]> = [
      [{ conditionId: '' }, /--market/],
      [{ pYes: 1.5 }, /--prob/],
      [{ confidence: 2 }, /--confidence/],
      [{ strategyArm: 'nope' }, /--strategy/],
      [{ thesis: 'short' }, /--thesis/],
      [{ ttlMin: 0 }, /--ttl-min/],
    ];
    for (const [over, expected] of invalidCases) {
      const inspect = vi.fn(async () => report());
      const fetchMeta = vi.fn(async () => meta());
      await expect(armMarketFairValue(store, armInput({ ...over, inspectFn: inspect, clobMarketFetcher: fetchMeta })))
        .rejects.toThrow(expected);
      expect(inspect).not.toHaveBeenCalled();
      expect(fetchMeta).not.toHaveBeenCalled();
    }
    expect(store.listFairValues()).toHaveLength(0);
  });

  it('FV13b: guard order is conditionId -> pYes -> confidence -> arm -> thesis -> ttlMin', async () => {
    // Each case stacks TWO violations; the EARLIER guard's message must win.
    await expect(armMarketFairValue(store, armInput({ conditionId: '', pYes: 1.5 })))
      .rejects.toThrow('--market');
    await expect(armMarketFairValue(store, armInput({ pYes: 1.5, confidence: 2 })))
      .rejects.toThrow('--prob');
    await expect(armMarketFairValue(store, armInput({ confidence: 2, strategyArm: 'nope' })))
      .rejects.toThrow('--confidence');
    await expect(armMarketFairValue(store, armInput({ strategyArm: 'nope', thesis: 'short' })))
      .rejects.toThrow('--strategy');
    await expect(armMarketFairValue(store, armInput({ thesis: 'short', ttlMin: 0 })))
      .rejects.toThrow('--thesis');
  });

  it('FV13c: a fetcher rejection propagates (fail-loud) and leaves the store untouched', async () => {
    const boom = new Error('inspect network down');
    await expect(
      armMarketFairValue(store, armInput({ inspectFn: async () => { throw boom; } })),
    ).rejects.toBe(boom);
    await expect(
      armMarketFairValue(store, armInput({ clobMarketFetcher: async () => { throw boom; } })),
    ).rejects.toBe(boom);
    expect(store.listFairValues()).toHaveLength(0);
  });

  // ─── FV14: upsert contract + row hygiene ────────────────────────────────────

  it('FV14a: upsertFairValue is called exactly once with the SAME object that is returned', async () => {
    const upsert = vi.spyOn(store, 'upsertFairValue');
    const saved = await armMarketFairValue(store, armInput());
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0]).toBe(saved);
    expect(store.getFairValue('0xcond')).toEqual(saved);
  });

  it('FV14b: row carries report.theme, injected-clock timestamps and normalized fields', async () => {
    const saved = await armMarketFairValue(
      store,
      armInput({
        conditionId: ' 0xcond ',
        strategyArm: ' CATALYST-NEWS-LAG ',
        thesis: '  Market misprices hold odds after a dovish CPI print.  ',
        ttlMin: 40,
        inspectFn: async () => report({ theme: 'us-fiscal' }),
      }),
    );
    expect(saved.theme).toBe('us-fiscal');
    expect(saved.updated_at).toBe(T0);
    expect(saved.expires_at).toBe(T0 + 40 * 60_000);
    expect(saved.condition_id).toBe('0xcond');
    expect(saved.strategy_arm).toBe('catalyst-news-lag');
    expect(saved.thesis).toBe('Market misprices hold odds after a dovish CPI print.');
    expect(saved.yes_token_id).toBe('tok-yes');
    expect(saved.no_token_id).toBe('tok-no');
  });

  it('FV14c: re-arming the same conditionId overwrites in place (single row, latest values)', async () => {
    await armMarketFairValue(store, armInput({ pYes: 0.62 }));
    const second = await armMarketFairValue(store, armInput({ pYes: 0.7, confidence: 0.9, ttlMin: 10 }));
    expect(store.listFairValues()).toHaveLength(1);
    const stored = store.getFairValue('0xcond');
    expect(stored?.fair_prob_yes).toBe(0.7);
    expect(stored?.confidence).toBe(0.9);
    expect(stored?.expires_at).toBe(T0 + 10 * 60_000);
    expect(second.condition_id).toBe('0xcond');
  });
});