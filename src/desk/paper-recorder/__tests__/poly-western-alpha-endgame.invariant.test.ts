/**
 * poly-western-alpha-endgame.invariant.test.ts — Invariant & Property Tests for
 * Engine 3: High-Velocity Low-UMA Endgame Bonds (poly-western-alpha-endgame.ts →
 * scanHighVelocityEndgame).
 *
 * EVERGREEN-INVARIANT-POLY-WESTERN-ALPHA-ENDGAME: hunt implicit invariants &
 * counterexamples. Complements the happy-path coverage in poly-western-alpha.test.ts;
 * this file locks the ENGINE-level gate chain: the expiry window and its
 * toFixed(1) rounding interaction, the daily-resolving window discriminators, the
 * wave-74/wave-86 starvation floor matrix, the spread gate (incl. null-book
 * bypass), the YES/NO side bands and favoredAsk derivation, the ask ceilings, the
 * deviation gate's raw-float quirk, velocity/edge/rank math, the UMA trap gate
 * (flag-presence drops vs risk levels), ordering/dedup/open-skip/eventTitle
 * semantics, the upstream parseBinaryMarket gates that mask at engine level,
 * theme-inference boundaries, and purity/determinism + barrel parity.
 *
 * All expectations below were empirically verified against the live
 * implementation (probe4/probe5 ground-truth capture, 2026-12-14) BEFORE being
 * locked — every fixture is deviation-safe so each probe isolates exactly one gate.
 *
 * Locks down (code loci in poly-western-alpha-endgame.ts / poly-western-alpha-parse.ts):
 *  EV1  Expiry window: hoursToExpiry = Number(((endMs-now)/3.6e6).toFixed(1)); engine
 *       keeps 3 <= h <= 168. Raw 2.96h -> "3.0" KEEP (vel 4000 via days floor 0.25,
 *       MEDIUM-UMA via IMMINENT_EXPIRY_24H); raw 2.94h -> "2.9" engine-DROP; raw
 *       168.04h -> "168.0" KEEP; raw 168.05h -> "168.1" DROP; parse gate h <= 2 kills
 *       raw 2.0/2.04 ("2.0" <= 2) BEFORE the engine window.
 *  EV2  Daily-resolving window [24,72] INCLUSIVE via two discriminators: spread 0.04
 *       (daily threshold 0.05 KEEP / non-daily 0.03 DROP) and ask ceiling (daily
 *       0.965 / non-daily 0.955). h=72.04 -> toFixed(1) "72.0" still daily; h=72.1
 *       -> "72.1" non-daily DROP on spread.
 *  EV3  Starvation floor matrix (wave 74 + wave 86): daily floor 5000 liq/vol;
 *       deep starvation (starvationMode === true STRICT && ctx.minLiquidity <= 3000)
 *       deepens daily floor to 2500 and REPLACES the ctx floor; non-daily keeps
 *       max(ctx,5000) liq / 10000 vol; starvationMode 'true'/1 -> NOT deep.
 *  EV4  Spread gate: daily > 0.05 DROP / non-daily > 0.03 DROP (strict >, exact
 *       threshold KEEP); spread === null (crossed book, missing book, one-sided,
 *       out-of-range quote, string quote via toNum) BYPASSES the gate entirely.
 *  EV5  Side bands: YES band yesMid [0.8,0.94] fav = bestAsk ?? yesMid; NO band
 *       yesMid [0.06,0.2] fav = bestBid !== null ? round4(1-bestBid) : noMid;
 *       fav <= 0.5 strict DROP; dead-zone 0.5 DROP; noMid fallback when raw NO price
 *       invalid (0.997/>=0.995 or NaN) -> 1-yesMid; invalid yesMid 0.997 -> parse null.
 *  EV6  Ask ceilings: daily fav >= 0.965 DROP (0.9649 KEEP), non-daily >= 0.955 DROP
 *       (0.9549 KEEP); ask 0.96 daily KEEP vs non-daily DROP is the discriminator.
 *  EV7  Deviation gate on RAW floats: Math.abs(fav - sideMid) > 0.05 DROP. Float
 *       quirk: 0.9-0.85 = 0.050000000000000044 > 0.05 -> ask 0.9 vs mid 0.85 DROPS
 *       despite "exact 0.05"; 0.8999 vs 0.85 KEEP (0.0499); NO side: bid 0.10 ->
 *       fav 0.90 float-DROP, bid 0.11 -> fav 0.89 KEEP.
 *  EV8  Velocity math: netUpTo97 = max(0.02, round4(0.97-fav)); days = max(0.25, h/24);
 *       vel = round(net*10000/days) (half-up: 100.5 -> 101); edge floor 0.02 kicks in
 *       at ask >= 0.9501; rankScore = vel * (capped||cd ? 0.25 : 1) — single 0.25 even
 *       when BOTH capped and on cooldown (101*0.25 = 25.25 float artifact locked).
 *  EV9  UMA gate: engine drops HIGH risk OR any INTRADAY_CANDLE_TOUCH /
 *       MULTI_CONDITION_OR_INDEX flag regardless of level; IMMINENT_EXPIRY_24H is
 *       inclusive (0 < ms <= 24h) and only raises to MEDIUM (kept); TIMEZONE_CUTOFF is
 *       benign (excluded from nonBenign count) and CASE-SENSITIVE (no i flag: 'pm et'
 *       lowercase does not match); SUBJECTIVE_WORDING bare regex matches negated
 *       "no discretion"; SPARSE_RULES on description.trim().length < 50.
 *  EV10 Ordering/dedup/open-skip/eventTitle: input order preserved, NO dedup (2 dup
 *       markets -> 2 signals), openMarketIds skip compares TRIMMED conditionId,
 *       engine eventTitle = (ev.title || '').trim() with NO question fallback
 *       (unlike parse-level ParsedBinaryMarket.eventTitle), multi-event per-event titles.
 *  EV11 Parse gates (masked at engine level): truthy active / falsy closed / !conditionId;
 *       outcomes exactly ['yes','no'] after trim+lowercase (JSON string accepted);
 *       prices[0] finite & strictly (0.005,0.995) (0.0051/0.9949 parse-OK but engine
 *       side-band DROP); endDate market||event fallback, parseable & future;
 *       hoursToExpiry toFixed(1) <= 2 -> null; yesMid round4 (0.85005 -> 0.8501);
 *       noMid fallback; cid trim ('  ' passes truthy gate -> '' signal conditionId);
 *       liquidity/volume24hr max(0, toNum ?? 0) ('12345.6' -> 12345.6, engine rounds
 *       to 12346; 'abc'/missing -> 0 -> floor DROP).
 *  EV12 Theme inference: question-only \b regexes (Bitcoins -> 'other' word-boundary;
 *       Solana -> 'eth-crypto' branch); btc fallback scans question +
 *       description.toLowerCase().slice(0,300) ('bitcoin' beyond char 300 -> 'other').
 *  EV13 Purity/determinism + signal contract: frozen inputs never mutated, byte-identical
 *       repeats, 18-field signal shape, constants kind='ENDGAME_VEL' /
 *       strategyArm='endgame-bond' / alreadyOpen=false; barrel re-export reference-identical.
 */

import { describe, expect, it } from 'vitest';
import { scanHighVelocityEndgame } from '../poly-western-alpha-endgame';
import { scanHighVelocityEndgame as barrelScanHighVelocityEndgame } from '../poly-western-alpha';
import { parseBinaryMarket } from '../poly-western-alpha-parse';
import type {
  RawGammaEvent,
  RawGammaMarket,
  ScanContext,
  WesternAlphaSignal,
} from '../poly-western-alpha-types';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0); // 2026-12-14T12:00:00Z
const H = 3_600_000;
const LONG_DESC =
  'Resolves via Binance 1D candle close at the stated deadline. Objective oracle, verified against the primary source at the stated deadline.';

