/**
 * poly-profit-proof-format.invariant.test.ts — Invariant & Property Tests
 * for the profit-proof CLI text formatter (poly-profit-proof-format.ts →
 * formatPolyProfitProofReport).
 *
 * EVERGREEN-INVARIANT-POLY-PROFIT-PROOF-FORMAT: Hunt implicit invariants &
 * counterexamples in the "honest evidence" audit renderer.
 *
 * Locks down (code loci in poly-profit-proof-format.ts):
 *  I1  Structural invariants: output is a single string ending in exactly one
 *      trailing newline, starts with the fixed audit banner, ends with the
 *      verdict line, and contains every section header. Well-formed reports
 *      render byte-identically to the pre-hardening golden format (no
 *      presentation drift for the live CLI surface).
 *  I2  USD rendering contract: finite numbers render `$${n.toFixed(2)}`
 *      exactly (2 decimals, `$-x.xx` sign style, `$0.00` for zero — never
 *      `$-0.00` since round2 normalizes -0 upstream, and the formatter must
 *      not re-introduce it).
 *  I3  BUG-6 regression — no NaN/undefined leakage or crash: a hostile or
 *      partially-populated report (NaN PnL, undefined PnL, undefined
 *      reasons/byStrategy arrays, Infinity) must NEVER throw and NEVER emit
 *      the literal strings "NaN" or "undefined". Non-finite USD degrades to
 *      the explicit `n/a` sentinel; missing arrays render as empty sections;
 *      Infinity MTM (finite toFixed output "Infinity") is also caught by the
 *      usd() guard.
 *  I4  meanCLV rendering: null → `N/A`; finite values keep the signed style
 *      (`+12.5bps`, `-12.5bps`; the gate is `>= 0` so zero prints `+0bps`);
 *      non-finite (NaN/Infinity) degrades to `N/A`, never `NaNbps`.
 *  I5  Conditional suppressions: `unpricedClosed > 0` appends the
 *      `, N unpriced` suffix; `unpricedClosed === 0` omits it entirely;
 *      `modernClosedLower95Usd === null` renders `N/A (<30 closed)`;
 *      legacy arms get the ` [LEGACY]` tag and modern arms never do.
 *  I6  Purity & determinism: the formatter is a pure function — same report
 *      produces byte-identical output, the input report is never mutated,
 *      and no I/O occurs.
 */

import { describe, it, expect } from 'vitest';
import { formatPolyProfitProofReport } from '../poly-profit-proof-format';
import type {
  PolyProfitProofReport,
  StrategyArmProofSummary,
} from '../poly-profit-proof-types';

/** Deterministic well-formed report fixture (no Math.random, no timestamps). */
function makeReport(overrides: Partial<PolyProfitProofReport> = {}): PolyProfitProofReport {
  const modernArm: StrategyArmProofSummary = {
    strategy: 'barrier-vol-quant',
    isLegacy: false,
    total: 30,
    open: 3,
    closed: 27,
    unpricedClosed: 0,
    wins: 10,
    losses: 16,
    breakevens: 1,
    winRate: 0.3846,
    closedPnlUsd: -60.2,
    openMtmPnlUsd: -1.5,
    combinedPnlUsd: -61.7,
    openWithClvCount: 2,
    openPositiveClvCount: 1,
    meanClvBps: -12.5,
    exitReasons: {},
  };
  const legacyArm: StrategyArmProofSummary = {
    ...modernArm,
    strategy: 'legacy-desk',
    isLegacy: true,
    total: 10,
    open: 2,
    closed: 8,
    wins: 3,
    losses: 5,
    breakevens: 0,
    closedPnlUsd: -5,
    openMtmPnlUsd: -0.9,
    combinedPnlUsd: -5.9,
    meanClvBps: null,
  };
  return {
    dbPath: 'data/paper-trades.db',
    l2Dir: 'data/l2',
    l2FileCount: 3,
    l2DistinctDays: 2,
    verdict: 'INSUFFICIENT_SAMPLE_NOT_YET_PROVEN',
    allActiveClosed: 51,
    allActiveUnpricedClosed: 0,
    allActiveWins: 20,
    allActiveLosses: 30,
    allActiveBreakevens: 1,
    allActiveClosedPnlUsd: -111.83,
    allActiveOpen: 5,
    allActiveOpenMtmPnlUsd: -2.4,
    allActiveCombinedPnlUsd: -114.23,
    shadowCount: 4,
    otherModeCount: 0,
    legacyClosedCount: 10,
    legacyClosedPnlUsd: -5,
    modernClosedCount: 41,
    modernUnpricedClosedCount: 0,
    modernWins: 15,
    modernLosses: 25,
    modernBreakevens: 1,
    modernClosedPnlUsd: -100.5,
    modernOpenMtmPnlUsd: -2.4,
    modernCombinedPnlUsd: -102.9,
    modernOpenWithClvCount: 3,
    modernOpenPositiveClvCount: 1,
    meanModernClosedPnlUsd: -2.45,
    modernClosedLower95Usd: null,
    lowEntryEarlyStopLossCount: 2,
    lowEntryEarlyStopLossPnlUsd: -16,
    byStrategy: [modernArm, legacyArm],
    reasons: ['Closed PolyKit v3/v4 sample=41 < 150'],
    ...overrides,
  };
}

