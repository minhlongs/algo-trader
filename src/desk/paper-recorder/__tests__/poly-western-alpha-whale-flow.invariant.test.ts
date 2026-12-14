/**
 * poly-western-alpha-whale-flow.invariant.test.ts — Invariant & Property Tests for
 * Engine 2: Fresh Binary Smart-Money Whale Flow w/ [-350, +250] bps alpha-decay guard
 * (poly-western-alpha-whale-flow.ts -> scanSmartMoneyWhaleFlow).
 *
 * EVERGREEN-INVARIANT-POLY-WESTERN-ALPHA-WHALE-FLO: hunt implicit invariants &
 * counterexamples. Complements the single happy-path test in poly-western-alpha.test.ts;
 * this file locks the ENGINE-level gate chain: leaderboard wallet selection (pnl floor,
 * 0x prefix, maxWhales slice incl. the negative-slice quirk, fetcher-limit formula),
 * position status/outcome/condition gates, the entry-cost floor (incl. the `?? 0` ->
 * min=0 pass-through counterexample), the [0.08, 0.92] price band, the expiry window
 * with its toFixed(1) rounding interaction, the last_event_at sec/ms heuristic (incl.
 * the <1e12 misclassification quirk and the Math.max(0, ...) future clamp), aggregation
 * first-position-wins / min-age / title-fallback semantics, the dominance + conviction
 * gates (net >= 2500, dominant >= 2.5 * max(1, opposing)), the [-350, +250] decay guard,
 * estEdge/velocity/rankScore math, open-market skip, ctx-field non-use, non-string
 * runtime boundaries that THROW, and purity/determinism + export contract.
 *
 * All expectations below were empirically verified against the live implementation
 * (probe1-probe4 ground-truth capture, 2026-12-14) BEFORE being locked — every fixture
 * is deviation-safe so each probe isolates exactly one gate (e.g. price-band fixtures
 * pair current_price with a decay-safe avg_price so the decay gate cannot mask the band;
 * dominance fixtures keep BOTH opposing entries >= the default minWhaleEntryUsd floor so
 * the entry gate cannot silently zero-out the opposing side).
 */

/*
 * Locks down (code loci in poly-western-alpha-whale-flow.ts):
 *  WF1  Wallet selection: fetchLb(Math.max(maxWhales+3, 15)); filter user_id string
 *       startsWith('0x') && (pnl ?? 0) >= 5000 (5000 inclusive, 4999.99 out, missing
 *       out, '0X' uppercase out, numeric uid out); maxWhales=0 -> fetchPos NEVER called;
 *       maxWhales=-1 -> slice(0,-1) keeps 2 of 3 (quirk); fetchPos gets ORIGINAL-case uid;
 *       NO leaderboard dedupe (dup wallet fetched twice, positions double-counted,
 *       yesUsd 6000, whaleCount 1 via Set).
 *  WF2  Position gates: status String(??'').toUpperCase()==='OPEN' with NO trim
 *       (' OPEN ' drops); outcome trim+lowercase exactly yes/no; !condition_id truthy gate
 *       ('  ' passes -> signal conditionId ''); positionsInspected counts PRE-gate.
 *  WF3  Entry/price: entryCost = toNum ?? 0; < minWhaleEntryUsd drop (default 1500);
 *       entry missing -> 0 -> default drop but min=0 KEEPS (whaleCount 1 vs 2); avg/cur
 *       null drop; cur band [0.08,0.92] INCLUSIVE (0.0799/0.9201 out, decay-safe fixtures).
 *  WF4  Expiry: (end_date||'').trim() -> Date.parse; endMs<=now drop (strict);
 *       hoursToExpiry = Number(((endMs-now)/3.6e6).toFixed(1)); <=2 drop (2.04->"2.0" out,
 *       2.06->"2.1" in); /24 > maxDaysToExpiry drop (h48: maxDays2 in, 1.99 out);
 *       numeric end_date THROWS TypeError.
 *  WF5  Freshness: last_event_at toNum>0 -> (<1e12 ? *1000 : ms) else string-trim parse;
 *       !finite||<=0 drop; ageHours = Math.max(0, (now-lastEventMs)/3.6e6) (future clamps
 *       to 0); > maxAgeHours drop (72h exact in, +1s out; 1e12-1 sec-path future in,
 *       1e12 ms-path too-old out); summary age = Math.round (6.4->6h, 6.6->7h).
 *  WF6  Aggregation: first-position-wins title/currentYesPrice/hoursToExpiry (later only
 *       add usd); latestAgeHours = MIN; title missing -> cid fallback (theme 'other');
 *       title '   ' truthy -> question ''; numeric title/cid THROW TypeError.
 *  WF7  Dominance: dominant = yesUsd>=noUsd ? YES : NO (tie->YES, masked by net gate);
 *       net = dom-opp >= 2500 (2500 in, 2499.99 out); dom >= 2.5*max(1,opp) (6000/2400 in,
 *       6000/2401 out); opp 0 -> max(1,0)=1; whaleCount = DOMINANT-side wallet Set size.
 *  WF8  Decay guard: alphaDecayBps = round((curSidePrice-avgEntry)*1e4); <-350 || >250
 *       drop (-350 in, -351 out, +250 in, +251 out); estEdge = min(0.14, round4(0.055 +
 *       min(0.05, net/2e5) + max(0, -decay/1e4))).
 *  WF9  Math: days = max(0.25, h/24); vel = round(estEdge*1e4/days); rankScore =
 *       vel*(capped||cd ? 0.25 : 1) + whaleCount*180 + min(350, net/500) — single 0.25
 *       even when BOTH capped and on cooldown; volume24hr = round(net); liquidityUsd 0.
 *  WF10 Open-skip: ctx.openMarketIds.has(TRIMMED conditionId) skip; engine IGNORES
 *       ctx.minLiquidity and ctx.starvationMode entirely.
 *  WF11 Theme: inferMarketTheme(m.title) — title ONLY (no description on positions);
 *       'Will Bitcoin...' -> btc, 'Will Trump win the Senate seat?' -> us-politics.
 *  WF12 Runtime boundaries: numeric end_date / condition_id / title THROW TypeError out
 *       of the async fn (rejects); boolean last_event_at/entry_cost/current_price coerce
 *       via toNum then drop at their gates.
 *  WF13 Purity/determinism + signal contract: frozen inputs never mutated, byte-identical
 *       repeats, EXACTLY 18 sorted keys, constants kind='SMART_MONEY' /
 *       strategyArm='smart-money-flow' / alreadyOpen=false / liquidityUsd=0; barrel
 *       re-export reference-identical (toBe).
 */