function mk(over: Record<string, unknown> = {}): RawGammaMarket {
  return {
    conditionId: 'cid-default',
    question: 'Will Bitcoin close above 100k on December 20?',
    description: LONG_DESC,
    endDate: new Date(NOW + 48 * H).toISOString(),
    outcomes: ['Yes', 'No'],
    outcomePrices: ['0.85', '0.15'],
    bestBid: 0.84,
    bestAsk: 0.87,
    volume24hr: 12000,
    liquidity: 6000,
    active: true,
    closed: false,
    ...over,
  } as RawGammaMarket;
}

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

function run(
  markets: unknown[],
  ctxOver: Partial<ScanContext> = {},
  ev: Partial<RawGammaEvent> = { title: 'BTC December?' },
): WesternAlphaSignal[] {
  return scanHighVelocityEndgame(
    [{ title: 'BTC December?', markets: markets as never, ...ev }],
    ctxOf(ctxOver),
  );
}

const at = (h: number): string => new Date(NOW + h * H).toISOString();

function first(sigs: WesternAlphaSignal[]): WesternAlphaSignal {
  expect(sigs).toHaveLength(1);
  return sigs[0];
}

// ===== EV1 expiry window [3,168] after toFixed(1) =====
describe('EV1 expiry window [3h,168h] with toFixed(1) rounding', () => {
  it('EV1a raw 2.96h -> "3.0" KEEP: vel 4000 (days floor 0.25), MEDIUM-UMA (imminent)', () => {
    const s = first(run([mk({ endDate: at(2.96) })]));
    expect(s.recommendedSide).toBe('YES');
    expect(s.marketMidPrice).toBe(0.87);
    expect(s.hoursToExpiry).toBe(3);
    expect(s.velocityBpsPerDay).toBe(4000);
    expect(s.estimatedEdge).toBe(0.1);
    expect(s.rankScore).toBe(4000);
    expect(s.theme).toBe('btc');
    expect(s.eventTitle).toBe('BTC December?');
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.870 exp=3h -> 4000bps/day carry');
  });

  it('EV1b raw 2.94h -> "2.9" passes parse (>2) but engine h<3 DROP', () => {
    expect(run([mk({ endDate: at(2.94) })])).toHaveLength(0);
  });

  it('EV1c raw 3.0h -> KEEP identical to EV1a', () => {
    const s = first(run([mk({ endDate: at(3) })]));
    expect(s.hoursToExpiry).toBe(3);
    expect(s.velocityBpsPerDay).toBe(4000);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.870 exp=3h -> 4000bps/day carry');
  });

  it('EV1d raw 168.0h -> KEEP: vel 143 (round(1000/7)), LOW-UMA', () => {
    const s = first(run([mk({ endDate: at(168) })]));
    expect(s.hoursToExpiry).toBe(168);
    expect(s.velocityBpsPerDay).toBe(143);
    expect(s.estimatedEdge).toBe(0.1);
    expect(s.rankScore).toBe(143);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.870 exp=168h -> 143bps/day carry');
  });

  it('EV1e raw 168.04h -> toFixed(1) "168.0" still daily-window KEEP vel 143', () => {
    const s = first(run([mk({ endDate: at(168.04) })]));
    expect(s.hoursToExpiry).toBe(168);
    expect(s.velocityBpsPerDay).toBe(143);
  });

  it('EV1f raw 168.05h -> "168.1" > 168 DROP', () => {
    expect(run([mk({ endDate: at(168.05) })])).toHaveLength(0);
  });

  it('EV1g raw 168.1h -> DROP', () => {
    expect(run([mk({ endDate: at(168.1) })])).toHaveLength(0);
  });

  it('EV1h raw 2.0h -> parse gate toFixed(1) "2.0" <= 2 -> null -> 0 signals', () => {
    expect(run([mk({ endDate: at(2) })])).toHaveLength(0);
  });

  it('EV1i raw 2.04h -> "2.0" -> parse gate DROP', () => {
    expect(run([mk({ endDate: at(2.04) })])).toHaveLength(0);
  });
});

// ===== EV2 daily-resolving window [24,72] =====
describe('EV2 daily-resolving window [24h,72h] inclusive', () => {
  // spread 0.04 discriminator: daily threshold 0.05 KEEP / non-daily 0.03 DROP
  const sp04 = (h: number) =>
    mk({ endDate: at(h), outcomePrices: ['0.87', '0.13'], bestBid: 0.87, bestAsk: 0.91 });

  it('EV2a h=23.9 spread 0.04 -> non-daily threshold 0.03 DROP', () => {
    expect(run([sp04(23.9)])).toHaveLength(0);
  });

  it('EV2b h=24 spread 0.04 -> daily KEEP vel 600, MEDIUM-UMA (imminent 24h inclusive)', () => {
    const s = first(run([sp04(24)]));
    expect(s.recommendedSide).toBe('YES');
    expect(s.marketMidPrice).toBe(0.91);
    expect(s.hoursToExpiry).toBe(24);
    expect(s.velocityBpsPerDay).toBe(600);
    expect(s.estimatedEdge).toBe(0.06);
    expect(s.rankScore).toBe(600);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.910 exp=24h -> 600bps/day carry');
  });

  it('EV2c h=72 spread 0.04 -> daily KEEP vel 200, LOW-UMA (no imminent flag)', () => {
    const s = first(run([sp04(72)]));
    expect(s.hoursToExpiry).toBe(72);
    expect(s.velocityBpsPerDay).toBe(200);
    expect(s.estimatedEdge).toBe(0.06);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.910 exp=72h -> 200bps/day carry');
  });

  it('EV2d h=72.04 -> toFixed(1) "72.0" still daily KEEP vel 200', () => {
    const s = first(run([sp04(72.04)]));
    expect(s.hoursToExpiry).toBe(72);
    expect(s.velocityBpsPerDay).toBe(200);
  });

  it('EV2e h=72.1 -> "72.1" non-daily -> spread 0.04 > 0.03 DROP', () => {
    expect(run([sp04(72.1)])).toHaveLength(0);
  });

  // ceiling discriminator: ask 0.96 (daily 0.965 KEEP / non-daily 0.955 DROP)
  const ask096 = (h: number, bid = 0.92) =>
    mk({ endDate: at(h), outcomePrices: ['0.92', '0.08'], bestBid: bid, bestAsk: 0.96 });

  it('EV2f h=23.9 ask 0.96 (bid 0.93, spread 0.03 passes) -> non-daily ceiling 0.955 DROP', () => {
    expect(run([ask096(23.9, 0.93)])).toHaveLength(0);
  });

  it('EV2g h=24 ask 0.96 -> daily ceiling 0.965 KEEP, edge floored 0.02, vel 200', () => {
    const s = first(run([ask096(24)]));
    expect(s.marketMidPrice).toBe(0.96);
    expect(s.velocityBpsPerDay).toBe(200);
    expect(s.estimatedEdge).toBe(0.02);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.960 exp=24h -> 200bps/day carry');
  });
});