describe('I1 — structural invariants & golden format', () => {
  it('ends with exactly one trailing newline and starts with the banner', () => {
    const out = formatPolyProfitProofReport(makeReport());
    expect(out.startsWith('=== POLYKIT PROFIT PROOF AUDIT (HONEST EVIDENCE) ===\n')).toBe(true);
    expect(out.endsWith('\n')).toBe(true);
    expect(out.endsWith('\n\n')).toBe(false);
  });

  it('contains every section header and ends with the verdict line', () => {
    const out = formatPolyProfitProofReport(makeReport());
    for (const header of [
      'DB Source',
      'L2 Coverage',
      'All Active Closed',
      'All Active Open',
      '  - Legacy Desk',
      '  - PolyKit v3/v4',
      'Shadow Probes',
      'By Strategy Arm:',
      'Evidence & Diagnostics:',
      'Proof Verdict',
    ]) {
      expect(out).toContain(header);
    }
    expect(out.trimEnd().endsWith('Proof Verdict      : INSUFFICIENT_SAMPLE_NOT_YET_PROVEN')).toBe(
      true,
    );
  });

  it('renders the well-formed fixture byte-identically to the golden block', () => {
    const golden = [
      '=== POLYKIT PROFIT PROOF AUDIT (HONEST EVIDENCE) ===',
      'DB Source          : data/paper-trades.db',
      'L2 Coverage        : 2 distinct day(s) across 3 file(s) (dir=data/l2)',
      'All Active Closed  : 51 closed (20W/30L/1BE) | Closed PnL: $-111.83',
      'All Active Open    : 5 open | Open MTM: $-2.40 | Combined: $-114.23',
      '  - Legacy Desk    : 10 closed | Closed PnL: $-5.00',
      '  - PolyKit v3/v4  : 41 closed (15W/25L) | Closed: $-100.50 | Open MTM: $-2.40 | 95% LB/Trade: N/A (<30 closed)',
      'Shadow Probes      : 4',
      'By Strategy Arm:',
      '  - barrier-vol-quant: total=30 (open=3, closed=27, 10W/16L) | closed=$-60.20 | mtm=$-1.50 | meanCLV=-12.5bps',
      '  - legacy-desk [LEGACY]: total=10 (open=2, closed=8, 3W/5L) | closed=$-5.00 | mtm=$-0.90 | meanCLV=N/A',
      'Evidence & Diagnostics:',
      '  - Closed PolyKit v3/v4 sample=41 < 150',
      'Proof Verdict      : INSUFFICIENT_SAMPLE_NOT_YET_PROVEN',
      '',
    ].join('\n');
    expect(formatPolyProfitProofReport(makeReport())).toBe(golden);
  });
});

describe('I2 — USD rendering contract', () => {
  it('renders finite values with exactly 2 decimals and the $-x.xx sign style', () => {
    const out = formatPolyProfitProofReport(makeReport());
    expect(out).toContain('Closed PnL: $-111.83');
    expect(out).toContain('Open MTM: $-2.40');
    expect(out).toContain('closed=$-60.20');
  });

  it('renders zero as $0.00, never $-0.00 (round2 normalizes -0 upstream)', () => {
    const out = formatPolyProfitProofReport(
      makeReport({
        allActiveClosedPnlUsd: 0,
        allActiveOpenMtmPnlUsd: 0,
        allActiveCombinedPnlUsd: 0,
        legacyClosedPnlUsd: 0,
        modernClosedPnlUsd: 0,
      }),
    );
    expect(out).toContain('$0.00');
    expect(out).not.toContain('$-0.00');
  });

  it('rounds to cents like toFixed (0.005 → $0.01)', () => {
    const out = formatPolyProfitProofReport(makeReport({ allActiveClosedPnlUsd: 0.005 }));
    expect(out).toContain('Closed PnL: $0.01');
  });
});