import { describe, expect, it } from 'vitest';
import { scanSmartMoneyWhaleFlow } from '../poly-western-alpha-whale-flow';
import { scanSmartMoneyWhaleFlow as barrelScanSmartMoneyWhaleFlow } from '../poly-western-alpha';
import { inferMarketTheme } from '../poly-desk-inspector';
import type {
  RawLeaderboardEntry,
  RawWhalePosition,
  ScanContext,
  WesternAlphaSignal,
} from '../poly-western-alpha-types';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0); // 2026-12-14T12:00:00Z
const H = 3_600_000;
const at = (h: number): string => new Date(NOW + h * H).toISOString();

function ctxOf(over: Partial<ScanContext> = {}): ScanContext {
  return {
    now: NOW,
    maxDaysToExpiry: 30,
    minLiquidity: 1000,
    saturatedThemes: new Set<string>(),
    openMarketIds: new Set<string>(),
    cooldownIds: new Set<string>(),
    ...over,
  };
}

/** Default whale position: 0xm1 / YES / entry 3000 / avg 0.5 / cur 0.51 / end +48h / event -6h. */
function P(over: Record<string, unknown> = {}): RawWhalePosition {
  return {
    condition_id: '0xm1',
    title: 'Will Bitcoin close above 100k?',
    status: 'OPEN',
    outcome: 'Yes',
    entry_cost_usdc: 3000,
    avg_price: 0.5,
    current_price: 0.51,
    end_date: at(48),
    last_event_at: Math.floor((NOW - 6 * H) / 1000),
    ...over,
  } as RawWhalePosition;
}

function W(uid: unknown, pnl: unknown = 50_000): RawLeaderboardEntry {
  return { user_id: uid as string, pnl: pnl as number };
}

type RunResult = {
  signals: WesternAlphaSignal[];
  whalesScanned: number;
  positionsInspected: number;
};
type RunOpts = NonNullable<Parameters<typeof scanSmartMoneyWhaleFlow>[1]>;

async function run(
  positionsByWallet: Record<string, RawWhalePosition[]>,
  wallets: RawLeaderboardEntry[],
  opts: RunOpts = {},
  ctxOver: Partial<ScanContext> = {},
): Promise<RunResult> {
  return scanSmartMoneyWhaleFlow(ctxOf(ctxOver), {
    leaderboardFetcher: async () => wallets,
    positionsFetcher: async (w) => positionsByWallet[w] ?? [],
    ...opts,
  });
}

const sum = (r: RunResult): string => r.signals[0]?.alphaSummary ?? '(none)';
const first = (r: RunResult): WesternAlphaSignal => r.signals[0] as WesternAlphaSignal;

// ---------------------------------------------------------------------------
// WF1 — Wallet selection (leaderboard filter, fetcher limit, slice quirks)
// ---------------------------------------------------------------------------
describe('WF1 wallet selection', () => {
  it('WF1a locks the baseline signal shape exactly (18 fields) + scan counters', async () => {
    const r = await run({ '0xw1': [P()] }, [W('0xw1')]);
    expect(r.whalesScanned).toBe(1);
    expect(r.positionsInspected).toBe(1);
    expect(r.signals).toHaveLength(1);
    expect(first(r)).toEqual({
      kind: 'SMART_MONEY',
      strategyArm: 'smart-money-flow',
      conditionId: '0xm1',
      question: 'Will Bitcoin close above 100k?',
      eventTitle: 'Will Bitcoin close above 100k?',
      theme: 'btc',
      themeCapped: false,
      alreadyOpen: false,
      onCooldown: false,
      recommendedSide: 'YES',
      marketMidPrice: 0.51,
      estimatedEdge: 0.07,
      hoursToExpiry: 48,
      velocityBpsPerDay: 350,
      liquidityUsd: 0,
      volume24hr: 3000,
      alphaSummary:
        '1 whale(s) $3,000 net YES (avg=0.500 cur=0.510 decay=+100bps age=6h)',
      rankScore: 536,
    });
  });

  it('WF1b pnl floor 5000 is INCLUSIVE: 5000 keeps, 4999.99 drops, missing drops', async () => {
    const keep = await run({ '0xw1': [P()] }, [W('0xw1', 5000)]);
    expect(keep.whalesScanned).toBe(1);
    expect(keep.signals).toHaveLength(1);
    const below = await run({ '0xw1': [P()] }, [W('0xw1', 4999.99)]);
    expect(below.whalesScanned).toBe(0);
    expect(below.signals).toHaveLength(0);
    const missing = await run({ '0xw1': [P()] }, [{ user_id: '0xw1' }]);
    expect(missing.whalesScanned).toBe(0);
    expect(missing.signals).toHaveLength(0);
  });

  it('WF1c user_id must be a string starting with lowercase 0x: 0X uppercase + numeric drop', async () => {
    const upper = await run({ '0Xw1': [P()] }, [W('0Xw1')]);
    expect(upper.whalesScanned).toBe(0);
    const numeric = await run({}, [W(123)]);
    expect(numeric.whalesScanned).toBe(0);
    expect(numeric.signals).toHaveLength(0);
  });

  it('WF1d fetchLb limit = Math.max(maxWhales + 3, 15): default 15, maxWhales 20 -> 23, maxWhales 0 -> 15', async () => {
    const limits: number[] = [];
    const capture = (maxWhales?: number): RunOpts => ({
      maxWhales,
      leaderboardFetcher: async (l: number) => {
        limits.push(l);
        return [];
      },
    });
    await run({}, [], capture());
    await run({}, [], capture(20));
    await run({}, [], capture(0));
    expect(limits).toEqual([15, 23, 15]);
  });

  it('WF1e maxWhales=0 -> fetchPos NEVER called, whalesScanned 0, positionsInspected 0', async () => {
    let posCalls = 0;
    const r = await scanSmartMoneyWhaleFlow(ctxOf(), {
      leaderboardFetcher: async () => [W('0xw1')],
      positionsFetcher: async () => {
        posCalls++;
        return [P()];
      },
      maxWhales: 0,
    });
    expect(posCalls).toBe(0);
    expect(r.whalesScanned).toBe(0);
    expect(r.positionsInspected).toBe(0);
    expect(r.signals).toHaveLength(0);
  });

  it('WF1f maxWhales=-1 -> slice(0,-1) keeps 2 of 3 wallets (negative-slice quirk)', async () => {
    const r = await run(
      { '0xw1': [P()], '0xw2': [P()], '0xw3': [P()] },
      [W('0xw1'), W('0xw2'), W('0xw3')],
      { maxWhales: -1 },
    );
    // slice(0, -1) drops only the LAST wallet -> 2 scanned, 2 positions inspected,
    // all three positions share cid 0xm1 but only 2 wallets fetched -> yesUsd 6000.
    expect(r.whalesScanned).toBe(2);
    expect(r.positionsInspected).toBe(2);
    expect(r.signals).toHaveLength(1);
    expect(sum(r)).toContain('$6,000');
  });

  it('WF1g fetchPos receives the ORIGINAL-case user_id (agg keys lowercase, fetch keys verbatim)', async () => {
    const seen: string[] = [];
    await scanSmartMoneyWhaleFlow(ctxOf(), {
      leaderboardFetcher: async () => [W('0xABC123')],
      positionsFetcher: async (w: string) => {
        seen.push(w);
        return [P()];
      },
    });
    expect(seen).toEqual(['0xABC123']);
  });

  it('WF1h NO leaderboard dedupe: dup wallet fetched twice, positions double-counted, whaleCount 1 via Set', async () => {
    const r = await run({ '0xw1': [P()] }, [W('0xw1'), W('0xw1')]);
    expect(r.whalesScanned).toBe(2);
    expect(r.positionsInspected).toBe(2);
    expect(r.signals).toHaveLength(1);
    // yesUsd 3000 + 3000 = 6000 (net), but yesWallets Set collapses to 1 wallet.
    expect(sum(r)).toContain('$6,000');
    expect(sum(r)).toContain('1 whale(s)');
  });
});