// ===== EV3 starvation floor matrix =====
describe('EV3 starvation floor matrix (wave 74 + wave 86 deep starvation)', () => {
  const cases: Array<{
    label: string;
    mkt: Record<string, unknown>;
    ctxOver?: Partial<ScanContext>;
    keep: boolean;
    endDateH?: number;
  }> = [
    // daily (h=48) non-starvation: floor 5000 liq + 5000 vol
    { label: 'nostarve daily liq4999 DROP', mkt: { liquidity: 4999 }, keep: false },
    { label: 'nostarve daily liq5000 KEEP', mkt: { liquidity: 5000 }, keep: true },
    { label: 'nostarve daily vol4999 DROP', mkt: { volume24hr: 4999 }, keep: false },
    { label: 'nostarve daily vol5000 KEEP', mkt: { volume24hr: 5000 }, keep: true },
    // daily deep starvation (starvationMode===true, ctx.minLiquidity 1000<=3000): floor 2500
    { label: 'deep daily liq2499 DROP', mkt: { liquidity: 2499 }, ctxOver: { starvationMode: true }, keep: false },
    { label: 'deep daily liq2500 KEEP', mkt: { liquidity: 2500 }, ctxOver: { starvationMode: true }, keep: true },
    { label: 'deep daily vol2499 DROP', mkt: { volume24hr: 2499 }, ctxOver: { starvationMode: true }, keep: false },
    { label: 'deep daily vol2500 KEEP', mkt: { volume24hr: 2500 }, ctxOver: { starvationMode: true }, keep: true },
    // deep boundary: ctx.minLiquidity <= 3000 inclusive
    { label: 'deep ctx3000 daily liq2500 KEEP', mkt: { liquidity: 2500 }, ctxOver: { starvationMode: true, minLiquidity: 3000 }, keep: true },
    { label: 'ctx3001 daily liq4999 DROP (not deep -> floor 5000)', mkt: { liquidity: 4999 }, ctxOver: { starvationMode: true, minLiquidity: 3001 }, keep: false },
    { label: 'ctx3001 daily liq5000 KEEP', mkt: { liquidity: 5000 }, ctxOver: { starvationMode: true, minLiquidity: 3001 }, keep: true },
    { label: 'ctx4000 starve daily liq4999 DROP (floor max(4000,5000))', mkt: { liquidity: 4999 }, ctxOver: { starvationMode: true, minLiquidity: 4000 }, keep: false },
    // explicit caller floor always wins (non-starvation ctx4000)
    { label: 'nostarve ctx4000 daily liq3999 DROP', mkt: { liquidity: 3999 }, ctxOver: { minLiquidity: 4000 }, keep: false },
    { label: 'nostarve ctx4000 daily liq4000 DROP (floor 5000)', mkt: { liquidity: 4000 }, ctxOver: { minLiquidity: 4000 }, keep: false },
    // non-daily (h=100): liq max(ctx,5000), vol 10000 — deep relaxation NEVER applies
    { label: 'nondaily liq4999 DROP', mkt: { liquidity: 4999 }, endDateH: 100, keep: false },
    { label: 'nondaily liq5000 KEEP', mkt: { liquidity: 5000 }, endDateH: 100, keep: true },
    { label: 'nondaily vol9999 DROP', mkt: { volume24hr: 9999 }, endDateH: 100, keep: false },
    { label: 'nondaily vol10000 KEEP', mkt: { volume24hr: 10000 }, endDateH: 100, keep: true },
    { label: 'deep nondaily liq2500 DROP (deep is daily-only)', mkt: { liquidity: 2500 }, ctxOver: { starvationMode: true }, endDateH: 100, keep: false },
    // strict === true gate on starvationMode
    { label: "starvationMode 'true' daily liq2500 DROP (strict ===true)", mkt: { liquidity: 2500 }, ctxOver: { starvationMode: 'true' as never }, keep: false },
    { label: 'starvationMode 1 daily liq2500 DROP (strict ===true)', mkt: { liquidity: 2500 }, ctxOver: { starvationMode: 1 as never }, keep: false },
  ];

  for (const c of cases) {
    it(`EV3 ${c.label}`, () => {
      const mktOver = { ...c.mkt };
      if (c.endDateH !== undefined) mktOver.endDate = at(c.endDateH);
      const sigs = run([mk(mktOver)], c.ctxOver ?? {});
      if (!c.keep) {
        expect(sigs).toHaveLength(0);
        return;
      }
      const s = first(sigs);
      expect(s.velocityBpsPerDay).toBe(c.endDateH === 100 ? 240 : 500);
      expect(s.alphaSummary).toBe(
        `LOW-UMA YES@0.870 exp=${c.endDateH ?? 48}h -> ${c.endDateH === 100 ? 240 : 500}bps/day carry`,
      );
    });
  }

  it('EV3z deep floor REPLACES ctx floor: ctx3000+starve liq2500 KEEP with liquidityUsd 2500', () => {
    const s = first(run([mk({ liquidity: 2500 })], { starvationMode: true, minLiquidity: 3000 }));
    expect(s.liquidityUsd).toBe(2500);
  });
});
// ===== EV4 spread gate: strict thresholds + null-book bypass =====
describe('EV4 spread gate (daily >0.05 / non-daily >0.03 strict, null bypass)', () => {
  it('EV4a daily spread exactly 0.05 KEEP (strict >): vel 275, edge 0.055', () => {
    const s = first(run([mk({ outcomePrices: ['0.87', '0.13'], bestBid: 0.865, bestAsk: 0.915 })]));
    expect(s.recommendedSide).toBe('YES');
    expect(s.marketMidPrice).toBe(0.915);
    expect(s.velocityBpsPerDay).toBe(275);
    expect(s.estimatedEdge).toBe(0.055);
    expect(s.rankScore).toBe(275);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.915 exp=48h -> 275bps/day carry');
  });

  it('EV4b daily spread 0.0501 > 0.05 DROP', () => {
    expect(run([mk({ outcomePrices: ['0.87', '0.13'], bestBid: 0.865, bestAsk: 0.9151 })])).toHaveLength(0);
  });

  it('EV4c non-daily spread exactly 0.03 KEEP: h=100 vel 168', () => {
    const s = first(run([mk({ endDate: at(100), outcomePrices: ['0.87', '0.13'], bestBid: 0.87, bestAsk: 0.9 })]));
    expect(s.marketMidPrice).toBe(0.9);
    expect(s.hoursToExpiry).toBe(100);
    expect(s.velocityBpsPerDay).toBe(168);
    expect(s.estimatedEdge).toBe(0.07);
    expect(s.rankScore).toBe(168);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.900 exp=100h -> 168bps/day carry');
  });

  it('EV4d non-daily spread 0.0301 > 0.03 DROP', () => {
    expect(run([mk({ endDate: at(100), outcomePrices: ['0.87', '0.13'], bestBid: 0.87, bestAsk: 0.9001 })])).toHaveLength(0);
  });

  it('EV4e crossed book (bid 0.9 > ask 0.86) -> spread null -> gate BYPASSED: fav 0.86 vel 550', () => {
    const s = first(run([mk({ bestBid: 0.9, bestAsk: 0.86 })]));
    expect(s.marketMidPrice).toBe(0.86);
    expect(s.velocityBpsPerDay).toBe(550);
    expect(s.estimatedEdge).toBe(0.11);
    expect(s.rankScore).toBe(550);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.860 exp=48h -> 550bps/day carry');
  });

  it('EV4f no book at all (bid/ask null) -> bypass: fav = yesMid 0.85, vel 600', () => {
    const s = first(run([mk({ bestBid: null, bestAsk: null })]));
    expect(s.marketMidPrice).toBe(0.85);
    expect(s.velocityBpsPerDay).toBe(600);
    expect(s.estimatedEdge).toBe(0.12);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.850 exp=48h -> 600bps/day carry');
  });

  it('EV4g ask-only book -> bypass: fav 0.87', () => {
    const s = first(run([mk({ bestBid: null, bestAsk: 0.87 })]));
    expect(s.marketMidPrice).toBe(0.87);
    expect(s.velocityBpsPerDay).toBe(500);
  });

  it('EV4h bid-only book -> bypass: fav falls back to yesMid 0.85', () => {
    const s = first(run([mk({ bestBid: 0.84, bestAsk: null })]));
    expect(s.marketMidPrice).toBe(0.85);
    expect(s.velocityBpsPerDay).toBe(600);
    expect(s.estimatedEdge).toBe(0.12);
  });

  it('EV4i out-of-range bid 1.2 -> spread null -> bypass: fav 0.87', () => {
    const s = first(run([mk({ bestBid: 1.2, bestAsk: 0.87 })]));
    expect(s.marketMidPrice).toBe(0.87);
    expect(s.velocityBpsPerDay).toBe(500);
  });

  it('EV4j numeric-string ask "0.87" accepted via toNum: fav 0.87', () => {
    const s = first(run([mk({ bestAsk: '0.87' as never })]));
    expect(s.marketMidPrice).toBe(0.87);
    expect(s.velocityBpsPerDay).toBe(500);
  });
});