describe('I3 — BUG-6 regression: no NaN/undefined leakage or crash', () => {
  it('degrades NaN PnL fields to the n/a sentinel instead of printing NaN', () => {
    const out = formatPolyProfitProofReport(
      makeReport({
        allActiveClosedPnlUsd: Number.NaN,
        modernClosedPnlUsd: Number.NaN,
        legacyClosedPnlUsd: Number.NaN,
      }),
    );
    expect(out).not.toContain('NaN');
    expect(out).toContain('Closed PnL: n/a');
    expect(out).toContain('Closed: n/a');
  });

  it('never throws on undefined PnL fields (pre-hardening: toFixed TypeError)', () => {
    const hostile = makeReport({
      allActiveClosedPnlUsd: undefined as unknown as number,
      modernOpenMtmPnlUsd: undefined as unknown as number,
      allActiveCombinedPnlUsd: undefined as unknown as number,
      legacyClosedPnlUsd: undefined as unknown as number,
    });
    let out = '';
    expect(() => {
      out = formatPolyProfitProofReport(hostile);
    }).not.toThrow();
    expect(out).not.toContain('undefined');
    expect(out).toContain('Closed PnL: n/a');
  });

  it('never throws on undefined byStrategy/reasons arrays; renders empty sections', () => {
    const hostile = makeReport({
      byStrategy: undefined as unknown as StrategyArmProofSummary[],
      reasons: undefined as unknown as readonly string[],
    });
    let out = '';
    expect(() => {
      out = formatPolyProfitProofReport(hostile);
    }).not.toThrow();
    expect(out).not.toContain('undefined');
    // Section headers survive back-to-back; verdict line still terminates the block.
    expect(out).toContain('By Strategy Arm:\nEvidence & Diagnostics:\n');
    expect(out.trimEnd().endsWith('Proof Verdict      : INSUFFICIENT_SAMPLE_NOT_YET_PROVEN')).toBe(
      true,
    );
  });

  it('degrades Infinity fields to n/a (never prints Infinity)', () => {
    const out = formatPolyProfitProofReport(
      makeReport({
        allActiveOpenMtmPnlUsd: Number.POSITIVE_INFINITY,
        allActiveCombinedPnlUsd: Number.NEGATIVE_INFINITY,
      }),
    );
    expect(out).not.toContain('Infinity');
    expect(out).toContain('Open MTM: n/a | Combined: n/a');
  });

  it('degrades a hostile arm row with NaN/Infinity money to n/a', () => {
    const out = formatPolyProfitProofReport(
      makeReport({
        byStrategy: [
          {
            ...makeReport().byStrategy[0],
            closedPnlUsd: Number.NaN,
            openMtmPnlUsd: Number.POSITIVE_INFINITY,
          },
        ],
      }),
    );
    expect(out).toContain('closed=n/a | mtm=n/a');
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('Infinity');
  });

  it('degrades string-typed money and -0 inputs safely', () => {
    const out = formatPolyProfitProofReport(
      makeReport({
        allActiveClosedPnlUsd: '12.5' as unknown as number,
        allActiveOpenMtmPnlUsd: -0,
      }),
    );
    expect(out).toContain('Closed PnL: n/a'); // string never coerces to $12.50
    expect(out).toContain('Open MTM: $0.00'); // -0 renders $0.00, never $-0.00
    expect(out).not.toContain('$-0.00');
  });

  it('degrades a non-array-but-truthy byStrategy/reasons to empty sections', () => {
    let out = '';
    expect(() => {
      out = formatPolyProfitProofReport(
        makeReport({
          byStrategy: {} as unknown as readonly StrategyArmProofSummary[],
          reasons: 'not-an-array' as unknown as readonly string[],
        }),
      );
    }).not.toThrow();
    expect(out).toContain('By Strategy Arm:\nEvidence & Diagnostics:\n');
  });

  it('never emits the literals NaN or undefined for ANY hostile field combination', () => {
    const hostile = makeReport({
      allActiveClosedPnlUsd: Number.NaN,
      allActiveOpenMtmPnlUsd: undefined as unknown as number,
      modernClosedLower95Usd: Number.NaN,
      byStrategy: [
        {
          ...makeReport().byStrategy[0],
          closedPnlUsd: undefined as unknown as number,
          meanClvBps: Number.NaN,
        },
      ],
      reasons: undefined as unknown as readonly string[],
    });
    const out = formatPolyProfitProofReport(hostile);
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('undefined');
    expect(out).toContain('95% LB/Trade: n/a');
  });
});

