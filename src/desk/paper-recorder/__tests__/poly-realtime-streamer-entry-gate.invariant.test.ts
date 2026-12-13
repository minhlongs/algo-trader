/**
 * Invariant / property suite for the ATOMIC L2 ENTRY GATE
 * (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENTRY, wave 199).
 *
 * `attemptLiveOrderbookEntry` (poly-realtime-streamer-entry-gate.ts) is the
 * single exported gate every live paper entry flows through. It is a long
 * ordered chain of guards whose CORRECTNESS DEPENDS ON ORDER and on exact
 * boundary arithmetic — a reordering or an off-by-one silently re-arms losing
 * trades (the PM-LIVE failure class). The companion regression suite
 * (poly-realtime-streamer-entry-gate.test.ts) locks the sizing math and a few
 * integration paths; THIS suite locks the IMPLICIT invariants and the
 * counterexamples that would regress them:
 *
 *   GI1  pYes validation is an OPEN interval (0.01, 0.99): pYes<=0.01 and
 *        pYes>=0.99 reject, NaN/±Infinity reject, the interior passes. A `||`
 *        /`&&` slip or an off-by-one would let a 0.99 "sure thing" through.
 *   GI2  confidence validation is `< minConf` (NOT `<=`): confidence===minConf
 *        PASSES; below rejects; non-finite rejects. The reason string is the
 *        exact `confidence ${conf.toFixed(2)} < ${minConf}` contract.
 *   GI3  validation runs BEFORE ensureTournamentStrategies: an invalid
 *        pYes/confidence candidate leaves ZERO strategy rows seeded (no ledger
 *        side-effect on garbage input). Reordering would seed on rejection.
 *   GI4  strategyArm is normalized trim().toLowerCase(); the RECORDED `strategy`
 *        column is the normalized name (not the raw casing/whitespace).
 *   GI5  forcedShadowTheme: barrier-vol-quant on an eth-crypto market routes to
 *        SHADOW even when the arm is active (Post-72h Sprint crypto-barrier lock).
 *   GI6  a PRUNED arm routes to SHADOW (arm.status==='pruned').
 *   GI7  bandit kelly_multiplier scales ACTIVE sizing only; SHADOW uses the fixed
 *        $25 prelim and ignores the multiplier (shadow measures the arm, not the
 *        bandit-scaled book).
 *   GI8  side selection: yEdge>=nEdge && yEdge>0 -> YES (ties go to YES via >=);
 *        else nEdge>0 -> NO; else null -> 'no positive side vs live CLOB asks'.
 *   GI9  both books missing -> 'live CLOB /books unreachable or empty'.
 *   GI10 cooldownMap key is `${conditionId}:${mode}`; a re-entry within
 *        cooldownMs with |ΔpYes|<0.04 rejects 'entry cooldown active'; a large
 *        pYes move (>=0.04) re-arms; the key is mode-scoped (active vs shadow).
 *   GI11 requiredEdge is ADDITIVE in the confidence premium: confidence at the
 *        bare minConfidence bar raises requiredEdge ABOVE the arm floor by
 *        armFloor*0.5*(1-0)=half; confidence=1 removes the premium. Folding the
 *        premium into the Math.max would no-op it (the arm floor already wins).
 *   GI12 effectiveMaxTradeUsd = min(maxTradeUsd, warStake, calibration-hold?15).
 *
 * The remaining invariants (GI13+) lock the post-fetch guard chain: PM-01 raw
 * edge cap, opposing-OBI4c mode-agnostic block, barrier-vol-quant YES floor,
 * netEdge gate tolerance, mid-horizon haircut enforcement, daily-drawdown /
 * theme-cap / max-open / duplicate / PM-04 barrier guards, and the success
 * outcome contract (record fields + cooldownMap.set). GI18 is RETIRED: the
 * thesis-inversion guard (validateThesisSideConsistency, gate:365) is
 * unreachable through this gate — the PM-01 cap (gate:330) shadows it for every
 * pYes>=0.75 / YES-ask<=0.30 inversion — and the pure function is unit-tested in
 * poly-realtime-streamer.test.ts + poly-binh-phap-basket.invariant.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import { attemptLiveOrderbookEntry } from '../poly-realtime-streamer-entry-gate';
import type {
  BatchBooksFetcher,
  BookSnapshot,
  EntryCandidate,
  EntryGateOptions,
} from '../poly-realtime-streamer-types';

/** Deterministic clock: 2026-12-12T09:00:00Z. */
const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);