// ===== EV5 side bands + favoredAsk derivation =====
describe('EV5 YES/NO side bands and favoredAsk derivation', () => {
  it('EV5a YES band lower edge yesMid 0.8 (no book) KEEP: fav 0.8, vel 850, edge 0.17', () => {
    const s = first(run([mk({ outcomePrices: ['0.8', '0.2'], bestBid: null, bestAsk: null })]));
    expect(s.recommendedSide).toBe('YES');
    expect(s.marketMidPrice).toBe(0.8);
    expect(s.velocityBpsPerDay).toBe(850);
    expect(s.estimatedEdge).toBe(0.17);
    expect(s.rankScore).toBe(850);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.800 exp=48h -> 850bps/day carry');
  });

  it('EV5b yesMid 0.7999 below band -> DROP', () => {
    expect(run([mk({ outcomePrices: ['0.7999', '0.2001'], bestBid: null, bestAsk: null })])).toHaveLength(0);
  });

  it('EV5c YES band upper edge yesMid 0.94 KEEP: fav 0.94, vel 150, edge 0.03', () => {
    const s = first(run([mk({ outcomePrices: ['0.94', '0.06'], bestBid: null, bestAsk: null })]));
    expect(s.marketMidPrice).toBe(0.94);
    expect(s.velocityBpsPerDay).toBe(150);
    expect(s.estimatedEdge).toBe(0.03);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.940 exp=48h -> 150bps/day carry');
  });

  it('EV5d yesMid 0.9401 above band -> DROP', () => {
    expect(run([mk({ outcomePrices: ['0.9401', '0.0599'], bestBid: null, bestAsk: null })])).toHaveLength(0);
  });

  it('EV5e dead zone yesMid 0.5 -> side stays null (0.5 matches neither band) -> DROP at !side', () => {
    expect(run([mk({ outcomePrices: ['0.5', '0.5'], bestBid: null, bestAsk: null })])).toHaveLength(0);
  });

  it('EV5f YES with ask 0.9 vs mid 0.85 -> deviation 0.05 float-quirk DROP', () => {
    expect(run([mk({ bestBid: 0.87, bestAsk: 0.9 })])).toHaveLength(0);
  });

  it('EV5g NO band lower edge yesMid 0.2 (no book) -> NO@0.8: fav = 1 - noMid, vel 850', () => {
    const s = first(run([mk({ outcomePrices: ['0.2', '0.8'], bestBid: null, bestAsk: null })]));
    expect(s.recommendedSide).toBe('NO');
    expect(s.marketMidPrice).toBe(0.8);
    expect(s.velocityBpsPerDay).toBe(850);
    expect(s.estimatedEdge).toBe(0.17);
    expect(s.alphaSummary).toBe('LOW-UMA NO@0.800 exp=48h -> 850bps/day carry');
  });

  it('EV5h NO with bid 0.05 -> fav = round4(1-0.05) = 0.95: vel 100, edge floored 0.02', () => {
    const s = first(run([mk({ outcomePrices: ['0.06', '0.94'], bestBid: 0.05, bestAsk: 0.07 })]));
    expect(s.recommendedSide).toBe('NO');
    expect(s.marketMidPrice).toBe(0.95);
    expect(s.velocityBpsPerDay).toBe(100);
    expect(s.estimatedEdge).toBe(0.02);
    expect(s.alphaSummary).toBe('LOW-UMA NO@0.950 exp=48h -> 100bps/day carry');
  });

  it('EV5i yesMid 0.0599 below NO band -> DROP', () => {
    expect(run([mk({ outcomePrices: ['0.0599', '0.9401'], bestBid: null, bestAsk: null })])).toHaveLength(0);
  });

  it('EV5j yesMid 0.21 above NO band -> DROP', () => {
    expect(run([mk({ outcomePrices: ['0.21', '0.79'], bestBid: null, bestAsk: null })])).toHaveLength(0);
  });

  it('EV5k NO bid 0.5 -> fav 0.5 not > 0.5 -> DROP', () => {
    expect(run([mk({ outcomePrices: ['0.15', '0.85'], bestBid: 0.5, bestAsk: 0.52 })])).toHaveLength(0);
  });

  it('EV5l NO bid 0.4999 -> fav round4(0.5001) = 0.5001 > 0.5 passes dead-zone, DROPs at deviation (|0.5001-0.85| > 0.05)', () => {
    expect(run([mk({ outcomePrices: ['0.15', '0.85'], bestBid: 0.4999, bestAsk: 0.52 })])).toHaveLength(0);
  });

  it('EV5l2 NO bid 0.49999 -> fav round4(0.50001) = 0.5 -> dead-zone DROP (<= 0.5 strict, gate precedes deviation)', () => {
    expect(run([mk({ outcomePrices: ['0.15', '0.85'], bestBid: 0.49999, bestAsk: 0.52 })])).toHaveLength(0);
  });

  it('EV5m NO bid 0.16 -> fav 0.84 KEEP: vel 650, edge 0.13', () => {
    const s = first(run([mk({ outcomePrices: ['0.15', '0.85'], bestBid: 0.16, bestAsk: 0.18 })]));
    expect(s.recommendedSide).toBe('NO');
    expect(s.marketMidPrice).toBe(0.84);
    expect(s.velocityBpsPerDay).toBe(650);
    expect(s.estimatedEdge).toBe(0.13);
    expect(s.alphaSummary).toBe('LOW-UMA NO@0.840 exp=48h -> 650bps/day carry');
  });

  it('EV5n NO no-book valid noMid 0.86 -> fav 0.86: vel 550', () => {
    const s = first(run([mk({ outcomePrices: ['0.15', '0.86'], bestBid: null, bestAsk: null })]));
    expect(s.marketMidPrice).toBe(0.86);
    expect(s.velocityBpsPerDay).toBe(550);
    expect(s.estimatedEdge).toBe(0.11);
  });

  it('EV5o NO no-book INVALID noMid 0.997 (>=0.995) -> fallback 1-yesMid = 0.85: vel 600', () => {
    const s = first(run([mk({ outcomePrices: ['0.15', '0.997'], bestBid: null, bestAsk: null })]));
    expect(s.marketMidPrice).toBe(0.85);
    expect(s.velocityBpsPerDay).toBe(600);
    expect(s.estimatedEdge).toBe(0.12);
  });

  it('EV5p NO no-book NaN noMid -> fallback 1-yesMid = 0.85: vel 600', () => {
    const s = first(run([mk({ outcomePrices: ['0.15', 'abc'], bestBid: null, bestAsk: null })]));
    expect(s.marketMidPrice).toBe(0.85);
    expect(s.velocityBpsPerDay).toBe(600);
  });

  it('EV5q invalid yesMid 0.997 -> parse null -> engine 0 signals', () => {
    expect(run([mk({ outcomePrices: ['0.997', '0.003'], bestBid: null, bestAsk: null })])).toHaveLength(0);
  });
});

