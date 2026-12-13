/**
 * poly-quant-mentor-explainer.invariant.test.ts — EVERGREEN-INVARIANT-POLY-QUANT-MENTOR-EXPLAINER
 *
 * Locks the implicit invariants (I1–I23) of the deterministic Vietnamese Quant Mentor presenter:
 * glossary determinism, fail-closed numeric sanitization (NaN/Infinity/negative), structural
 * invariants of both renderers, CLV bands, harvest binding, and the regressions BUG-A/BUG-B
 * (NaN/Infinity sessionSeq leak) + BUG-C (winRate outside [0,1] leaking as e.g. 500.0%).
 *
 * Deterministic only — no property-test library, no clock, no network.
 */
import { describe, expect, it } from 'vitest';
import {
  decodeSignalGlossaries,
  formatCompactQuantMentorLines,
  formatDetailedQuantMentorReport,
  type MentorScorecardInput,
  type QuantMentorInput,
} from '../poly-quant-mentor-explainer';
import { computeWarPosture } from '../poly-binh-phap-engine';
import { evaluateHarvestCandidates } from '../poly-harvest-and-shadow-weapons';

/** I12: no NaN/undefined/Infinity may ever leak into rendered mentor output. */
const LEAK = /NaN|undefined|Infinity/;

const sc = (over: Partial<MentorScorecardInput> = {}): MentorScorecardInput => ({
  total: 10,
  open: 2,
  closed: 8,
  winRate: 0.5,
  dailyRealizedPnl: -10,
  totalRealizedPnl: -10,
  brierScore: null,
  scoredCount: 0,
  totalOpenExposureUsd: 100,
  ...over,
});

const compact = (input: QuantMentorInput): string[] => formatCompactQuantMentorLines(input);
const detailed = (input: QuantMentorInput): string => formatDetailedQuantMentorReport(input);

// A trade that qualifies for [HARVEST_NOW]: YES entry 0.35, fair 0.55 -> initialEdge 0.20,
// mtm 0.53 -> captured ratio 0.90 >= 0.80, mtm_pnl $4.22 >= $1.50.
const harvestTrade = {
  id: 'hv1',
  side: 'YES',
  mode: 'active',
  entry_price: 0.35,
  mtm_price: 0.53,
  mtm_pnl: 4.22,
  est_prob: 0.55,
};