/**
 * Default candidate: a FINANCE-category market ("Fed ... FOMC") so the taker fee
 * schedule is finance (min 0.0020 / max 0.010), endDate far enough out that the
 * horizon guard stays INACTIVE (no haircut), arm catalyst-news-lag (active, 6%
 * floor). pYes 0.62 / confidence 0.8 clear the default 0.6 confidence bar.
 */
function candidate(over: Partial<EntryCandidate> = {}): EntryCandidate {
  return {
    conditionId: '0xcond1',
    question: 'Will the Fed hold rates at the December FOMC?',
    description: 'Official FOMC statement release.',
    endDateIso: new Date(Date.UTC(2027, 0, 31)).toISOString(),
    yesTokenId: 'tok-yes',
    noTokenId: 'tok-no',
    pYes: 0.62,
    confidence: 0.8,
    strategyArm: 'catalyst-news-lag',
    thesis: 'Market misprices hold odds after a dovish CPI print.',
    triggerSource: 'test',
    ...over,
  };
}

/**
 * Build a BatchBooksFetcher from explicit YES/NO books. Each book is a list of
 * [price, size] levels. Defaults reproduce the regression suite's deep book
 * (YES ask 0.50 / bid 0.48, NO ask 0.52 / bid 0.37, 500 size each).
 */
function books(
  yes: Array<[string, string]> = [['0.50', '500']],
  no: Array<[string, string]> = [['0.52', '500']],
  yesBids: Array<[string, string]> = [['0.48', '500']],
  noBids: Array<[string, string]> = [['0.37', '500']],
): BatchBooksFetcher {
  return async (ids) => {
    const m = new Map<string, BookSnapshot>();
    for (const id of ids) {
      if (id === 'tok-yes') {
        m.set(id, {
          asks: yes.map(([price, size]) => ({ price, size })),
          bids: yesBids.map(([price, size]) => ({ price, size })),
        });
      } else {
        m.set(id, {
          asks: no.map(([price, size]) => ({ price, size })),
          bids: noBids.map(([price, size]) => ({ price, size })),
        });
      }
    }
    return m;
  };
}

/** Default opts: deterministic clock + injected books + the 0.6 confidence bar. */
function opts(over: Partial<EntryGateOptions> = {}): EntryGateOptions {
  return { now: T0, batchBooksFetcher: books(), minConfidence: 0.6, ...over };
}

/** Seed a single arm then optionally prune it (INSERT OR IGNORE is idempotent). */
function seedArm(
  store: SqlitePaperStore,
  name: string,
  status: 'active' | 'pruned' = 'active',
  kellyMultiplier = 1,
): void {
  store.seedStrategies([{ name, ruleDirective: 'invariant-test' }], T0);
  store.updateStrategyBandit(name, {
    status,
    kellyMultiplier,
    alpha: 2,
    beta: 2,
    pruneReason: status === 'pruned' ? 'invariant-test-prune' : null,
  });
}