// ===== EV6 ask ceilings =====
describe('EV6 ask ceilings (daily >=0.965 / non-daily >=0.955)', () => {
  it('EV6a daily ask 0.965 >= 0.965 -> DROP', () => {
    expect(run([mk({ outcomePrices: ['0.92', '0.08'], bestBid: 0.915, bestAsk: 0.965 })])).toHaveLength(0);
  });

  it('EV6b daily ask 0.9649 KEEP: vel 100, edge floored 0.02', () => {
    const s = first(run([mk({ outcomePrices: ['0.92', '0.08'], bestBid: 0.915, bestAsk: 0.9649 })]));
    expect(s.marketMidPrice).toBe(0.9649);
    expect(s.velocityBpsPerDay).toBe(100);
    expect(s.estimatedEdge).toBe(0.02);
    expect(s.rankScore).toBe(100);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.965 exp=48h -> 100bps/day carry');
  });

  it('EV6c non-daily ask 0.955 >= 0.955 -> DROP', () => {
    expect(run([mk({ endDate: at(100), outcomePrices: ['0.92', '0.08'], bestBid: 0.93, bestAsk: 0.955 })])).toHaveLength(0);
  });

  it('EV6d non-daily ask 0.9549 KEEP: h=100 vel 48', () => {
    const s = first(run([mk({ endDate: at(100), outcomePrices: ['0.92', '0.08'], bestBid: 0.93, bestAsk: 0.9549 })]));
    expect(s.marketMidPrice).toBe(0.9549);
    expect(s.hoursToExpiry).toBe(100);
    expect(s.velocityBpsPerDay).toBe(48);
    expect(s.estimatedEdge).toBe(0.02);
    expect(s.rankScore).toBe(48);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.955 exp=100h -> 48bps/day carry');
  });

  it('EV6e ask 0.96 daily KEEP vs non-daily DROP (ceiling discriminator)', () => {
    expect(run([mk({ outcomePrices: ['0.92', '0.08'], bestBid: 0.92, bestAsk: 0.96 })])).toHaveLength(1);
    expect(run([mk({ endDate: at(100), outcomePrices: ['0.92', '0.08'], bestBid: 0.92, bestAsk: 0.96 })])).toHaveLength(0);
  });
});

// ===== EV7 deviation gate raw-float quirk =====
describe('EV7 deviation gate on RAW floats (|fav - sideMid| > 0.05)', () => {
  it('EV7a ask 0.8999 vs mid 0.85 -> dev 0.0499 KEEP: vel 351, edge 0.0701', () => {
    const s = first(run([mk({ bestBid: 0.86, bestAsk: 0.8999 })]));
    expect(s.marketMidPrice).toBe(0.8999);
    expect(s.velocityBpsPerDay).toBe(351);
    expect(s.estimatedEdge).toBe(0.0701);
    expect(s.rankScore).toBe(351);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.900 exp=48h -> 351bps/day carry');
  });

  it('EV7b ask 0.9 vs mid 0.85 -> 0.9-0.85 = 0.050000000000000044 > 0.05 -> FLOAT-QUIRK DROP', () => {
    expect(run([mk({ bestBid: 0.86, bestAsk: 0.9 })])).toHaveLength(0);
  });

  it('EV7c ask 0.9001 vs mid 0.85 -> DROP', () => {
    expect(run([mk({ bestBid: 0.86, bestAsk: 0.9001 })])).toHaveLength(0);
  });

  it('EV7d NO bid 0.11 -> fav round4(0.89) vs mid 0.85 -> dev 0.04 KEEP: vel 400', () => {
    const s = first(run([mk({ outcomePrices: ['0.15', '0.85'], bestBid: 0.11, bestAsk: 0.13 })]));
    expect(s.recommendedSide).toBe('NO');
    expect(s.marketMidPrice).toBe(0.89);
    expect(s.velocityBpsPerDay).toBe(400);
    expect(s.estimatedEdge).toBe(0.08);
    expect(s.alphaSummary).toBe('LOW-UMA NO@0.890 exp=48h -> 400bps/day carry');
  });

  it('EV7e NO bid 0.1 -> fav round4(0.9) = 0.9 vs mid 0.85 -> float-quirk DROP', () => {
    expect(run([mk({ outcomePrices: ['0.15', '0.85'], bestBid: 0.1, bestAsk: 0.12 })])).toHaveLength(0);
  });
});
// ===== EV8 velocity / edge floor / rank math =====
describe('EV8 velocity math, edge floor 0.02, rankScore 0.25 cap', () => {
  // spread-safe books: bid 0.8701 -> spread round4 = 0.0299 (probe5 fixtures)
  const vel = (h: number, ask = 0.9, bid = 0.8701) =>
    mk({ endDate: at(h), outcomePrices: ['0.87', '0.13'], bestBid: bid, bestAsk: ask });

  it('EV8a h=3 ask 0.9 -> days floor 0.25: vel 2800, MEDIUM-UMA (imminent)', () => {
    const s = first(run([vel(3)]));
    expect(s.marketMidPrice).toBe(0.9);
    expect(s.hoursToExpiry).toBe(3);
    expect(s.velocityBpsPerDay).toBe(2800);
    expect(s.estimatedEdge).toBe(0.07);
    expect(s.rankScore).toBe(2800);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.900 exp=3h -> 2800bps/day carry');
  });

  it('EV8b h=6 ask 0.9 -> same days floor: vel 2800', () => {
    const s = first(run([vel(6)]));
    expect(s.velocityBpsPerDay).toBe(2800);
    expect(s.estimatedEdge).toBe(0.07);
  });

  it('EV8c h=7 ask 0.9 -> days 7/24: vel 2400', () => {
    const s = first(run([vel(7)]));
    expect(s.velocityBpsPerDay).toBe(2400);
    expect(s.estimatedEdge).toBe(0.07);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.900 exp=7h -> 2400bps/day carry');
  });

  it('EV8d h=24 ask 0.9 (bid 0.86, daily spread 0.04) -> vel 700, MEDIUM-UMA inclusive', () => {
    const s = first(run([vel(24, 0.9, 0.86)]));
    expect(s.velocityBpsPerDay).toBe(700);
    expect(s.estimatedEdge).toBe(0.07);
    expect(s.rankScore).toBe(700);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.900 exp=24h -> 700bps/day carry');
  });

  it('EV8e h=3.04 -> toFixed(1) "3.0" -> same days floor as h=3: vel 2800', () => {
    const s = first(run([vel(3.04)]));
    expect(s.hoursToExpiry).toBe(3);
    expect(s.velocityBpsPerDay).toBe(2800);
  });

  it('EV8f net floor boundary: ask 0.9499 -> net 0.0201, vel round(100.5)=101 (half-up)', () => {
    const s = first(run([mk({ outcomePrices: ['0.93', '0.07'], bestBid: 0.92, bestAsk: 0.9499 })]));
    expect(s.velocityBpsPerDay).toBe(101);
    expect(s.estimatedEdge).toBe(0.0201);
    expect(s.rankScore).toBe(101);
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.950 exp=48h -> 101bps/day carry');
  });

  it('EV8g ask 0.95 -> net exactly 0.02: vel 100, edge 0.02', () => {
    const s = first(run([mk({ outcomePrices: ['0.93', '0.07'], bestBid: 0.92, bestAsk: 0.95 })]));
    expect(s.velocityBpsPerDay).toBe(100);
    expect(s.estimatedEdge).toBe(0.02);
  });

  it('EV8h ask 0.9501 -> raw net 0.0199 FLOORED to 0.02: vel 100, edge 0.02', () => {
    const s = first(run([mk({ outcomePrices: ['0.93', '0.07'], bestBid: 0.92, bestAsk: 0.9501 })]));
    expect(s.velocityBpsPerDay).toBe(100);
    expect(s.estimatedEdge).toBe(0.02);
    expect(s.rankScore).toBe(100);
  });

  it('EV8i saturated theme -> rankScore = vel * 0.25, themeCapped true', () => {
    const s = first(run([mk()], { saturatedThemes: new Set(['btc']) }));
    expect(s.rankScore).toBe(125);
    expect(s.themeCapped).toBe(true);
    expect(s.velocityBpsPerDay).toBe(500);
  });

  it('EV8j capped with vel 101 -> rankScore 25.25 (float artifact locked)', () => {
    const s = first(
      run([mk({ outcomePrices: ['0.93', '0.07'], bestBid: 0.92, bestAsk: 0.9499 })], {
        saturatedThemes: new Set(['btc']),
      }),
    );
    expect(s.velocityBpsPerDay).toBe(101);
    expect(s.rankScore).toBe(25.25);
    expect(s.themeCapped).toBe(true);
  });

  it('EV8k on-cooldown -> rankScore * 0.25, onCooldown true', () => {
    const s = first(run([mk()], { cooldownIds: new Set(['cid-default']) }));
    expect(s.rankScore).toBe(125);
    expect(s.onCooldown).toBe(true);
    expect(s.themeCapped).toBe(false);
  });

  it('EV8l capped AND cooldown -> SINGLE 0.25 factor (not 0.0625): rank 125', () => {
    const s = first(
      run([mk()], { saturatedThemes: new Set(['btc']), cooldownIds: new Set(['cid-default']) }),
    );
    expect(s.rankScore).toBe(125);
    expect(s.themeCapped).toBe(true);
    expect(s.onCooldown).toBe(true);
  });

  it('EV8m uncapped, no cooldown -> rank = vel: 500', () => {
    const s = first(run([mk()]));
    expect(s.rankScore).toBe(500);
    expect(s.themeCapped).toBe(false);
    expect(s.onCooldown).toBe(false);
  });
});