describe('I4 — meanCLV rendering', () => {
  it('renders null as N/A and finite values with the signed style', () => {
    const arms = (meanClvBps: number | null) => [
      { ...makeReport().byStrategy[0], meanClvBps },
    ];
    expect(formatPolyProfitProofReport(makeReport({ byStrategy: arms(null) }))).toContain(
      'meanCLV=N/A',
    );
    expect(formatPolyProfitProofReport(makeReport({ byStrategy: arms(12.5) }))).toContain(
      'meanCLV=+12.5bps',
    );
    expect(formatPolyProfitProofReport(makeReport({ byStrategy: arms(-12.5) }))).toContain(
      'meanCLV=-12.5bps',
    );
  });

  it('renders zero bps with the + sign (sign gate is >= 0, so 0 is signed)', () => {
    // Locked contract: the gate is `>= 0`, so zero mean CLV prints `+0bps`.
    const out = formatPolyProfitProofReport(
      makeReport({ byStrategy: [{ ...makeReport().byStrategy[0], meanClvBps: 0 }] }),
    );
    expect(out).toContain('meanCLV=+0bps');
  });

  it('degrades non-finite bps to N/A, never NaNbps', () => {
    const out = formatPolyProfitProofReport(
      makeReport({
        byStrategy: [
          { ...makeReport().byStrategy[0], meanClvBps: Number.NaN },
          { ...makeReport().byStrategy[1], meanClvBps: Number.POSITIVE_INFINITY },
        ],
      }),
    );
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('Infinity');
    // Both supplied arms degrade to N/A (the legacy fixture arm already was N/A).
    expect(out.match(/meanCLV=N\/A/g)).toHaveLength(2);
  });
});

describe('I5 — conditional suppressions & tags', () => {
  it('appends the unpriced suffix only when unpricedClosed > 0', () => {
    const zero = formatPolyProfitProofReport(makeReport({ allActiveUnpricedClosed: 0 }));
    expect(zero).toContain('(20W/30L/1BE) |');
    const some = formatPolyProfitProofReport(makeReport({ allActiveUnpricedClosed: 3 }));
    expect(some).toContain('(20W/30L/1BE, 3 unpriced) |');
  });

  it('renders the 95% LB as N/A (<30 closed) when null, else as USD', () => {
    const nullLb = formatPolyProfitProofReport(makeReport({ modernClosedLower95Usd: null }));
    expect(nullLb).toContain('95% LB/Trade: N/A (<30 closed)');
    const lb = formatPolyProfitProofReport(makeReport({ modernClosedLower95Usd: -1.25 }));
    expect(lb).toContain('95% LB/Trade: $-1.25');
  });

  it('tags legacy arms [LEGACY] and never tags modern arms', () => {
    const out = formatPolyProfitProofReport(makeReport());
    expect(out).toContain('- legacy-desk [LEGACY]:');
    expect(out).toContain('- barrier-vol-quant:');
    expect(out).not.toContain('- barrier-vol-quant [LEGACY]:');
  });

  it('renders empty byStrategy/reasons as well-formed empty sections', () => {
    const out = formatPolyProfitProofReport(makeReport({ byStrategy: [], reasons: [] }));
    expect(out).toContain('By Strategy Arm:\nEvidence & Diagnostics:\n');
    expect(out.endsWith('\n')).toBe(true);
    expect(out).not.toContain('NaN');
  });
});

describe('I6 — purity & determinism', () => {
  it('is deterministic: same report => byte-identical output', () => {
    const report = makeReport();
    expect(formatPolyProfitProofReport(report)).toBe(formatPolyProfitProofReport(report));
  });

  it('is pure: does not mutate the input report or its nested arrays', () => {
    const report = makeReport();
    const snapshot = JSON.parse(JSON.stringify(report));
    formatPolyProfitProofReport(report);
    expect(JSON.parse(JSON.stringify(report))).toEqual(snapshot);
  });

  it('arm order is preserved exactly as supplied (formatter does not re-sort)', () => {
    const report = makeReport();
    const [modern, legacy] = report.byStrategy;
    const out = formatPolyProfitProofReport(
      makeReport({ byStrategy: [legacy, modern] }),
    );
    expect(out.indexOf('- legacy-desk [LEGACY]:')).toBeLessThan(
      out.indexOf('- barrier-vol-quant:'),
    );
  });
});