describe('EVERGREEN-INVARIANT-POLY-QUANT-MENTOR-EXPLAINER', () => {
  // ---- I1/I5: glossary order determinism + repeated-call purity (no regex lastIndex state) ----
  it('I1/I5: decodeSignalGlossaries is order-stable (glossary order, not input order) and repeat-pure', () => {
    const a = decodeSignalGlossaries('TUYET_DIA AN_BINH');
    const b = decodeSignalGlossaries('AN_BINH TUYET_DIA');
    expect(a.map((g) => g.code)).toEqual(['AN_BINH', 'TUYET_DIA']);
    expect(b.map((g) => g.code)).toEqual(['AN_BINH', 'TUYET_DIA']);
    // Repeated identical calls must be deep-equal (guards against future global-regex state bugs).
    expect(decodeSignalGlossaries('AN_BINH')).toEqual(decodeSignalGlossaries('AN_BINH'));
  });

  // ---- I2: case-insensitive decoding ----
  it('I2: decodes lowercase/mixed-case veto codes', () => {
    const codes = decodeSignalGlossaries('an_binh TuyEt_dIA P3_tail_risk_stake_cap').map((g) => g.code);
    expect(codes).toEqual(['AN_BINH', 'TUYET_DIA', 'P3_TAIL_RISK_STAKE_CAP']);
  });

  // ---- I3: fail-closed on non-string input ----
  it('I3: null/undefined/empty input decodes to [] without throwing', () => {
    expect(decodeSignalGlossaries(null as unknown as string)).toEqual([]);
    expect(decodeSignalGlossaries(undefined as unknown as string)).toEqual([]);
    expect(decodeSignalGlossaries('')).toEqual([]);
    expect(decodeSignalGlossaries('no codes here at all')).toEqual([]);
  });

  // ---- I4: no duplicate codes ----
  it('I4: repeated code occurrences collapse to a single entry', () => {
    const gloss = decodeSignalGlossaries('AN_BINH AN_BINH an_binh');
    expect(gloss).toHaveLength(1);
    expect(gloss[0].code).toBe('AN_BINH');
  });

  // ---- I4b: every documented code is individually decodable (glossary completeness) ----
  it('I4b: all 9 CODE_GLOSSARY codes decode individually with non-empty meanings', () => {
    const known = [
      'AN_BINH', 'TUYET_DIA', 'QUAI_DIA', 'INTRADAY_CANDLE_TOUCH', 'TIMEZONE_CUTOFF',
      'SUBJECTIVE_WORDING', 'IMMINENT_EXPIRY', 'L4_ZERO_STREAK', 'P3_TAIL_RISK_STAKE_CAP',
    ];
    for (const code of known) {
      const gloss = decodeSignalGlossaries(`VETO ${code}`);
      expect(gloss.map((g) => g.code)).toContain(code);
      expect(gloss.find((g) => g.code === code)!.meaning.length).toBeGreaterThan(0);
    }
  });

  // ---- I6: non-finite dailyRealizedPnl fails closed to AN_BINH freeze ----
  it('I6: NaN/±Infinity dailyRealizedPnl fail closed to AN_BINH posture', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const lines = compact({ scorecard: sc({ dailyRealizedPnl: bad }), openTrades: [], handoff: null });
      expect(lines[4]).toContain('AN_BINH');
      expect(lines[4]).not.toMatch(LEAK);
    }
  });

  // ---- I6b: posture band boundaries match computeWarPosture contract ----
  it('I6b: posture bands — -60 AN_BINH, -44 PHONG_NGU, -20 CHINH_CHIEN, +20 w/ brier null CHINH_CHIEN', () => {
    const modeOf = (dailyRealizedPnl: number, brierScore: number | null): string =>
      compact({ scorecard: sc({ dailyRealizedPnl, brierScore }), openTrades: [], handoff: null })[4];
    expect(modeOf(-60, null)).toContain('AN_BINH');
    expect(modeOf(-44, null)).toContain('PHONG_NGU');
    expect(modeOf(-20, null)).toContain('CHINH_CHIEN');
    expect(modeOf(20, null)).toContain('CHINH_CHIEN');
  });

  // ---- I7: closed/open counts clamped to >= 0 integers ----
  it('I7: negative/NaN/fractional counts are clamped and rounded', () => {
    const lines = compact({ scorecard: sc({ closed: -5, open: -3 }), openTrades: [], handoff: null });
    expect(lines[1]).toContain('Mẫu 0/30');
    expect(lines[5]).toContain('0 lệnh mở');

    const nanLines = compact({ scorecard: sc({ closed: Number.NaN, open: Number.NaN }), openTrades: [], handoff: null });
    expect(nanLines[1]).toContain('Mẫu 0/30');

    const fracLines = compact({ scorecard: sc({ closed: 8.6 }), openTrades: [], handoff: null });
    expect(fracLines[1]).toContain('Mẫu 9/30');
  });

  // ---- I8: brierScore gate — only finite values render; TONG_CONG requires [0, 0.18] ----
  it('I8: NaN/Infinity brier render n/a; TONG_CONG boundary inclusive at 0.18, exclusive above', () => {
    const nanLines = compact({ scorecard: sc({ brierScore: Number.NaN }), openTrades: [], handoff: null });
    expect(nanLines[1]).toContain('Brier=n/a');
    const infLines = compact({ scorecard: sc({ brierScore: Number.POSITIVE_INFINITY }), openTrades: [], handoff: null });
    expect(infLines[1]).toContain('Brier=n/a');

    const atBoundary = compact({ scorecard: sc({ dailyRealizedPnl: 20, brierScore: 0.18 }), openTrades: [], handoff: null });
    expect(atBoundary[4]).toContain('TONG_CONG');
    const above = compact({ scorecard: sc({ dailyRealizedPnl: 20, brierScore: 0.181 }), openTrades: [], handoff: null });
    expect(above[4]).toContain('CHINH_CHIEN');
    const negative = compact({ scorecard: sc({ dailyRealizedPnl: 20, brierScore: -0.01 }), openTrades: [], handoff: null });
    expect(negative[4]).toContain('CHINH_CHIEN');
  });

  // ---- I9: zero-trade streak clamped to >= 0; shadow advice only at >= 5 ----
  it('I9: negative/NaN streak clamp to 0; shadow advice fires exactly at streak >= 5', () => {
    const neg = compact({ scorecard: sc(), openTrades: [], handoff: { consecutiveZeroTradeTurns: -7 } });
    expect(neg[3]).toContain('zeroStreak=0');
    expect(neg[3]).not.toContain('Nên bắn 1 shadow');

    const nan = compact({ scorecard: sc(), openTrades: [], handoff: { consecutiveZeroTradeTurns: Number.NaN } });
    expect(nan[3]).toContain('zeroStreak=0');

    const four = compact({ scorecard: sc(), openTrades: [], handoff: { consecutiveZeroTradeTurns: 4 } });
    expect(four[3]).not.toContain('Nên bắn 1 shadow');
    const five = compact({ scorecard: sc(), openTrades: [], handoff: { consecutiveZeroTradeTurns: 5 } });
    expect(five[3]).toContain('Nên bắn 1 shadow $0-risk.');
  });

  // ---- I10: handoff optional — null/undefined degrade to defaults, never crash ----
  it('I10: null/undefined handoff renders Seq #? and never throws', () => {
    const a = compact({ scorecard: sc(), openTrades: [], handoff: null });
    const b = compact({ scorecard: sc(), openTrades: [] });
    expect(a[0]).toContain('Seq #?');
    expect(b[0]).toContain('Seq #?');
    expect(detailed({ scorecard: sc(), openTrades: [], handoff: null })).toContain('Seq #?');
  });

  // ---- I11: compact renderer structural invariant — always exactly 6 lines ----
  it('I11: compact output is always header + 5 pillar lines for any input', () => {
    const battery: QuantMentorInput[] = [
      { scorecard: sc(), openTrades: [], handoff: null },
      {
        scorecard: {
          total: Number.NaN, open: Number.NaN, closed: Number.NaN, winRate: Number.NaN,
          dailyRealizedPnl: Number.NaN, totalRealizedPnl: Number.NaN, brierScore: Number.NaN,
          scoredCount: Number.NaN, totalOpenExposureUsd: Number.NaN,
        },
        openTrades: [],
        handoff: { sessionSeq: Number.NaN, consecutiveZeroTradeTurns: Number.NaN },
      },
      {
        scorecard: sc({ closed: 200, winRate: 1 }),
        openTrades: [harvestTrade, { ...harvestTrade, id: 'hv2', mtm_pnl: Number.NaN, mtm_price: null }],
        handoff: { sessionSeq: 1, lastSummary: 'AN_BINH TUYET_DIA QUAI_DIA IMMINENT_EXPIRY' },
      },
    ];
    for (const input of battery) {
      const lines = compact(input);
      expect(lines).toHaveLength(6);
      expect(lines[0]).toContain('GÓC QUANT MENTOR');
      for (let i = 1; i <= 5; i++) expect(lines[i]).toContain(`${i}.`);
    }
  });

  // ---- I12 + BUG-A/BUG-B regressions: no NaN/undefined/Infinity leak anywhere ----
  it('I12/BUG-A/BUG-B: adversarial battery leaks no NaN/undefined/Infinity into either renderer', () => {
    const adversarial: QuantMentorInput = {
      scorecard: {
        total: Number.NaN, open: -4, closed: Number.POSITIVE_INFINITY, winRate: Number.NaN,
        dailyRealizedPnl: Number.NaN, totalRealizedPnl: Number.NEGATIVE_INFINITY,
        brierScore: Number.NaN, scoredCount: Number.NaN, totalOpenExposureUsd: Number.NaN,
      },
      openTrades: [
        { id: 'a1', side: 'YES', entry_price: Number.NaN, mtm_price: Number.NaN, mtm_pnl: Number.NaN, clv_bps: Number.NaN },
        { id: 'a2', side: 'NO', entry_price: 0.5, mtm_price: 0.6, mtm_pnl: Number.POSITIVE_INFINITY, clv_bps: Number.NaN },
      ],
      handoff: { sessionSeq: Number.NaN, lastMode: 'watch', lastSummary: '', consecutiveZeroTradeTurns: Number.NaN },
    };
    const cLines = compact(adversarial);
    const dReport = detailed(adversarial);
    for (const line of cLines) expect(line).not.toMatch(LEAK);
    expect(dReport).not.toMatch(LEAK);
    // BUG-A/BUG-B direct regression: NaN and Infinity sessionSeq render as '?'
    expect(cLines[0]).toContain('Seq #?');
    expect(dReport).toContain('Seq #?');
    // Valid seq still renders verbatim.
    expect(compact({ scorecard: sc(), openTrades: [], handoff: { sessionSeq: 479 } })[0]).toContain('Seq #479');
  });

  // ---- I13 + BUG-C regression: win% only for finite winRate in [0,1] with a real sample ----
  it('I13/BUG-C: out-of-range winRate (5, -0.2) renders n/a; valid fractions render as %', () => {
    const over = compact({ scorecard: sc({ winRate: 5 }), openTrades: [], handoff: null });
    expect(over[1]).toContain('Win=n/a');
    const negative = compact({ scorecard: sc({ winRate: -0.2 }), openTrades: [], handoff: null });
    expect(negative[1]).toContain('Win=n/a');
    const valid = compact({ scorecard: sc({ winRate: 0.5, closed: 8 }), openTrades: [], handoff: null });
    expect(valid[1]).toContain('Win=50.0%');
    const noSample = compact({ scorecard: sc({ winRate: 0.5, closed: 0 }), openTrades: [], handoff: null });
    expect(noSample[1]).toContain('Win=n/a');
    const boundary = compact({ scorecard: sc({ winRate: 1, closed: 10 }), openTrades: [], handoff: null });
    expect(boundary[1]).toContain('Win=100.0%');
    const zero = compact({ scorecard: sc({ winRate: 0, closed: 10 }), openTrades: [], handoff: null });
    expect(zero[1]).toContain('Win=0.0%');
  });

  // ---- I14: sample-size note bands at 30 and 150 ----
  it('I14: sample note bands — <30 insufficient, 30..149 preliminary, >=150 OOS-ready', () => {
    const note = (closed: number): string =>
      compact({ scorecard: sc({ closed }), openTrades: [], handoff: null })[1];
    expect(note(29)).toContain('CHƯA đủ ý nghĩa thống kê');
    expect(note(30)).toContain('đạt sơ bộ');
    expect(note(149)).toContain('đạt sơ bộ');
    expect(note(150)).toContain('đủ chuẩn kiểm chứng OOS');
  });

  // ---- I15: compact micro-note caps glossary codes at 2 ----
  it('I15: compact micro-note shows at most 2 glossary codes', () => {
    const lines = compact({
      scorecard: sc(),
      openTrades: [],
      handoff: { lastSummary: 'AN_BINH TUYET_DIA QUAI_DIA IMMINENT_EXPIRY' },
    });
    expect(lines[2]).toContain('AN_BINH');
    expect(lines[2]).toContain('TUYET_DIA');
    expect(lines[2]).not.toContain('QUAI_DIA');
    expect(lines[2]).not.toContain('IMMINENT_EXPIRY');
  });

  // ---- I16: rendered posture mode always equals computeWarPosture on sanitized inputs ----
  it('I16: compact posture mode is consistent with computeWarPosture across a (daily, brier) battery', () => {
    const cases: Array<[number, number | null]> = [
      [-60, null], [-44, null], [-30, 0.05], [-20, null], [0, null], [10, 0.1], [20, null], [20, 0.18], [20, 0.25], [50, 0.01],
    ];
    for (const [dailyRealizedPnl, brierScore] of cases) {
      const expected = computeWarPosture({ dailyRealizedPnl, openMtmPnl: 0, brierScore }).mode;
      const rendered = compact({ scorecard: sc({ dailyRealizedPnl, brierScore }), openTrades: [], handoff: null })[4];
      expect(rendered).toContain(expected);
    }
    // NaN daily fails closed to -50 -> AN_BINH (same as passing -50 directly).
    const nanRendered = compact({ scorecard: sc({ dailyRealizedPnl: Number.NaN }), openTrades: [], handoff: null })[4];
    expect(nanRendered).toContain(computeWarPosture({ dailyRealizedPnl: -50, openMtmPnl: 0, brierScore: null }).mode);
  });

  // ---- I17: detailed report structure — trailing newline, embeds all 5 pillars, true position count ----
  it('I17: detailed report ends with newline, embeds all 5 pillar lines, header count = openTrades.length', () => {
    const input: QuantMentorInput = { scorecard: sc(), openTrades: [harvestTrade], handoff: { sessionSeq: 7 } };
    const report = detailed(input);
    expect(report.endsWith('\n')).toBe(true);
    const cLines = compact(input);
    for (const pillar of cLines.slice(1)) expect(report).toContain(pillar);
    expect(report).toContain('PHAN TICH VI THE DANG MO (1)');
  });

  // ---- I18: position rows capped at 12 even when more trades are open ----
  it('I18: detailed report renders at most 12 position rows but reports the true open count', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({
      id: `t${i}`, side: 'YES', entry_price: 0.5, mtm_price: 0.5, mtm_pnl: 0,
    }));
    const report = detailed({ scorecard: sc({ open: 15 }), openTrades: many, handoff: null });
    expect(report).toContain('PHAN TICH VI THE DANG MO (15)');
    const rows = report.split('\n').filter((l) => l.startsWith('  - '));
    expect(rows).toHaveLength(12);
    expect(rows[0]).toContain('t0');
    expect(rows[11]).toContain('t11');
    expect(report).not.toContain('  - t12 ');
  });

  // ---- I19: empty book placeholder ----
  it('I19: zero open trades renders the placeholder line', () => {
    const report = detailed({ scorecard: sc({ open: 0 }), openTrades: [], handoff: null });
    expect(report).toContain('(Chua co vi the mo nao trong so paper-trades.db)');
  });

  // ---- I20: CLV interpretation bands (>=50 good, <=-50 bad, else neutral, null/NaN n/a) ----
  it('I20: CLV bands — +50/-50 boundaries inclusive, interior neutral, null/NaN n/a', () => {
    const row = (clv_bps: number | null): string => {
      const report = detailed({
        scorecard: sc(),
        openTrades: [{ id: 'c1', side: 'YES', entry_price: 0.5, mtm_price: 0.5, mtm_pnl: 0, clv_bps }],
        handoff: null,
      });
      return report.split('\n').find((l) => l.startsWith('  - c1'))!;
    };
    expect(row(50)).toContain('CLV=+50bps (tot:');
    expect(row(49)).toContain('(trung tinh)');
    expect(row(-50)).toContain('CLV=-50bps (xau:');
    expect(row(-49)).toContain('(trung tinh)');
    expect(row(null)).toContain('CLV=n/a');
    expect(row(Number.NaN)).toContain('CLV=n/a');
  });

  // ---- I21: non-finite entry price renders n/a ----
  it('I21: NaN entry_price renders @n/a without leaking', () => {
    const report = detailed({
      scorecard: sc(),
      openTrades: [{ id: 'e1', side: 'NO', entry_price: Number.NaN, mtm_price: 0.4, mtm_pnl: -1 }],
      handoff: null,
    });
    expect(report).toContain('e1 NO@n/a');
    expect(report).not.toMatch(LEAK);
  });

  // ---- I22: harvest tag binding — only qualifying active trades tagged; shadow excluded; top-MTM first ----
  it('I22: [HARVEST_NOW] tag binds only to qualifying non-shadow trades; compact cites top-MTM harvest', () => {
    const shadow = { ...harvestTrade, id: 'sh1', mode: 'shadow' };
    const loser = { ...harvestTrade, id: 'lz1', mtm_pnl: 0.5 }; // below $1.50 floor
    const report = detailed({
      scorecard: sc(),
      openTrades: [harvestTrade, shadow, loser],
      handoff: null,
    });
    const rowOf = (id: string): string => report.split('\n').find((l) => l.startsWith(`  - ${id} `))!;
    expect(rowOf('hv1')).toContain('[HARVEST_NOW:');
    expect(rowOf('sh1')).not.toContain('[HARVEST_NOW');
    expect(rowOf('lz1')).not.toContain('[HARVEST_NOW');

    // evaluateHarvestCandidates sorts by mtmPnlUsd desc -> compact expNote cites the top harvest id.
    const two = [
      { ...harvestTrade, id: 'low', mtm_pnl: 2.0 },
      { ...harvestTrade, id: 'high', mtm_pnl: 9.9 },
    ];
    const harvests = evaluateHarvestCandidates(two);
    expect(harvests[0].tradeId).toBe('high');
    const lines = compact({ scorecard: sc(), openTrades: two, handoff: null });
    expect(lines[5]).toContain('2 kèo đạt [HARVEST_NOW]');
    expect(lines[5]).toContain('high');
    expect(lines[5]).toContain('+$9.90');
  });

  // ---- I23: conditional sections — glossary & handoff summary render only when present ----
  it('I23: glossary section and handoff-summary section are conditional', () => {
    const noSummary = detailed({ scorecard: sc(), openTrades: [], handoff: null });
    expect(noSummary).not.toContain('DIEN BIEN PHIEN GAN NHAT');
    expect(noSummary).not.toContain('GIAI MA MA CANH BAO');

    const withSummary = detailed({
      scorecard: sc(),
      openTrades: [],
      handoff: { lastSummary: 'VETO TUYET_DIA', firstSafeStep: 'Run poly-ledger watch' },
    });
    expect(withSummary).toContain('DIEN BIEN PHIEN GAN NHAT CUA QWEN-POLY');
    expect(withSummary).toContain('VETO TUYET_DIA');
    expect(withSummary).toContain('Buoc ke tiep: Run poly-ledger watch');
    expect(withSummary).toContain('GIAI MA MA CANH BAO PHIEN GAN NHAT');
    expect(withSummary).toContain('TUYET_DIA:');
  });
});