// ===== EV9 UMA trap gate =====
describe('EV9 UMA gate: flag-presence drops vs risk levels', () => {
  it('EV9a TIMEZONE_CUTOFF alone is BENIGN -> LOW-UMA KEEP', () => {
    const s = first(run([mk({ description: LONG_DESC + ' Cutoff 11:59 PM ET.' })]));
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.870 exp=48h -> 500bps/day carry');
  });

  it('EV9b IMMINENT_EXPIRY_24H at 23h -> MEDIUM-UMA KEEP (vel 730)', () => {
    const s = first(
      run([mk({ endDate: at(23), outcomePrices: ['0.87', '0.13'], bestBid: 0.87, bestAsk: 0.9 })]),
    );
    expect(s.hoursToExpiry).toBe(23);
    expect(s.velocityBpsPerDay).toBe(730);
    expect(s.estimatedEdge).toBe(0.07);
    expect(s.rankScore).toBe(730);
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.900 exp=23h -> 730bps/day carry');
  });

  it('EV9c IMMINENT_EXPIRY_24H at exactly 24h -> inclusive MEDIUM-UMA KEEP (vel 700)', () => {
    const s = first(
      run([mk({ endDate: at(24), outcomePrices: ['0.87', '0.13'], bestBid: 0.87, bestAsk: 0.9 })]),
    );
    expect(s.alphaSummary).toBe('MEDIUM-UMA YES@0.900 exp=24h -> 700bps/day carry');
  });

  it('EV9d INTRADAY_CANDLE_TOUCH ("1-minute candle") -> DROP even at LOW risk', () => {
    expect(
      run([mk({ question: 'Will BTC touch any 1-minute candle high on December 20?' })]),
    ).toHaveLength(0);
  });

  it('EV9e INTRADAY + TIMEZONE_CUTOFF -> DROP (drop is flag-presence, not level)', () => {
    expect(
      run([
        mk({
          question: 'Will BTC touch any 1-minute candle high on December 20?',
          description: LONG_DESC + ' Cutoff 11:59 PM ET.',
        }),
      ]),
    ).toHaveLength(0);
  });

  it('EV9f MULTI_CONDITION_OR_INDEX ("arithmetic mean of 3 indexes") -> DROP', () => {
    expect(
      run([mk({ question: 'Will the arithmetic mean of 3 indexes exceed 100 on December 20?' })]),
    ).toHaveLength(0);
  });

  it('EV9g SUBJECTIVE_WORDING ("consensus of credible sources") -> DROP', () => {
    expect(
      run([mk({ description: LONG_DESC + ' The committee will decide based on consensus of credible sources.' })]),
    ).toHaveLength(0);
  });

  it('EV9h SUBJECTIVE_WORDING bare regex matches NEGATED "no discretion" -> DROP', () => {
    expect(run([mk({ description: LONG_DESC + ' The oracle has no discretion here.' })])).toHaveLength(0);
  });

  it('EV9i SPARSE_RULES: description 49 chars -> DROP', () => {
    expect(run([mk({ description: 'a'.repeat(49) })])).toHaveLength(0);
  });

  it('EV9j SPARSE_RULES: description exactly 50 chars -> KEEP (trim().length < 50 strict)', () => {
    const s = first(run([mk({ description: 'a'.repeat(50) })]));
    expect(s.alphaSummary).toBe('LOW-UMA YES@0.870 exp=48h -> 500bps/day carry');
  });

  it('EV9k three non-benign flags + imminent -> DROP', () => {
    expect(
      run([
        mk({
          question: 'Will BTC touch any 1-minute candle high and the arithmetic mean of 3 indexes on December 20?',
          endDate: at(23),
          description: LONG_DESC + ' Cutoff 11:59 PM ET.',
        }),
      ]),
    ).toHaveLength(0);
  });

  it('EV9l "discretion" + TIMEZONE_CUTOFF -> DROP', () => {
    expect(
      run([mk({ description: LONG_DESC + ' Decided at discretion. Cutoff 11:59 PM ET.' })]),
    ).toHaveLength(0);
  });

  it('EV9m probe5 boundaries: "1m high" / "any candle" / quoted "high" -> all DROP', () => {
    expect(run([mk({ question: 'Will BTC hit the 1m high on Dec 20?' })])).toHaveLength(0);
    expect(run([mk({ question: 'Will price touch any candle high on Dec 20?' })])).toHaveLength(0);
    expect(
      run([mk({ question: 'Will the final "high" price settle above 100 on Dec 20?' })]),
    ).toHaveLength(0);
  });

  it('EV9n probe5 safe strings: lowercase "pm et", "UTC", "GET endpoint" -> KEEP (case-sensitive regex)', () => {
    expect(run([mk({ description: LONG_DESC + ' Cutoff 11:59 pm et.' })])).toHaveLength(1);
    expect(run([mk({ description: LONG_DESC + ' Deadline 23:59 UTC.' })])).toHaveLength(1);
    expect(run([mk({ description: LONG_DESC + ' Target GET endpoint.' })])).toHaveLength(1);
  });

  it('EV9o probe5: "Significant move required" -> DROP; "index value" / "at least two" -> DROP', () => {
    expect(run([mk({ description: LONG_DESC + ' Significant move required.' })])).toHaveLength(0);
    expect(run([mk({ question: 'Will the index value exceed 100 on Dec 20?' })])).toHaveLength(0);
    expect(run([mk({ question: 'Will at least two countries sign on Dec 20?' })])).toHaveLength(0);
  });

  it('EV9p default LONG_DESC fixture is 1D-candle-safe -> KEEP', () => {
    expect(run([mk()])).toHaveLength(1);
  });
});
// ===== EV10 ordering / no-dedup / open-skip / eventTitle =====
describe('EV10 ordering, dedup absence, open-skip, eventTitle semantics', () => {
  it('EV10a input order preserved, themes per market', () => {
    const sigs = run([
      mk({ conditionId: 'cid-a', question: 'Will Bitcoin close above 100k on December 20?' }),
      mk({ conditionId: 'cid-b', question: 'Will Ethereum close above 10k on December 20?' }),
      mk({ conditionId: 'cid-c', question: 'Will Trump win the Senate seat on December 20?' }),
    ]);
    expect(sigs.map((s) => `${s.conditionId}/${s.theme}`)).toEqual([
      'cid-a/btc',
      'cid-b/eth-crypto',
      'cid-c/us-politics',
    ]);
  });

  it('EV10b NO dedup: 2 identical-conditionId markets -> 2 signals', () => {
    expect(run([mk(), mk()])).toHaveLength(2);
  });

  it('EV10c openMarketIds skip compares TRIMMED conditionId', () => {
    expect(run([mk()], { openMarketIds: new Set(['cid-default']) })).toHaveLength(0);
    expect(
      run([mk({ conditionId: '  cid-default  ' })], { openMarketIds: new Set(['cid-default']) }),
    ).toHaveLength(0);
  });

  it('EV10d engine eventTitle = (ev.title || "").trim() — NO question fallback', () => {
    const t = (ev: Partial<RawGammaEvent>): string =>
      scanHighVelocityEndgame([{ markets: [mk()] as never, ...ev }], ctxOf())[0]?.eventTitle ?? 'MISSING';
    expect(t({})).toBe('');
    expect(t({ title: '' })).toBe('');
    expect(t({ title: '   ' })).toBe('');
    expect(t({ title: ' My Event ' })).toBe('My Event');
  });

  it('EV10e multi-event: per-event titles, global input order', () => {
    const sigs = scanHighVelocityEndgame(
      [
        { title: 'E1', markets: [mk({ conditionId: 'cid-a' }), mk({ conditionId: 'cid-b', question: 'Will Ethereum close above 10k?' })] as never },
        { title: 'E2', markets: [mk({ conditionId: 'cid-c', question: 'Will Trump win?' })] as never },
      ],
      ctxOf(),
    );
    expect(sigs.map((s) => `${s.conditionId}/${s.eventTitle}`)).toEqual([
      'cid-a/E1',
      'cid-b/E1',
      'cid-c/E2',
    ]);
  });
});