// ---------------------------------------------------------------------------
// WF2 — Position status / outcome / condition gates
// ---------------------------------------------------------------------------
describe('WF2 position gates', () => {
  it('WF2a status String(??empty).toUpperCase()===OPEN with NO trim: OPEN/open keep, " OPEN "/missing/CLOSED/1 drop', async () => {
    for (const st of ['OPEN', 'open']) {
      const r = await run({ '0xw1': [P({ status: st })] }, [W('0xw1')]);
      expect(r.signals, `status=${st}`).toHaveLength(1);
    }
    for (const st of [' OPEN ', undefined, 'CLOSED', 1]) {
      const r = await run({ '0xw1': [P({ status: st })] }, [W('0xw1')]);
      expect(r.signals, `status=${JSON.stringify(st)}`).toHaveLength(0);
      // positionsInspected counts PRE-gate -> still 1.
      expect(r.positionsInspected).toBe(1);
    }
  });

  it('WF2b outcome trim+lowercase must be exactly yes/no: Yes/YES/" yes "/No/no keep, up/missing/empty drop', async () => {
    for (const oc of ['Yes', 'YES', ' yes ', 'No', 'no']) {
      const r = await run({ '0xw1': [P({ outcome: oc })] }, [W('0xw1')]);
      expect(r.signals, `outcome=${JSON.stringify(oc)}`).toHaveLength(1);
    }
    for (const oc of ['up', undefined, '']) {
      const r = await run({ '0xw1': [P({ outcome: oc })] }, [W('0xw1')]);
      expect(r.signals, `outcome=${JSON.stringify(oc)}`).toHaveLength(0);
    }
  });

  it('WF2c condition_id "  " is truthy -> passes !cid gate, trims to "" signal conditionId', async () => {
    const r = await run({ '0xw1': [P({ condition_id: '  ' })] }, [W('0xw1')]);
    expect(r.signals).toHaveLength(1);
    expect(first(r).conditionId).toBe('');
  });

  it('WF2d positionsInspected counts PRE-gate: 3 positions (CLOSED/up/valid) -> inspected 3, signal 1', async () => {
    const r = await run(
      { '0xw1': [P({ status: 'CLOSED' }), P({ outcome: 'up' }), P()] },
      [W('0xw1')],
    );
    expect(r.positionsInspected).toBe(3);
    expect(r.signals).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// WF3 — Entry-cost floor + price band
// ---------------------------------------------------------------------------
describe('WF3 entry cost + price band', () => {
  it('WF3a entry floor isolated via minWhaleEntryUsd=3000: 2999.99 drops, 3000 keeps (inclusive)', async () => {
    const below = await run(
      { '0xw1': [P({ entry_cost_usdc: 2999.99 })] },
      [W('0xw1')],
      { minWhaleEntryUsd: 3000 },
    );
    expect(below.signals).toHaveLength(0);
    const exact = await run(
      { '0xw1': [P({ entry_cost_usdc: 3000 })] },
      [W('0xw1')],
      { minWhaleEntryUsd: 3000 },
    );
    expect(exact.signals).toHaveLength(1);
  });

  it('WF3b entry missing -> toNum ?? 0 -> default floor drops, but min=0 KEEPS (whaleCount 1 vs 2)', async () => {
    // Two DISTINCT wallets on the same cid: w1 entry 3000 (passes default floor),
    // w2 entry missing (-> 0). Default min 1500 drops w2 -> 1 whale. min=0 keeps w2
    // (0 < 0 is false) -> 2 whales, but w2 adds 0 to yesUsd so net stays 3000.
    const twoW = { '0xw1': [P()], '0xw2': [P({ entry_cost_usdc: undefined })] };
    const def = await run(twoW, [W('0xw1'), W('0xw2')]);
    expect(sum(def)).toContain('1 whale(s) $3,000');
    const zero = await run(twoW, [W('0xw1'), W('0xw2')], { minWhaleEntryUsd: 0 });
    expect(sum(zero)).toContain('2 whale(s) $3,000');
  });

  it('WF3c entry coerces strings; boolean true -> toNum 1 -> below default floor drops', async () => {
    const str = await run({ '0xw1': [P({ entry_cost_usdc: '3000' })] }, [W('0xw1')]);
    expect(str.signals).toHaveLength(1);
    const bool = await run({ '0xw1': [P({ entry_cost_usdc: true })] }, [W('0xw1')]);
    expect(bool.signals).toHaveLength(0);
  });

  it('WF3d avg_price null drops; avg=0 passes position gate but decay gate drops (5100bps > 250); avg "0.5" OK', async () => {
    const miss = await run({ '0xw1': [P({ avg_price: undefined })] }, [W('0xw1')]);
    expect(miss.signals).toHaveLength(0);
    const nan = await run({ '0xw1': [P({ avg_price: 'abc' })] }, [W('0xw1')]);
    expect(nan.signals).toHaveLength(0);
    // avg=0: avgEntry 0, curSidePrice 0.51 -> decay round(0.51*1e4)=5100 > 250 -> drop.
    const zero = await run({ '0xw1': [P({ avg_price: 0 })] }, [W('0xw1')]);
    expect(zero.signals).toHaveLength(0);
    const str = await run({ '0xw1': [P({ avg_price: '0.5' })] }, [W('0xw1')]);
    expect(str.signals).toHaveLength(1);
  });

  it('WF3e current_price band [0.08,0.92] INCLUSIVE with decay-safe avg (band isolated from decay gate)', async () => {
    // (cur, avg) pairs chosen so decay stays within [-350,250] -> only the band can drop.
    const lo = await run({ '0xw1': [P({ current_price: 0.08, avg_price: 0.085 })] }, [W('0xw1')]);
    expect(lo.signals).toHaveLength(1);
    expect(first(lo).estimatedEdge).toBe(0.075);
    const loOut = await run({ '0xw1': [P({ current_price: 0.0799, avg_price: 0.085 })] }, [W('0xw1')]);
    expect(loOut.signals).toHaveLength(0);
    const hi = await run({ '0xw1': [P({ current_price: 0.92, avg_price: 0.915 })] }, [W('0xw1')]);
    expect(hi.signals).toHaveLength(1);
    expect(first(hi).estimatedEdge).toBe(0.07);
    const hiOut = await run({ '0xw1': [P({ current_price: 0.9201, avg_price: 0.915 })] }, [W('0xw1')]);
    expect(hiOut.signals).toHaveLength(0);
  });

  it('WF3f current_price coerces strings; boolean true -> toNum 1 -> above band drops', async () => {
    const str = await run({ '0xw1': [P({ current_price: '0.51' })] }, [W('0xw1')]);
    expect(str.signals).toHaveLength(1);
    const bool = await run({ '0xw1': [P({ current_price: true })] }, [W('0xw1')]);
    expect(bool.signals).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// WF4 — Expiry window + toFixed(1) rounding interaction
// ---------------------------------------------------------------------------
describe('WF4 expiry window', () => {
  it('WF4a end_date missing/empty/whitespace/garbage -> NaN -> drop', async () => {
    for (const ed of [undefined, '', '  ', 'garbage']) {
      const r = await run({ '0xw1': [P({ end_date: ed })] }, [W('0xw1')]);
      expect(r.signals, `end=${JSON.stringify(ed)}`).toHaveLength(0);
    }
  });

  it('WF4b endMs <= now drops STRICTLY: at(0) and at(-1) both drop', async () => {
    const now = await run({ '0xw1': [P({ end_date: at(0) })] }, [W('0xw1')]);
    expect(now.signals).toHaveLength(0);
    const past = await run({ '0xw1': [P({ end_date: at(-1) })] }, [W('0xw1')]);
    expect(past.signals).toHaveLength(0);
  });

  it('WF4c toFixed(1) BEFORE the <=2 gate: 2.0->"2.0" drop, 2.04->"2.0" drop, 2.06->"2.1" keep', async () => {
    const t2 = await run({ '0xw1': [P({ end_date: at(2.0) })] }, [W('0xw1')]);
    expect(t2.signals).toHaveLength(0);
    const t204 = await run({ '0xw1': [P({ end_date: at(2.04) })] }, [W('0xw1')]);
    expect(t204.signals).toHaveLength(0);
    const t206 = await run({ '0xw1': [P({ end_date: at(2.06) })] }, [W('0xw1')]);
    expect(t206.signals).toHaveLength(1);
    expect(first(t206).hoursToExpiry).toBe(2.1);
  });

  it('WF4d maxDaysToExpiry boundary at h48: maxDays 2 keeps (2>2 false), 1.99 drops', async () => {
    const keep = await run({ '0xw1': [P({ end_date: at(48) })] }, [W('0xw1')], {}, { maxDaysToExpiry: 2 });
    expect(keep.signals).toHaveLength(1);
    const drop = await run({ '0xw1': [P({ end_date: at(48) })] }, [W('0xw1')], {}, { maxDaysToExpiry: 1.99 });
    expect(drop.signals).toHaveLength(0);
  });

  it('WF4e hoursToExpiry rounding: at(47.96) -> 48, at(3) -> 3', async () => {
    const r4796 = await run({ '0xw1': [P({ end_date: at(47.96) })] }, [W('0xw1')]);
    expect(first(r4796).hoursToExpiry).toBe(48);
    const r3 = await run({ '0xw1': [P({ end_date: at(3) })] }, [W('0xw1')]);
    expect(first(r3).hoursToExpiry).toBe(3);
  });

  it('WF4f numeric end_date THROWS TypeError out of the async fn (rejects)', async () => {
    await expect(
      run({ '0xw1': [P({ end_date: 5 })] }, [W('0xw1')]),
    ).rejects.toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// WF5 — last_event_at freshness heuristic
// ---------------------------------------------------------------------------
describe('WF5 freshness heuristic', () => {
  it('WF5a sec/ms/ISO/ISO-spaced all -> age 6h keep', async () => {
    const cases: unknown[] = [
      Math.floor((NOW - 6 * H) / 1000), // seconds
      NOW - 6 * H, // ms
      new Date(NOW - 6 * H).toISOString(), // ISO
      `  ${new Date(NOW - 6 * H).toISOString()}  `, // ISO spaced
    ];
    for (const v of cases) {
      const r = await run({ '0xw1': [P({ last_event_at: v })] }, [W('0xw1')]);
      expect(r.signals, `last_event=${String(v)}`).toHaveLength(1);
      expect(sum(r)).toContain('age=6h');
    }
  });

  it('WF5b 0/negative/NaN-str/empty/missing/boolean-true all drop', async () => {
    for (const v of [0, -5, 'abc', '', undefined, true]) {
      const r = await run({ '0xw1': [P({ last_event_at: v })] }, [W('0xw1')]);
      expect(r.signals, `last_event=${String(v)}`).toHaveLength(0);
    }
  });

  it('WF5c future event clamps age to 0 (Math.max(0, ...)) and keeps', async () => {
    const r = await run(
      { '0xw1': [P({ last_event_at: Math.floor((NOW + 10 * H) / 1000) })] },
      [W('0xw1')],
    );
    expect(r.signals).toHaveLength(1);
    expect(sum(r)).toContain('age=0h');
  });

  it('WF5d <1e12 sec-path quirk: 1e12-1 -> *1000 -> far future -> age 0 keep; 1e12 -> ms-path -> year 2001 -> too old drop', async () => {
    const secPath = await run({ '0xw1': [P({ last_event_at: 1e12 - 1 })] }, [W('0xw1')]);
    expect(secPath.signals).toHaveLength(1);
    expect(sum(secPath)).toContain('age=0h');
    const msPath = await run({ '0xw1': [P({ last_event_at: 1e12 })] }, [W('0xw1')]);
    expect(msPath.signals).toHaveLength(0);
  });

  it('WF5e age 72h exact keeps (age=72h), 72h+1s drops, 72.04h drops', async () => {
    const exact = await run({ '0xw1': [P({ last_event_at: NOW - 72 * H })] }, [W('0xw1')]);
    expect(exact.signals).toHaveLength(1);
    expect(sum(exact)).toContain('age=72h');
    const plus1s = await run({ '0xw1': [P({ last_event_at: NOW - 72 * H - 1000 })] }, [W('0xw1')]);
    expect(plus1s.signals).toHaveLength(0);
    const r7204 = await run({ '0xw1': [P({ last_event_at: NOW - 72.04 * H })] }, [W('0xw1')]);
    expect(r7204.signals).toHaveLength(0);
  });

  it('WF5f maxWhaleEventAgeHours=100: age 100h keeps, 100h+1s drops', async () => {
    const keep = await run(
      { '0xw1': [P({ last_event_at: NOW - 100 * H })] },
      [W('0xw1')],
      { maxWhaleEventAgeHours: 100 },
    );
    expect(keep.signals).toHaveLength(1);
    const drop = await run(
      { '0xw1': [P({ last_event_at: NOW - 100 * H - 1000 })] },
      [W('0xw1')],
      { maxWhaleEventAgeHours: 100 },
    );
    expect(drop.signals).toHaveLength(0);
  });

  it('WF5g summary age = Math.round: 6.4h -> "6h", 6.6h -> "7h"', async () => {
    const a = await run({ '0xw1': [P({ last_event_at: NOW - 6.4 * H })] }, [W('0xw1')]);
    expect(sum(a)).toContain('age=6h');
    const b = await run({ '0xw1': [P({ last_event_at: NOW - 6.6 * H })] }, [W('0xw1')]);
    expect(sum(b)).toContain('age=7h');
  });
});

// ---------------------------------------------------------------------------
// WF6 — Aggregation semantics (first-position-wins, min-age, title fallback)
// ---------------------------------------------------------------------------
describe('WF6 aggregation', () => {
  it('WF6a first-position-wins for title/currentYesPrice/hoursToExpiry; later positions only add usd', async () => {
    const r = await run(
      {
        '0xw1': [
          P({ current_price: 0.51, end_date: at(48), title: 'First Title' }),
          P({ current_price: 0.6, end_date: at(100), title: 'Second Title' }),
        ],
      },
      [W('0xw1')],
    );
    const s = first(r);
    // Both YES entry 3000 -> yesUsd 6000 (net), but mid/hTE/title come from FIRST position.
    expect(s.marketMidPrice).toBe(0.51);
    expect(s.hoursToExpiry).toBe(48);
    expect(s.question).toBe('First Title');
    expect(s.eventTitle).toBe('First Title');
    expect(sum(r)).toContain('$6,000');
    expect(sum(r)).toContain('cur=0.510');
  });

  it('WF6b latestAgeHours = MIN across positions (20h & 2h -> "2h")', async () => {
    const r = await run(
      {
        '0xw1': [
          P({ last_event_at: NOW - 20 * H }),
          P({ last_event_at: NOW - 2 * H }),
        ],
      },
      [W('0xw1')],
    );
    expect(sum(r)).toContain('age=2h');
  });

  it('WF6c title missing -> cid fallback (question=eventTitle=cid, theme "other"); title "   " -> question ""', async () => {
    const fallback = await run(
      { '0xw1': [P({ title: undefined, condition_id: '0xfallback-cid' })] },
      [W('0xw1')],
    );
    const s = first(fallback);
    expect(s.question).toBe('0xfallback-cid');
    expect(s.eventTitle).toBe('0xfallback-cid');
    expect(s.theme).toBe('other');
    // '   ' is truthy -> ('   ').trim() === '' -> question '' (cid NOT used as fallback).
    const ws = await run({ '0xw1': [P({ title: '   ' })] }, [W('0xw1')]);
    expect(first(ws).question).toBe('');
  });

  it('WF6d numeric title THROWS TypeError; numeric condition_id THROWS TypeError', async () => {
    await expect(run({ '0xw1': [P({ title: 5 })] }, [W('0xw1')])).rejects.toThrow(TypeError);
    await expect(run({ '0xw1': [P({ condition_id: 5 })] }, [W('0xw1')])).rejects.toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// WF7 — Dominance + conviction gates
// ---------------------------------------------------------------------------
describe('WF7 dominance + conviction', () => {
  it('WF7a net conviction floor 2500 INCLUSIVE: 2500 keeps ($2,500), 2499.99 drops', async () => {
    // both entries >= default floor 1500 so the entry gate cannot mask the net gate.
    const keep = await run(
      { '0xw1': [P({ entry_cost_usdc: 4000 }), P({ outcome: 'No', entry_cost_usdc: 1500, current_price: 0.49 })] },
      [W('0xw1')],
    );
    expect(keep.signals).toHaveLength(1);
    expect(sum(keep)).toContain('$2,500');
    const drop = await run(
      { '0xw1': [P({ entry_cost_usdc: 4000 }), P({ outcome: 'No', entry_cost_usdc: 1500.01, current_price: 0.49 })] },
      [W('0xw1')],
    );
    expect(drop.signals).toHaveLength(0);
  });

  it('WF7b opposing 0 -> max(1,0)=1 -> dominant 2500 alone keeps', async () => {
    const r = await run({ '0xw1': [P({ entry_cost_usdc: 2500 })] }, [W('0xw1')]);
    expect(r.signals).toHaveLength(1);
    expect(sum(r)).toContain('$2,500');
  });

  it('WF7c ratio gate dom >= 2.5*opp INCLUSIVE: 6000/2400 keeps ($3,600), 6000/2401 drops', async () => {
    const keep = await run(
      { '0xw1': [P({ entry_cost_usdc: 6000 }), P({ outcome: 'No', entry_cost_usdc: 2400, current_price: 0.49 })] },
      [W('0xw1')],
    );
    expect(keep.signals).toHaveLength(1);
    expect(sum(keep)).toContain('$3,600');
    const drop = await run(
      { '0xw1': [P({ entry_cost_usdc: 6000 }), P({ outcome: 'No', entry_cost_usdc: 2401, current_price: 0.49 })] },
      [W('0xw1')],
    );
    expect(drop.signals).toHaveLength(0);
  });

  it('WF7d tie yes==no -> YES-preferred is MASKED by the net gate (net 0 < 2500 drops)', async () => {
    const r = await run(
      { '0xw1': [P({ entry_cost_usdc: 3000 }), P({ outcome: 'No', entry_cost_usdc: 3000, current_price: 0.49 })] },
      [W('0xw1')],
    );
    expect(r.signals).toHaveLength(0);
  });

  it('WF7e NO-dominant: yes 2000 / no 6000 -> NO, mid 0.49, decay -100, $4,000', async () => {
    const r = await run(
      { '0xw1': [P({ outcome: 'Yes', entry_cost_usdc: 2000 }), P({ outcome: 'No', entry_cost_usdc: 6000, current_price: 0.49 })] },
      [W('0xw1')],
    );
    const s = first(r);
    expect(s.recommendedSide).toBe('NO');
    expect(s.marketMidPrice).toBe(0.49);
    expect(sum(r)).toContain('$4,000');
    expect(sum(r)).toContain('net NO');
    expect(sum(r)).toContain('decay=-100bps');
  });

  it('WF7f whaleCount counts DOMINANT-side wallets only: 2 NO wallets -> "2 whale(s)", rank 847', async () => {
    const r = await run(
      {
        '0xw1': [P({ outcome: 'No', entry_cost_usdc: 4000, current_price: 0.49 })],
        '0xw2': [P({ outcome: 'No', entry_cost_usdc: 2000, current_price: 0.49 })],
      },
      [W('0xw1'), W('0xw2')],
    );
    expect(sum(r)).toContain('2 whale(s) $6,000');
    expect(first(r).rankScore).toBe(847);
  });

  it('WF7g same wallet on BOTH sides counted once on dominant side (whaleCount 1)', async () => {
    const r = await run(
      { '0xw1': [P({ entry_cost_usdc: 5000 }), P({ outcome: 'No', entry_cost_usdc: 2000, current_price: 0.49 })] },
      [W('0xw1')],
    );
    expect(sum(r)).toContain('1 whale(s) $3,000');
  });
});

// ---------------------------------------------------------------------------
// WF8 — Alpha-decay guard [-350, +250] bps
// ---------------------------------------------------------------------------
describe('WF8 alpha-decay guard', () => {
  it('WF8a lower bound -350 INCLUSIVE: decay -350 keeps (edge 0.105), -351 drops', async () => {
    const keep = await run({ '0xw1': [P({ current_price: 0.465, avg_price: 0.5 })] }, [W('0xw1')]);
    expect(keep.signals).toHaveLength(1);
    expect(first(keep).estimatedEdge).toBe(0.105);
    expect(sum(keep)).toContain('decay=-350bps');
    const drop = await run({ '0xw1': [P({ current_price: 0.4649, avg_price: 0.5 })] }, [W('0xw1')]);
    expect(drop.signals).toHaveLength(0);
  });

  it('WF8b upper bound +250 INCLUSIVE: decay +250 keeps (edge 0.07), +251 drops', async () => {
    const keep = await run({ '0xw1': [P({ current_price: 0.525, avg_price: 0.5 })] }, [W('0xw1')]);
    expect(keep.signals).toHaveLength(1);
    expect(first(keep).estimatedEdge).toBe(0.07);
    expect(sum(keep)).toContain('decay=+250bps');
    const drop = await run({ '0xw1': [P({ current_price: 0.5251, avg_price: 0.5 })] }, [W('0xw1')]);
    expect(drop.signals).toHaveLength(0);
  });

  it('WF8c decay -349 keeps (edge 0.1049) — just inside the lower bound', async () => {
    const r = await run({ '0xw1': [P({ current_price: 0.4651, avg_price: 0.5 })] }, [W('0xw1')]);
    expect(r.signals).toHaveLength(1);
    expect(first(r).estimatedEdge).toBe(0.1049);
  });

  it('WF8d estEdge net contribution caps at +0.05: net 100k -> edge 0.105; net 400k w/ decay -350 -> 0.14 cap', async () => {
    // net 100k -> min(0.05, 0.5)=0.05; decay 0 -> 0.055+0.05 = 0.105.
    const n100k = await run(
      { '0xw1': [P({ entry_cost_usdc: 100_000, current_price: 0.5, avg_price: 0.5 })] },
      [W('0xw1')],
    );
    expect(first(n100k).estimatedEdge).toBe(0.105);
    // net 400k -> min(0.05, 2)=0.05; decay -350 -> +0.035 -> 0.14 cap.
    const n400k = await run(
      { '0xw1': [P({ entry_cost_usdc: 400_000, current_price: 0.465, avg_price: 0.5 })] },
      [W('0xw1')],
    );
    expect(first(n400k).estimatedEdge).toBe(0.14);
  });
});

// ---------------------------------------------------------------------------
// WF9 — velocity / rankScore / volume math
// ---------------------------------------------------------------------------
describe('WF9 velocity + rank math', () => {
  it('WF9a days floor 0.25: h3 -> vel 2800 (edge 0.07 / 0.25)', async () => {
    const r = await run({ '0xw1': [P({ end_date: at(3) })] }, [W('0xw1')]);
    expect(first(r).hoursToExpiry).toBe(3);
    expect(first(r).velocityBpsPerDay).toBe(2800);
    expect(first(r).estimatedEdge).toBe(0.07);
  });

  it('WF9b days = h/24 for h>=6: h6 -> vel 2800, h7 -> vel 2400', async () => {
    const h6 = await run({ '0xw1': [P({ end_date: at(6) })] }, [W('0xw1')]);
    expect(first(h6).velocityBpsPerDay).toBe(2800);
    const h7 = await run({ '0xw1': [P({ end_date: at(7) })] }, [W('0xw1')]);
    expect(first(h7).velocityBpsPerDay).toBe(2400);
  });

  it('WF9c rankScore baseline 536 = vel 350 + whaleCount 1*180 + min(350, net/500=6)', async () => {
    const r = await run({ '0xw1': [P()] }, [W('0xw1')]);
    expect(first(r).velocityBpsPerDay).toBe(350);
    expect(first(r).rankScore).toBe(536);
  });

  it('WF9d capped/cd each apply a SINGLE 0.25 multiplier (baseline 536 -> 273.5), even when BOTH', async () => {
    const capped = await run({ '0xw1': [P()] }, [W('0xw1')], {}, { saturatedThemes: new Set(['btc']) });
    expect(first(capped).themeCapped).toBe(true);
    expect(first(capped).rankScore).toBe(273.5); // 350*0.25 + 180 + 6
    const cd = await run({ '0xw1': [P()] }, [W('0xw1')], {}, { cooldownIds: new Set(['0xm1']) });
    expect(first(cd).onCooldown).toBe(true);
    expect(first(cd).rankScore).toBe(273.5);
    const both = await run(
      { '0xw1': [P()] },
      [W('0xw1')],
      {},
      { saturatedThemes: new Set(['btc']), cooldownIds: new Set(['0xm1']) },
    );
    expect(first(both).rankScore).toBe(273.5); // NOT 350*0.0625
  });

  it('WF9e rankScore with decay -350 (vel 525): uncapped 711, capped 317.25', async () => {
    const uncapped = await run({ '0xw1': [P({ current_price: 0.465, avg_price: 0.5 })] }, [W('0xw1')]);
    expect(first(uncapped).velocityBpsPerDay).toBe(525);
    expect(first(uncapped).rankScore).toBe(711); // 525 + 180 + 6
    const capped = await run(
      { '0xw1': [P({ current_price: 0.465, avg_price: 0.5 })] },
      [W('0xw1')],
      {},
      { saturatedThemes: new Set(['btc']) },
    );
    expect(first(capped).rankScore).toBe(317.25); // 525*0.25 + 180 + 6
  });

  it('WF9f volume24hr = round(net), liquidityUsd always 0', async () => {
    const r = await run({ '0xw1': [P({ entry_cost_usdc: 3000.6 })] }, [W('0xw1')]);
    expect(first(r).volume24hr).toBe(3001);
    expect(first(r).liquidityUsd).toBe(0);
  });

  it('WF9g locale-formatted big net: $1,234,567 in summary, volume24hr 1234567', async () => {
    const r = await run({ '0xw1': [P({ entry_cost_usdc: 1_234_567 })] }, [W('0xw1')]);
    expect(sum(r)).toContain('$1,234,567');
    expect(first(r).volume24hr).toBe(1234567);
  });
});

// ---------------------------------------------------------------------------
// WF10 — open-market skip + ctx-field non-use
// ---------------------------------------------------------------------------
describe('WF10 open-skip + ctx non-use', () => {
  it('WF10a openMarketIds skip compares the TRIMMED conditionId: "  0xm1  " skipped by {"0xm1"}', async () => {
    const trimmed = await run(
      { '0xw1': [P({ condition_id: '  0xm1  ' })] },
      [W('0xw1')],
      {},
      { openMarketIds: new Set(['0xm1']) },
    );
    expect(trimmed.signals).toHaveLength(0);
    const exact = await run({ '0xw1': [P()] }, [W('0xw1')], {}, { openMarketIds: new Set(['0xm1']) });
    expect(exact.signals).toHaveLength(0);
  });

  it('WF10b engine IGNORES ctx.minLiquidity and ctx.starvationMode entirely', async () => {
    const r = await run(
      { '0xw1': [P()] },
      [W('0xw1')],
      {},
      { minLiquidity: 999_999_999, starvationMode: true },
    );
    expect(r.signals).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// WF11 — Theme inference (title only)
// ---------------------------------------------------------------------------
describe('WF11 theme inference', () => {
  it('WF11a theme from title ONLY: "Will Bitcoin..." -> btc, "Will Trump win the Senate seat?" -> us-politics', async () => {
    const btc = await run({ '0xw1': [P()] }, [W('0xw1')]);
    expect(first(btc).theme).toBe('btc');
    const politics = await run(
      { '0xw1': [P({ title: 'Will Trump win the Senate seat?' })] },
      [W('0xw1')],
    );
    expect(first(politics).theme).toBe('us-politics');
  });

  it('WF11b engine theme matches inferMarketTheme(title) reference (title-only, no description)', () => {
    expect(inferMarketTheme('Will Bitcoin close above 100k?')).toBe('btc');
    expect(inferMarketTheme('0xfallback-cid')).toBe('other');
  });
});

// ---------------------------------------------------------------------------
// WF12 — Non-string runtime boundaries
// ---------------------------------------------------------------------------
describe('WF12 runtime boundaries', () => {
  it('WF12a numeric end_date / condition_id / title each THROW TypeError (rejects, not silent drop)', async () => {
    await expect(run({ '0xw1': [P({ end_date: 5 })] }, [W('0xw1')])).rejects.toThrow(TypeError);
    await expect(run({ '0xw1': [P({ condition_id: 5 })] }, [W('0xw1')])).rejects.toThrow(TypeError);
    await expect(run({ '0xw1': [P({ title: 5 })] }, [W('0xw1')])).rejects.toThrow(TypeError);
  });

  it('WF12b boolean last_event_at/entry_cost/current_price coerce via toNum then drop at their gates', async () => {
    // last_event true -> toNum 1 -> sec path -> 1000ms -> age huge -> drop.
    const le = await run({ '0xw1': [P({ last_event_at: true })] }, [W('0xw1')]);
    expect(le.signals).toHaveLength(0);
    // entry true -> toNum 1 -> 1 < 1500 -> drop.
    const ec = await run({ '0xw1': [P({ entry_cost_usdc: true })] }, [W('0xw1')]);
    expect(ec.signals).toHaveLength(0);
    // cur true -> toNum 1 -> 1 > 0.92 -> drop.
    const cp = await run({ '0xw1': [P({ current_price: true })] }, [W('0xw1')]);
    expect(cp.signals).toHaveLength(0);
  });

  it('WF12c rejected position-fetch is skipped with index-aligned wallet mapping (no crash)', async () => {
    const r = await scanSmartMoneyWhaleFlow(ctxOf(), {
      leaderboardFetcher: async () => [W('0xw1'), W('0xw2')],
      positionsFetcher: async (w: string) => {
        if (w === '0xw1') throw new Error('boom');
        return [P()];
      },
    });
    expect(r.whalesScanned).toBe(2);
    expect(r.positionsInspected).toBe(1); // only w2 fulfilled
    expect(r.signals).toHaveLength(1);
    expect(first(r).conditionId).toBe('0xm1');
  });
});

// ---------------------------------------------------------------------------
// WF13 — Purity / determinism / signal contract / export parity
// ---------------------------------------------------------------------------
describe('WF13 purity + contract', () => {
  it('WF13a frozen inputs never mutated + byte-identical repeats', async () => {
    const frozenPos = Object.freeze([Object.freeze(P())]);
    const ctx = Object.freeze(ctxOf());
    const opts = {
      leaderboardFetcher: async () => Object.freeze([Object.freeze(W('0xw1'))]),
      positionsFetcher: async () => frozenPos,
    };
    const r1 = await scanSmartMoneyWhaleFlow(ctx, opts);
    const r2 = await scanSmartMoneyWhaleFlow(ctx, opts);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    expect(r1.signals).toHaveLength(1);
  });

  it('WF13b signal has EXACTLY 18 sorted keys + constant fields', async () => {
    const r = await run({ '0xw1': [P()] }, [W('0xw1')]);
    const s = first(r);
    expect(Object.keys(s).sort()).toEqual([
      'alphaSummary',
      'alreadyOpen',
      'conditionId',
      'estimatedEdge',
      'eventTitle',
      'hoursToExpiry',
      'kind',
      'liquidityUsd',
      'marketMidPrice',
      'onCooldown',
      'question',
      'rankScore',
      'recommendedSide',
      'strategyArm',
      'theme',
      'themeCapped',
      'velocityBpsPerDay',
      'volume24hr',
    ]);
    expect(s.kind).toBe('SMART_MONEY');
    expect(s.strategyArm).toBe('smart-money-flow');
    expect(s.alreadyOpen).toBe(false);
    expect(s.liquidityUsd).toBe(0);
  });

  it('WF13c NO-side curYesPrice double-rounding: cur 0.3333 -> mid 0.3333; cur 0.33335 -> mid 0.3333', async () => {
    const a = await run(
      { '0xw1': [P({ outcome: 'No', current_price: 0.3333, avg_price: 0.3333, entry_cost_usdc: 3000 })] },
      [W('0xw1')],
    );
    expect(first(a).marketMidPrice).toBe(0.3333);
    const b = await run(
      { '0xw1': [P({ outcome: 'No', current_price: 0.33335, avg_price: 0.3333, entry_cost_usdc: 3000 })] },
      [W('0xw1')],
    );
    expect(first(b).marketMidPrice).toBe(0.3333);
  });

  it('WF13d avg/cur toFixed(3) formatting: avg 0.33333 -> "0.333", decay -0.3 -> "+0bps"', async () => {
    const r = await run(
      { '0xw1': [P({ avg_price: 0.33333, current_price: 0.3333 })] },
      [W('0xw1')],
    );
    expect(sum(r)).toContain('avg=0.333');
    expect(sum(r)).toContain('cur=0.333');
    expect(sum(r)).toContain('decay=+0bps');
  });

  it('WF13e barrel re-export is reference-identical (toBe) to the direct module export', () => {
    expect(barrelScanSmartMoneyWhaleFlow).toBe(scanSmartMoneyWhaleFlow);
  });
});