describe('poly-realtime-streamer-entry-gate invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-ENTRY)', () => {
  let tmpDir: string;
  let store: SqlitePaperStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-entry-gate-inv-'));
    store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ─── GI1: pYes open-interval validation ──────────────────────────────────────

  it('GI1: pYes boundary is the OPEN interval (0.01, 0.99) — endpoints and non-finite reject', async () => {
    // Endpoints reject (<=0.01, >=0.99).
    for (const p of [0.01, 0.99, 0.0, 1.0, -0.5]) {
      const r = await attemptLiveOrderbookEntry(store, candidate({ pYes: p }), opts());
      expect(r.entered, `pYes=${p}`).toBe(false);
      if (!r.entered) expect(r.reason).toBe('invalid pYes');
    }
    // Non-finite rejects.
    for (const p of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const r = await attemptLiveOrderbookEntry(store, candidate({ pYes: p }), opts());
      expect(r.entered, `pYes=${p}`).toBe(false);
      if (!r.entered) expect(r.reason).toBe('invalid pYes');
    }
    // Interior passes validation (proceeds past the guard; may still reject later).
    const ok = await attemptLiveOrderbookEntry(store, candidate({ pYes: 0.62 }), opts());
    expect(ok.entered).toBe(true);
  });

  // ─── GI2: confidence `< minConf` boundary + reason format ─────────────────────

  it('GI2: confidence===minConfidence PASSES (strict <), below/non-finite reject with the exact reason', async () => {
    // Exactly at the bar passes validation (enters).
    const atBar = await attemptLiveOrderbookEntry(
      store,
      candidate({ confidence: 0.6 }),
      opts({ minConfidence: 0.6 }),
    );
    expect(atBar.entered).toBe(true);

    // Just below rejects with the `confidence X < Y` contract.
    const below = await attemptLiveOrderbookEntry(
      store,
      candidate({ confidence: 0.59 }),
      opts({ minConfidence: 0.6 }),
    );
    expect(below.entered).toBe(false);
    if (!below.entered) expect(below.reason).toBe('confidence 0.59 < 0.6');

    // Non-finite confidence rejects (toFixed on NaN would be 'NaN' — guard catches it first).
    const nan = await attemptLiveOrderbookEntry(
      store,
      candidate({ confidence: Number.NaN }),
      opts({ minConfidence: 0.6 }),
    );
    expect(nan.entered).toBe(false);
  });

  // ─── GI3: validation precedes ledger seeding ──────────────────────────────────

  it('GI3: an invalid candidate leaves ZERO strategy rows seeded (validation before ensureTournamentStrategies)', async () => {
    expect(store.listStrategies()).toHaveLength(0);
    const r = await attemptLiveOrderbookEntry(store, candidate({ pYes: 0.995 }), opts());
    expect(r.entered).toBe(false);
    // ensureTournamentStrategies (line 77) is never reached -> no arms seeded.
    expect(store.listStrategies()).toHaveLength(0);
    expect(store.list({ status: 'open' })).toHaveLength(0);
  });

  // ─── GI4: arm normalization ───────────────────────────────────────────────────

  it('GI4: strategyArm is trimmed + lowercased; the recorded strategy column is normalized', async () => {
    seedArm(store, 'catalyst-news-lag');
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({ strategyArm: '  Catalyst-News-Lag  ' }),
      opts(),
    );
    expect(r.entered).toBe(true);
    const rows = store.list({ status: 'open', mode: 'active' });
    expect(rows).toHaveLength(1);
    expect(rows[0].strategy).toBe('catalyst-news-lag');
  });

  // ─── GI5: forcedShadowTheme (barrier-vol-quant on eth-crypto) ─────────────────

  it('GI5: barrier-vol-quant on an eth-crypto market is FORCED to shadow even when the arm is active', async () => {
    seedArm(store, 'barrier-vol-quant');
    // 'ethereum' in the question -> inferMarketTheme === 'eth-crypto'.
    // endDateIso:null keeps the horizon guard INACTIVE so the forced-shadow routing
    // (not a long-horizon haircut) is the only variable under test; pYes 0.62 clears
    // the barrier-vol-quant 6.5% floor + premium on the 0.50 ask (netEdge ~11.8%).
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({
        strategyArm: 'barrier-vol-quant',
        question: 'Will ethereum close above $4,000 by Friday?',
        thesis: 'ETH spot=$3,800 barrier=4000 ABOVE (momentum)',
        pYes: 0.62,
        endDateIso: null,
      }),
      opts(),
    );
    expect(r.entered).toBe(true);
    if (r.entered) {
      expect(r.mode).toBe('shadow');
      // Shadow sizes on the fixed $25 prelim (no bandit scaling, no Kelly clamp to 40).
      expect(r.sizeUsd).toBe(25);
    }
    const rows = store.list({ status: 'open', mode: 'shadow' });
    expect(rows).toHaveLength(1);
    expect(rows[0].strategy).toBe('barrier-vol-quant');
  });

  // ─── GI6: pruned arm -> shadow ────────────────────────────────────────────────

  it('GI6: a PRUNED arm routes to shadow mode', async () => {
    seedArm(store, 'overreaction-fade', 'pruned');
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({ strategyArm: 'overreaction-fade' }),
      opts(),
    );
    expect(r.entered).toBe(true);
    if (r.entered) expect(r.mode).toBe('shadow');
  });

  // ─── GI7: bandit multiplier scales active sizing only ─────────────────────────

  it('GI7: a low bandit kelly_multiplier shrinks ACTIVE size but NOT shadow size (shadow ignores it)', async () => {
    // Controlled A/B on ACTIVE sizing: identical market economics (same books,
    // same pYes, same arm), only the arm's kelly_multiplier differs. Sizing is
    // linear in banditMult (sizing.ts:118 `bankroll * 0.25 * banditMult * kelly`),
    // so k=0.5 MUST produce a strictly smaller stake than the k=1.0 baseline.
    // Distinct conditionIds keep the duplicate-active guard (line 91) from firing.
    const deepBook = books([['0.50', '500']], [['0.52', '500']]);
    seedArm(store, 'overreaction-fade', 'active', 1.0);
    const baseline = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg7-base', strategyArm: 'overreaction-fade' }),
      opts({ batchBooksFetcher: deepBook }),
    );
    expect(baseline.entered).toBe(true);

    // Re-seed the SAME arm at k=0.5 (updateStrategyBandit overwrites the multiplier).
    seedArm(store, 'overreaction-fade', 'active', 0.5);
    const half = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg7-half', strategyArm: 'overreaction-fade' }),
      opts({ batchBooksFetcher: deepBook }),
    );
    expect(half.entered).toBe(true);
    if (baseline.entered && half.entered) {
      // The load-bearing assertion: the multiplier actually scales the stake.
      // (Dropping `banditMult` from sizing.ts:118 or the active-only gate:84-87
      // condition would make these equal and fail this test.)
      expect(half.sizeUsd).toBeLessThan(baseline.sizeUsd);
    }

    // Shadow ignores the multiplier entirely: a pruned arm seeded at k=0.5 STILL
    // records the fixed $25 prelim (shadow never enters the Kelly path — gate
    // uses prelimUsd=25 at line 167 and targetUsd stays 25 at line 228).
    seedArm(store, 'calibration-hold', 'pruned', 0.5);
    const shadow = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg7-shadow', strategyArm: 'calibration-hold' }),
      opts({ batchBooksFetcher: deepBook }),
    );
    expect(shadow.entered).toBe(true);
    if (shadow.entered) {
      expect(shadow.mode).toBe('shadow');
      expect(shadow.sizeUsd).toBe(25);
    }
  });

  // ─── GI8: side selection (ties -> YES, neither positive -> reject) ────────────

  it('GI8: side selection picks YES on a tie (>=) and rejects when neither side has positive edge', async () => {
    // maxPerTheme:10 disables the theme cap (tested separately in GI20) so the
    // earlier same-theme entries here cannot mask the side-selection outcome;
    // each sub-case also uses a distinct conditionId so the duplicate-active
    // guard (line 91, runs BEFORE side selection) cannot fire.
    const noCap = { maxPerTheme: 10 };

    // (a) YES-favoring book -> yEdge>nEdge -> YES.
    const yesWin = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg8-yes', pYes: 0.62 }),
      opts({ ...noCap, batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
    );
    expect(yesWin.entered).toBe(true);
    if (yesWin.entered) expect(yesWin.side).toBe('YES');

    // (b) TIE: symmetric sub-0.50 asks + pYes=0.50 -> yEdge===nEdge>0. The `>=`
    //     in `yEdge >= nEdge && yEdge > 0` must break the tie to YES (a `>` slip
    //     would fall through to the nEdge>0 branch and still pick NO on a tie).
    //     Asks 0.40 keep netEdge ~9.86% above the 7.5% requiredEdge so the tie
    //     candidate actually ENTERS (side is only observable on a successful entry).
    const tie = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg8-tie', pYes: 0.50 }),
      opts({ ...noCap, batchBooksFetcher: books([['0.40', '500']], [['0.40', '500']]) }),
    );
    expect(tie.entered).toBe(true);
    if (tie.entered) expect(tie.side).toBe('YES');

    // (c) pYes=0.50 with BOTH asks at 0.60 -> both effective costs ~0.6022, both
    //     edges negative -> side null -> 'no positive side'. Distinct conditionId.
    const noSide = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg8-none', pYes: 0.50 }),
      opts({ ...noCap, batchBooksFetcher: books([['0.60', '500']], [['0.60', '500']]) }),
    );
    expect(noSide.entered).toBe(false);
    if (!noSide.entered) expect(noSide.reason).toBe('no positive side vs live CLOB asks');
  });

  // ─── GI9: both books missing ──────────────────────────────────────────────────

  it('GI9: an empty book map rejects with the unreachable/empty contract', async () => {
    const emptyFetcher: BatchBooksFetcher = async () => new Map();
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate(),
      opts({ batchBooksFetcher: emptyFetcher }),
    );
    expect(r.entered).toBe(false);
    if (!r.entered) expect(r.reason).toBe('live CLOB /books unreachable or empty');
  });

  // ─── GI10: cooldownMap key, window, re-arm, mode scoping ──────────────────────

  it('GI10: cooldownMap blocks a near-identical re-entry within the window, keyed by conditionId:mode', async () => {
    const cooldownMap = new Map<string, { at: number; pYes: number }>();
    const o = opts({ cooldownMap, cooldownMs: 5 * 60_000 });

    // (a) The gate WRITES the cooldown key after a successful record.
    const first = await attemptLiveOrderbookEntry(store, candidate({ conditionId: '0xcond1' }), o);
    expect(first.entered).toBe(true);
    expect(cooldownMap.has('0xcond1:active')).toBe(true);

    // (b) A near-identical re-entry (|ΔpYes|<0.04) within cooldownMs is blocked.
    //     Fresh conditionId so the duplicate-active guard (line 91, which runs
    //     BEFORE the cooldown check at line 149) cannot mask the cooldown
    //     rejection; the cooldown entry is pre-seeded for that id (the gate
    //     writes the same shape on success — see (a)).
    cooldownMap.set('0xcond1-re:active', { at: T0, pYes: 0.62 });
    const blocked = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xcond1-re', pYes: 0.63 }),
      o,
    );
    expect(blocked.entered).toBe(false);
    if (!blocked.entered) expect(blocked.reason).toBe('entry cooldown active');

    // (c) A large pYes move (|ΔpYes|>=0.04) re-arms the entry even inside the
    //     window (a materially different market state is a new decision).
    cooldownMap.set('0xcond1-mv:active', { at: T0, pYes: 0.62 });
    const moved = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xcond1-mv', pYes: 0.70 }),
      o,
    );
    expect(moved.entered).toBe(true);
  });

  it('GI10b: the cooldown key is mode-scoped — an active entry does not block the same conditionId in shadow', async () => {
    const cooldownMap = new Map<string, { at: number; pYes: number }>();
    const o = opts({ cooldownMap });
    // Active entry on 0xcond1.
    const active = await attemptLiveOrderbookEntry(store, candidate(), o);
    expect(active.entered).toBe(true);
    expect(cooldownMap.has('0xcond1:active')).toBe(true);
    expect(cooldownMap.has('0xcond1:shadow')).toBe(false);
    // Same conditionId routed to shadow (pruned arm) is NOT blocked by the active key.
    seedArm(store, 'catalyst-news-lag', 'pruned');
    const shadow = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xcond1', strategyArm: 'catalyst-news-lag' }),
      o,
    );
    // Shadow dedupe is per (conditionId, arm, shadow); the active row does not collide.
    expect(shadow.entered).toBe(true);
    if (shadow.entered) expect(shadow.mode).toBe('shadow');
  });

  // ─── GI11: requiredEdge is ADDITIVE in the confidence premium ─────────────────

  it('GI11: confidence at the bare bar demands MORE edge than confidence=1 (additive premium, not max-folded)', async () => {
    // Same market/ask; only confidence differs. At the bar (0.6) the premium is
    // armFloor*0.5; at 1.0 it is 0. A marginal-edge candidate that FAILS at the
    // bar must PASS at confidence=1 — proving the premium actually raises the bar.
    // YES ask 0.55 (finance fee 0.0028) -> effCost ~0.5515; pYes 0.62 -> netEdge ~0.0685.
    // catalyst-news-lag floor 0.06. At conf=1.0 premium=0 -> requiredEdge 0.06 -> passes.
    // At conf=0.6 premium=0.03 -> requiredEdge 0.09 -> 0.0685 < 0.09 -> rejects.
    // Bids sit tight to the ask (0.53/0.44) so the longshot guard's entry-vs-mid cap
    // (175bps TAKER-adjusted for MID_RANGE) does not veto the candidate — the premium,
    // not the calibration cap, must be the only thing separating the two outcomes.
    const tightBids: Array<[string, string]> = [['0.53', '500']];
    const tightNoBids: Array<[string, string]> = [['0.44', '500']];
    const marginal = candidate({ conditionId: '0xg11-hi', confidence: 1.0, pYes: 0.62 });
    const atHighConf = await attemptLiveOrderbookEntry(
      store,
      marginal,
      opts({
        batchBooksFetcher: books([['0.55', '500']], [['0.46', '500']], tightBids, tightNoBids),
        minConfidence: 0.6,
      }),
    );
    expect(atHighConf.entered).toBe(true);

    const atBar = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg11-bar', confidence: 0.6, pYes: 0.62 }),
      opts({
        batchBooksFetcher: books([['0.55', '500']], [['0.46', '500']], tightBids, tightNoBids),
        minConfidence: 0.6,
      }),
    );
    expect(atBar.entered).toBe(false);
    // Exact additive-premium contract: 6.85% netEdge clears the 6% arm floor at
    // confidence=1 but falls short of the 9% bar (6% floor + 3% premium) at 0.6.
    if (!atBar.entered) expect(atBar.reason).toBe('netEdge 6.85% < 9.00%');
  });

  // ─── GI12: effectiveMaxTradeUsd calibration-hold $15 cap ──────────────────────

  it('GI12: calibration-hold active entries are capped at $15 regardless of maxTradeUsd', async () => {
    seedArm(store, 'calibration-hold');
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xcalib', strategyArm: 'calibration-hold', pYes: 0.66 }),
      opts({ maxTradeUsd: 100 }),
    );
    expect(r.entered).toBe(true);
    if (r.entered) expect(r.sizeUsd).toBeLessThanOrEqual(15);
  });

  // ─── GI13: PM-01 implausible raw-edge cap ─────────────────────────────────────

  it('GI13: a raw edge above the 35% plausible cap rejects as a suspected prob/side inversion', async () => {
    // pYes 0.90 against a 0.20 YES ask -> netEdge ~0.68 >> 0.35. PM-01 (line 330)
    // fires BEFORE the longshot guard so the inversion is classified as a cap
    // violation, not a longshot block.
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({ pYes: 0.90 }),
      opts({ batchBooksFetcher: books([['0.20', '500']], [['0.80', '500']], [['0.18', '500']], [['0.79', '500']]) }),
    );
    expect(r.entered).toBe(false);
    if (!r.entered) expect(r.reason).toMatch(/plausible cap/);
  });

  // ─── GI14: opposing-OBI4c block is MODE-AGNOSTIC (shadow included) ────────────

  it('GI14: an ask-dominated book (obi4c <= -0.35) blocks entry in BOTH active and shadow modes', async () => {
    // Heavy asks (5000 @ 0.50) over thin bids (50 @ 0.48) -> obi4c ~ -0.98.
    const askDominated = books([['0.50', '5000']], [['0.52', '5000']], [['0.48', '50']], [['0.37', '50']]);

    // Active mode.
    const active = await attemptLiveOrderbookEntry(store, candidate(), opts({ batchBooksFetcher: askDominated }));
    expect(active.entered).toBe(false);
    if (!active.entered) expect(active.reason).toMatch(/opposing OBI4c/);

    // Shadow mode (pruned arm) — the guard is mode-agnostic by design (PM-LIVE-X2UWS).
    seedArm(store, 'catalyst-news-lag', 'pruned');
    const shadow = await attemptLiveOrderbookEntry(
      store,
      candidate({ strategyArm: 'catalyst-news-lag' }),
      opts({ batchBooksFetcher: askDominated }),
    );
    expect(shadow.entered).toBe(false);
    if (!shadow.entered) expect(shadow.reason).toMatch(/opposing OBI4c/);
  });

  // ─── GI15: barrier-vol-quant YES effPrice floor ───────────────────────────────

  it('GI15: barrier-vol-quant YES entries below the 0.30 effPrice floor reject', async () => {
    seedArm(store, 'barrier-vol-quant');
    // A non-crypto question keeps the arm OUT of forced-shadow (theme !== eth-crypto),
    // so it runs active; YES ask 0.22 -> effCost ~0.2207 < 0.30 floor.
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({
        strategyArm: 'barrier-vol-quant',
        question: 'Will the Fed hold rates at the December FOMC?',
        pYes: 0.40,
        yesTokenId: 'tok-yes',
        noTokenId: 'tok-no',
      }),
      opts({ batchBooksFetcher: books([['0.22', '5000']], [['0.78', '5000']], [['0.21', '5000']], [['0.77', '5000']]) }),
    );
    expect(r.entered).toBe(false);
    if (!r.entered) expect(r.reason).toContain('< 0.30 floor');
  });

  // ─── GI16: netEdge gate honors the 1e-6 tolerance ─────────────────────────────

  it('GI16: an edge a hair below requiredEdge rejects; the gate uses a 1e-6 tolerance, not strict >', async () => {
    // catalyst-news-lag floor 0.06 at confidence=1 (zero premium) -> requiredEdge 0.06.
    // YES ask 0.56 -> finance fee ~0.0030 -> effCost ~0.5617; pYes 0.62 -> netEdge ~0.0583 < 0.06.
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xg16', confidence: 1.0, pYes: 0.62 }),
      opts({ batchBooksFetcher: books([['0.56', '500']], [['0.44', '500']]) }),
    );
    expect(r.entered).toBe(false);
    if (!r.entered) expect(r.reason).toMatch(/netEdge/);
  });

  // ─── GI17: mid-horizon barrier haircut enforcement ────────────────────────────

  it('GI17: a mid-horizon (24-47.95h) barrier whose post-haircut edge falls below the floor rejects', async () => {
    seedArm(store, 'barrier-vol-quant');
    // ~36h to expiry -> mid-horizon band (isMidHorizon), edgeMultiplier 0.5.
    const endIso = new Date(T0 + 36 * 3_600_000).toISOString();
    // YES ask 0.50 -> effCost 0.5018; pYes 0.60 -> netEdge 0.0982. Haircut 0.5 -> 0.0491
    // < requiredEdge (barrier floor 0.065 + premium) -> mid-horizon hairCutEdge rejection.
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({
        strategyArm: 'barrier-vol-quant',
        triggerSource: 'ws-barrier-quant',
        endDateIso: endIso,
        question: 'Will the Fed hold rates at the December FOMC?',
        pYes: 0.60,
      }),
      opts({ batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
    );
    expect(r.entered).toBe(false);
    if (!r.entered) expect(r.reason).toMatch(/mid-horizon barrier hairCutEdge/);
  });

  // ─── GI18: RETIRED — thesis-inversion guard is unreachable through this gate ──
  // A prior GI18 attempted to lock `validateThesisSideConsistency` (gate:365) via a
  // high-pYes / low-YES-ask candidate, but that guard is STRUCTURALLY UNREACHABLE
  // here: its trigger (pYes>=0.75 AND yesAsk<=0.30) always yields netEdge >= ~0.45,
  // so the PM-01 plausible-raw-edge cap (gate:330, MAX_PLAUSIBLE_RAW_EDGE=0.35) fires
  // FIRST and the side selector (gate:185) never picks NO in that regime. The old
  // assertion `/prob\/side inversion/` matched BOTH the PM-01 reason ("...prob/side
  // inversion suspected") and the thesis reason, so it silently re-locked GI13's cap
  // while claiming the thesis guard — false confidence. The pure function is owned by
  // the direct unit tests in poly-realtime-streamer.test.ts (44hzt pattern) and
  // poly-binh-phap-basket.invariant.test.ts (I11); it is intentionally NOT gate-tested.
  // (GI18 number left unused to keep GI19-GI24 stable.)

  // ─── GI19: daily drawdown halt boundary ───────────────────────────────────────

  it('GI19: realized daily PnL at or below -maxDailyDrawdownUsd halts active entry', async () => {
    // Record + close a losing trade today so getDailyRealizedPnl <= -50.
    store.record({
      id: 'loss-day', marketId: '0xloss', side: 'YES', sizeUsd: 30, entryPrice: 0.5,
      strategy: 'overreaction-fade', source: 't', confidence: 0.7, estProb: 0.6,
      thesis: 'Daily loss test', theme: 'other', mode: 'active', createdAt: T0 - 1000,
    });
    store.closeEarly('loss-day', { exitPrice: 0.05, pnl: -55, reason: 'SL', closedAt: T0 - 500 });

    const r = await attemptLiveOrderbookEntry(store, candidate(), opts());
    expect(r.entered).toBe(false);
    if (!r.entered) expect(r.reason).toBe('daily drawdown halt active');
  });

  // ─── GI20: theme cap boundary ─────────────────────────────────────────────────

  it('GI20: reaching maxPerTheme open positions in a theme blocks a further same-theme entry', async () => {
    // Two distinct-conditionId trades in the same theme fill the default 2-slot cap.
    for (const cid of ['0xt1', '0xt2']) {
      const r = await attemptLiveOrderbookEntry(
        store,
        candidate({ conditionId: cid }),
        opts({ batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
      );
      expect(r.entered).toBe(true);
    }
    // Third same-theme candidate hits the cap.
    const third = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xt3' }),
      opts({ batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
    );
    expect(third.entered).toBe(false);
    if (!third.entered) expect(third.reason).toMatch(/theme cap/);
  });

  // ─── GI21: max active open boundary ───────────────────────────────────────────

  it('GI21: countOpen() reaching maxOpenPositions blocks a further active entry', async () => {
    // Spread across themes (maxPerTheme high) so only the global cap binds.
    const first = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xm1' }),
      opts({ maxOpenPositions: 1, maxPerTheme: 5 }),
    );
    expect(first.entered).toBe(true);
    const second = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xm2', question: 'Will ethereum close above $4,000?' }),
      opts({ maxOpenPositions: 1, maxPerTheme: 5 }),
    );
    expect(second.entered).toBe(false);
    if (!second.entered) expect(second.reason).toMatch(/max active open/);
  });

  // ─── GI22: duplicate open active market ───────────────────────────────────────

  it('GI22: a second entry on the same conditionId rejects as a duplicate open active market', async () => {
    const first = await attemptLiveOrderbookEntry(store, candidate({ conditionId: '0xdup' }), opts());
    expect(first.entered).toBe(true);
    const second = await attemptLiveOrderbookEntry(store, candidate({ conditionId: '0xdup' }), opts());
    expect(second.entered).toBe(false);
    if (!second.entered) expect(second.reason).toBe('duplicate open active market');
  });

  // ─── GI23: PM-04 duplicate barrier strike ─────────────────────────────────────

  it('GI23: two distinct markets on the same asset+strike barrier reject the second (PM-04)', async () => {
    // First barrier market records (thesis carries the BTC:40000 signature).
    // endDateIso:null keeps the horizon guard INACTIVE (hoursLeft null) so no
    // 0.5 haircut fires — the default ~1200h endDate would trip the long-horizon
    // guard and reject the first entry on haircut edge, masking PM-04.
    const first = await attemptLiveOrderbookEntry(
      store,
      candidate({
        conditionId: '0xbtc-a',
        strategyArm: 'barrier-vol-quant',
        question: 'Will BTC close above $40,000 by Friday?',
        thesis: 'BTC spot=$39,000 barrier=40000 ABOVE (momentum)',
        pYes: 0.62,
        endDateIso: null,
      }),
      opts({ batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
    );
    expect(first.entered).toBe(true);

    // A DIFFERENT conditionId, same BTC:40000 signature -> PM-04 lockout.
    const second = await attemptLiveOrderbookEntry(
      store,
      candidate({
        conditionId: '0xbtc-b',
        strategyArm: 'barrier-vol-quant',
        question: 'Will BTC close above $40,000 next week?',
        thesis: 'BTC spot=$39,100 barrier=40000 ABOVE (momentum)',
        pYes: 0.62,
        endDateIso: null,
      }),
      opts({ batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
    );
    expect(second.entered).toBe(false);
    if (!second.entered) expect(second.reason).toMatch(/duplicate barrier strike/);
  });

  // ─── GI24: success outcome contract ───────────────────────────────────────────

  it('GI24: a successful entry records the full trade row and returns the complete outcome contract', async () => {
    const r = await attemptLiveOrderbookEntry(
      store,
      candidate({ conditionId: '0xsucc', pYes: 0.62 }),
      opts({ batchBooksFetcher: books([['0.50', '500']], [['0.52', '500']]) }),
    );
    expect(r.entered).toBe(true);
    if (!r.entered) return;

    // Outcome shape: every documented field is present and well-typed.
    expect(typeof r.tradeId).toBe('string');
    expect(r.tradeId).toMatch(/^paper-/);
    expect(r.mode).toBe('active');
    expect(r.side).toBe('YES');
    expect(r.sizeUsd).toBeGreaterThan(0);
    expect(r.effPrice).toBeGreaterThan(0.01);
    expect(r.effPrice).toBeLessThan(0.96);
    expect(r.netEdge).toBeGreaterThan(0);
    expect(r.slippageBps).toBeGreaterThanOrEqual(0);
    expect(r.takerFeeRate).toBeGreaterThan(0);

    // The recorded row mirrors the outcome and carries the finance fee + theme.
    const rows = store.list({ status: 'open', mode: 'active' });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.id).toBe(r.tradeId);
    expect(row.market_id).toBe('0xsucc');
    expect(row.side).toBe('YES');
    expect(row.size_usd).toBe(r.sizeUsd);
    expect(row.entry_price).toBe(r.effPrice);
    expect(row.est_prob).toBe(0.62);
    expect(row.confidence).toBe(0.8);
    expect(row.taker_fee).toBe(r.takerFeeRate);
    expect(row.slippage_bps).toBe(r.slippageBps);
    // "Fed ... FOMC" maps to central-banks (inferMarketTheme), not us-politics.
    expect(row.theme).toBe('central-banks');
    expect(row.thesis).toContain('[test]');
    expect(row.thesis).toContain('edge=');
  });
});