// ===== EV11 parse-level gates (masked at engine level) =====
describe('EV11 parseBinaryMarket gates masked at engine level', () => {
  it('EV11a active gate: falsy DROP; truthy 1 / "true" KEEP', () => {
    expect(run([mk({ active: false })])).toHaveLength(0);
    expect(run([mk({ active: 1 as never })])).toHaveLength(1);
    expect(run([mk({ active: 'true' as never })])).toHaveLength(1);
  });

  it('EV11b closed gate: truthy DROP (string "false" is TRUTHY -> DROP); falsy 0 KEEP', () => {
    expect(run([mk({ closed: true })])).toHaveLength(0);
    expect(run([mk({ closed: 'false' as never })])).toHaveLength(0);
    expect(run([mk({ closed: 0 as never })])).toHaveLength(1);
  });

  it('EV11c conditionId: missing -> DROP; whitespace-only "  " passes truthy gate -> signal conditionId ""', () => {
    expect(run([mk({ conditionId: undefined })])).toHaveLength(0);
    const s = first(run([mk({ conditionId: '  ' })]));
    expect(s.conditionId).toBe('');
    // open-skip compares trimmed: Set(['']) skips it
    expect(run([mk({ conditionId: '  ' })], { openMarketIds: new Set(['']) })).toHaveLength(0);
  });

  it('EV11d question: whitespace-only -> DROP', () => {
    expect(run([mk({ question: '   ' })])).toHaveLength(0);
  });

  it('EV11e outcomes must be exactly [yes,no] after trim+lowercase; JSON string accepted', () => {
    expect(run([mk({ outcomes: ['No', 'Yes'] })])).toHaveLength(0);
    expect(run([mk({ outcomes: ['Yes', 'No', 'Maybe'] })])).toHaveLength(0);
    expect(run([mk({ outcomes: '["Yes","No"]' as never })])).toHaveLength(1);
    expect(run([mk({ outcomes: [' YES ', 'NO'] as never })])).toHaveLength(1);
  });

  it('EV11f outcomePrices: JSON string accepted; invalid JSON -> DROP; length-1 -> DROP', () => {
    const s = first(run([mk({ outcomePrices: '["0.85","0.15"]' as never })]));
    expect(s.velocityBpsPerDay).toBe(500);
    expect(run([mk({ outcomePrices: 'not-json' as never })])).toHaveLength(0);
    expect(run([mk({ outcomePrices: ['0.85'] as never })])).toHaveLength(0);
  });

  it('EV11g price gate STRICT (0.005,0.995): 0.005/0.995 parse-null; 0.0051/0.9949 parse-OK but engine side-band DROP', () => {
    expect(run([mk({ outcomePrices: ['0.005', '0.995'] })])).toHaveLength(0);
    expect(run([mk({ outcomePrices: ['0.995', '0.005'] })])).toHaveLength(0);
    expect(run([mk({ outcomePrices: ['0.0051', '0.9949'] })])).toHaveLength(0);
    expect(run([mk({ outcomePrices: ['0.9949', '0.0051'] })])).toHaveLength(0);
    expect(parseBinaryMarket(mk({ outcomePrices: ['0.0051', '0.9949'] }) as never, 'T', undefined, NOW)).not.toBeNull();
    expect(parseBinaryMarket(mk({ outcomePrices: ['0.9949', '0.0051'] }) as never, 'T', undefined, NOW)).not.toBeNull();
  });

  it('EV11h endDate: past / garbage -> DROP; market endDate wins over event fallback', () => {
    expect(run([mk({ endDate: at(-48) })])).toHaveLength(0);
    expect(run([mk({ endDate: 'not-a-date' })])).toHaveLength(0);
    expect(
      scanHighVelocityEndgame(
        [{ title: 'x', endDate: at(48), markets: [mk({ endDate: undefined })] as never }],
        ctxOf(),
      ),
    ).toHaveLength(1);
    expect(parseBinaryMarket(mk({ endDate: at(100) }) as never, 'T', at(48), NOW)?.hoursToExpiry).toBe(100);
    expect(parseBinaryMarket(mk({ endDate: undefined }) as never, 'T', at(48), NOW)?.hoursToExpiry).toBe(48);
  });

  it('EV11i hoursToExpiry toFixed(1): 47.96 -> 48; 2.0/2.04 -> parse null (<= 2)', () => {
    expect(parseBinaryMarket(mk({ endDate: at(47.96) }) as never, 'T', undefined, NOW)?.hoursToExpiry).toBe(48);
    expect(parseBinaryMarket(mk({ endDate: at(2) }) as never, 'T', undefined, NOW)).toBeNull();
    expect(parseBinaryMarket(mk({ endDate: at(2.04) }) as never, 'T', undefined, NOW)).toBeNull();
  });

  it('EV11j liquidity/volume: negative clamps to 0 (floor DROP); numeric strings accepted; missing/"abc" -> 0', () => {
    expect(run([mk({ liquidity: -500 })])).toHaveLength(0);
    expect(run([mk({ liquidity: undefined, volume24hr: undefined })])).toHaveLength(0);
    expect(run([mk({ liquidity: 'abc' as never, volume24hr: 'abc' as never })])).toHaveLength(0);
    expect(parseBinaryMarket(mk({ liquidity: -500 }) as never, 'T', undefined, NOW)?.liquidity).toBe(0);
    expect(parseBinaryMarket(mk({ liquidity: '12345.6' as never }) as never, 'T', undefined, NOW)?.liquidity).toBe(12345.6);
    expect(parseBinaryMarket(mk({ liquidity: undefined }) as never, 'T', undefined, NOW)?.liquidity).toBe(0);
  });

  it('EV11k engine rounds liquidityUsd/volume24hr: "12345.6"/"99999.4" -> 12346/99999; 6000.6/12000.4 -> 6001/12000', () => {
    const s = first(run([mk({ liquidity: '12345.6' as never, volume24hr: '99999.4' as never })]));
    expect(s.liquidityUsd).toBe(12346);
    expect(s.volume24hr).toBe(99999);
    const r = first(run([mk({ liquidity: 6000.6, volume24hr: 12000.4 })]));
    expect(r.liquidityUsd).toBe(6001);
    expect(r.volume24hr).toBe(12000);
  });

  it('EV11l missing/null markets array and empty events -> 0 signals, never throws', () => {
    expect(scanHighVelocityEndgame([{ title: 'x' } as never], ctxOf())).toHaveLength(0);
    expect(scanHighVelocityEndgame([{ title: 'x', markets: null as never }], ctxOf())).toHaveLength(0);
    expect(scanHighVelocityEndgame([], ctxOf())).toHaveLength(0);
  });

  it('EV11m parse-level yesMid round4 / noMid fallback / spread round4 / trim contracts', () => {
    expect(parseBinaryMarket(mk({ outcomePrices: ['0.85005', '0.14995'] }) as never, 'T', undefined, NOW)?.yesMid).toBe(0.8501);
    expect(parseBinaryMarket(mk({ outcomePrices: ['0.85', '0.997'] }) as never, 'T', undefined, NOW)?.noMid).toBe(0.15);
    expect(parseBinaryMarket(mk({ outcomePrices: ['0.85', 'abc'] }) as never, 'T', undefined, NOW)?.noMid).toBe(0.15);
    expect(parseBinaryMarket(mk({ outcomePrices: ['0.85', '0.14'] }) as never, 'T', undefined, NOW)?.noMid).toBe(0.14);
    expect(parseBinaryMarket(mk({ bestBid: 0.9, bestAsk: 0.86 }) as never, 'T', undefined, NOW)?.spread).toBeNull();
    expect(parseBinaryMarket(mk({ bestBid: 0.8456, bestAsk: 0.8751 }) as never, 'T', undefined, NOW)?.spread).toBe(0.0295);
    expect(parseBinaryMarket(mk({ conditionId: '  cid-x  ' }) as never, 'T', undefined, NOW)?.conditionId).toBe('cid-x');
    expect(parseBinaryMarket(mk({ question: '  Q?  ' }) as never, 'T', undefined, NOW)?.question).toBe('Q?');
    expect(parseBinaryMarket(mk({ description: '  D  ' }) as never, 'T', undefined, NOW)?.description).toBe('D');
  });

  it('EV11n parse-level eventTitle HAS question fallback (engine does NOT)', () => {
    expect(parseBinaryMarket(mk() as never, '  ', undefined, NOW)?.eventTitle).toBe(
      'Will Bitcoin close above 100k on December 20?',
    );
    expect(parseBinaryMarket(mk() as never, ' T ', undefined, NOW)?.eventTitle).toBe('T');
  });
});

// ===== EV12 theme inference boundaries =====
describe('EV12 inferMarketTheme question-first + description fallback', () => {
  const themeOf = (q: string, description?: string): string => {
    const m = description === undefined ? mk({ question: q }) : mk({ question: q, description });
    return first(run([m])).theme;
  };

  it('EV12a btc: word-boundary "Bitcoin"/"BTC" KEEP; "Bitcoins" substring -> other', () => {
    expect(themeOf('Will Bitcoin close above 100k?')).toBe('btc');
    expect(themeOf('Will BTC close above 100k?')).toBe('btc');
    expect(themeOf('Will Bitcoins close above 100k?')).toBe('other');
  });

  it('EV12b eth-crypto: Ethereum/ETH/Solana all map to eth-crypto', () => {
    expect(themeOf('Will Ethereum close above 10k?')).toBe('eth-crypto');
    expect(themeOf('Will ETH close above 10k?')).toBe('eth-crypto');
    expect(themeOf('Will Solana close above 1k?')).toBe('eth-crypto');
  });

  it('EV12c btc description fallback within first 300 chars; beyond 300 -> other', () => {
    expect(themeOf('Will X close above 1?', 'Bitcoin ' + LONG_DESC)).toBe('btc');
    expect(themeOf('Will X close above 1?', 'z'.repeat(300) + ' bitcoin')).toBe('other');
  });

  it('EV12d politics + other fallbacks', () => {
    expect(themeOf('Will Trump win the Senate seat?')).toBe('us-politics');
    expect(themeOf('Will it rain on Tuesday?')).toBe('other');
  });
});

// ===== EV13 purity / determinism / signal contract / barrel parity =====
describe('EV13 purity, determinism, signal contract, barrel parity', () => {
  it('EV13a frozen inputs never mutated; byte-identical repeats', () => {
    const frozenEvents: RawGammaEvent[] = Object.freeze([
      Object.freeze({ title: 'BTC December?', markets: Object.freeze([Object.freeze(mk())]) }) as RawGammaEvent,
    ]);
    const frozenCtx = ctxOf();
    Object.freeze(frozenCtx.saturatedThemes);
    Object.freeze(frozenCtx.openMarketIds);
    Object.freeze(frozenCtx.cooldownIds);
    Object.freeze(frozenCtx);
    const r1 = scanHighVelocityEndgame(frozenEvents, frozenCtx);
    const r2 = scanHighVelocityEndgame(frozenEvents, frozenCtx);
    expect(r1).toHaveLength(1);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    expect(r1[0]).toEqual({
      kind: 'ENDGAME_VEL',
      strategyArm: 'endgame-bond',
      conditionId: 'cid-default',
      question: 'Will Bitcoin close above 100k on December 20?',
      eventTitle: 'BTC December?',
      theme: 'btc',
      themeCapped: false,
      onCooldown: false,
      recommendedSide: 'YES',
      marketMidPrice: 0.87,
      hoursToExpiry: 48,
      velocityBpsPerDay: 500,
      estimatedEdge: 0.1,
      liquidityUsd: 6000,
      volume24hr: 12000,
      rankScore: 500,
      alphaSummary: 'LOW-UMA YES@0.870 exp=48h -> 500bps/day carry',
      alreadyOpen: false,
    });
  });

  it('EV13b signal has exactly the 18 locked fields (sorted)', () => {
    const s = first(run([mk()]));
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
  });

  it('EV13c constants: kind ENDGAME_VEL / strategyArm endgame-bond / alreadyOpen false', () => {
    const s = first(run([mk()]));
    expect(s.kind).toBe('ENDGAME_VEL');
    expect(s.strategyArm).toBe('endgame-bond');
    expect(s.alreadyOpen).toBe(false);
  });

  it('EV13d barrel re-export is reference-identical to direct import', () => {
    expect(barrelScanHighVelocityEndgame).toBe(scanHighVelocityEndgame);
  });
});