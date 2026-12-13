/**
 * poly-quant-mentor-tui.invariant.test.ts — EVERGREEN-INVARIANT-POLY-QUANT-MENTOR-TUI
 *
 * Locks the implicit invariants (I1–I14) of the Bloomberg-style Quant Mentor TUI renderer:
 * fail-closed seq label (BUG-TUI-1: NaN/Infinity sessionSeq leaked raw into the header because
 * `??` only catches null/undefined), fail-closed trade id (BUG-TUI-2: empty/missing ids rendered
 * a blank ID column), invalid-Date clock guard, numeric sanitization of scorecard/trade fields, structural box invariants,
 * color-mode equivalence, and determinism.
 *
 * Deterministic only — no property-test library, no clock, no network.
 */
import { describe, expect, it } from 'vitest';
import {
  renderBloombergQuantTerminal,
  type BloombergTuiOpts,
} from '../poly-quant-mentor-tui';
import type {
  MentorHandoffInput,
  MentorOpenTradeRow,
  MentorScorecardInput,
  QuantMentorInput,
} from '../poly-quant-mentor-explainer';

/** No NaN/undefined/Infinity token may ever leak into rendered TUI output. */
const LEAK = /NaN|undefined|Infinity/;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (s: string): string => s.replace(ANSI, '');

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

const trade = (over: Partial<MentorOpenTradeRow> = {}): MentorOpenTradeRow => ({
  id: 'PM-LIVE-ABC1234',
  side: 'YES',
  entry_price: 0.42,
  mtm_pnl: 1.25,
  clv_bps: 30,
  ...over,
});

const input = (
  scorecard: Partial<MentorScorecardInput> = {},
  openTrades: MentorOpenTradeRow[] = [],
  handoff?: MentorHandoffInput | null,
): QuantMentorInput => ({ scorecard: sc(scorecard), openTrades, handoff });

const render = (i: QuantMentorInput, opts: BloombergTuiOpts = {}): string =>
  renderBloombergQuantTerminal(i, { color: false, ...opts });

describe('EVERGREEN-INVARIANT-POLY-QUANT-MENTOR-TUI', () => {
  // ---- I1: BUG-TUI-1 regression — NaN sessionSeq must render '#?' not '#NaN' ----
  it('I1: NaN sessionSeq renders fail-closed "#?" and never leaks "NaN"', () => {
    const out = render(input({}, [], { sessionSeq: NaN }), { columns: 84 });
    expect(out).toContain('#?');
    expect(out).not.toContain('NaN');
    expect(LEAK.test(out)).toBe(false);
  });

  // ---- I2: BUG-TUI-1 regression — Infinity sessionSeq must render '#?' ----
  it('I2: Infinity/-Infinity sessionSeq render fail-closed "#?"', () => {
    for (const seq of [Infinity, -Infinity, Number.MAX_VALUE * 2]) {
      const out = render(input({}, [], { sessionSeq: seq }), { columns: 84 });
      expect(out).toContain('#?');
      expect(LEAK.test(out)).toBe(false);
    }
  });

  // ---- I3: valid numeric sessionSeq renders verbatim (no over-sanitization) ----
  it('I3: finite numeric sessionSeq renders as-is; missing/null renders "#?"', () => {
    expect(render(input({}, [], { sessionSeq: 42 }), { columns: 84 })).toContain('#42');
    expect(render(input({}, [], { sessionSeq: 0 }), { columns: 84 })).toContain('#0');
    expect(render(input({}, [], { sessionSeq: undefined }), { columns: 84 })).toContain('#?');
    expect(render(input({}, [], { sessionSeq: null as unknown as number }), { columns: 84 })).toContain('#?');
    expect(render(input({}, [], null), { columns: 84 })).toContain('#?');
  });

  // ---- I4: BUG-TUI-2 regression — empty/trailing-dash trade ids never render a blank ID column ----
  it('I4: empty id renders "?" and trailing-dash id renders truncated prefix (never blank, never SIDE)', () => {
    const out = render(input({}, [trade({ id: 'PM-LIVE-XYZ-' }), trade({ id: '' })]), { columns: 84 });
    expect(out).not.toContain('PM-LIVE-XYZ-');
    // Position rows use the box char '│' (U+2502); extract the first cell after the box char.
    const cells = out.split('\n')
      .filter((l) => l.includes('│') && /YES/.test(l))
      .map((l) => plain(l).match(/│\s+(\S+)/)?.[1] ?? '');
    expect(cells.length).toBe(2);
    // Exact fallback locks: '' -> '?', 'PM-LIVE-XYZ-' -> 'PM-LIVE' (7-char slice). A blank-ID
    // regression would capture 'YES' (the SIDE cell) here — explicitly excluded.
    expect(cells).toContain('?');
    expect(cells).toContain('PM-LIVE');
    for (const cell of cells) {
      expect(['YES', 'NO']).not.toContain(cell);
      expect(cell.length).toBeGreaterThan(0);
    }
    expect(LEAK.test(out)).toBe(false);
  });

  // ---- I5: structural invariant — every box row fits the requested column width ----
  it('I5: all rendered lines respect the column budget (no overflow, no negative gap)', () => {
    for (const cols of [66, 73, 84, 116, 200, 10]) {
      const width = Math.max(66, Math.min(116, cols));
      const out = render(
        input({ dailyRealizedPnl: -60 }, [trade({ id: 'PM-LIVE-VERYLONGTRADEID999', clv_bps: -550 })], {
          sessionSeq: 7,
          lastSummary: 'AN_BINH freeze triggered by daily loss floor breach with open exposure retained.',
          firstSafeStep: 'Chốt lời từng phần vị thế YES còn lại.',
        }),
        { columns: cols },
      );
      for (const line of out.split('\n').filter((l) => l.length > 0)) {
        expect(plain(line).length).toBeLessThanOrEqual(width);
      }
    }
  });

  // ---- I6: NaN dailyRealizedPnl fails closed to -$50.00 (AN_BINH freeze posture) ----
  it('I6: NaN dailyRealizedPnl renders -$50.00 fail-closed, never "NaN"', () => {
    const out = render(input({ dailyRealizedPnl: NaN }));
    expect(out).toContain('-$50.00');
    expect(out).toContain('AN_BINH');
    expect(LEAK.test(out)).toBe(false);
  });

  // ---- I7: NaN/Negative closed & open counts clamp to 0 ----
  it('I7: NaN/Infinity/negative closed & open counts clamp to 0 in KPI lines', () => {
    const out = render(input({ closed: NaN, open: -5 }));
    expect(out).toContain('0/30');
    expect(out).toContain('OPEN: 0/20');
    expect(LEAK.test(out)).toBe(false);
    const out2 = render(input({ closed: Infinity, open: Infinity }));
    expect(out2).toContain('0/30');
    expect(LEAK.test(out2)).toBe(false);
  });

  // ---- I8: NaN entry_price / clv_bps render 'n/a', never 'NaN' ----
  it('I8: NaN entry_price and clv_bps render "n/a" in the position table', () => {
    const out = render(
      input({}, [trade({ entry_price: NaN, clv_bps: NaN }), trade({ entry_price: Infinity, clv_bps: null })]),
      { columns: 84 },
    );
    expect(out).toContain('n/a');
    expect(LEAK.test(out)).toBe(false);
  });

  // ---- I9: OOS bar gauge stays within [0, width] for any closed count ----
  it('I9: OOS gauge renders exactly width cells for extreme closed counts', () => {
    const cells = (s: string): number => (s.match(/[█░]/g) ?? []).length;
    for (const closed of [0, 15, 30, 999, NaN, -7]) {
      const out = render(input({ closed }), { columns: 84 });
      const barLine = out.split('\n').find((l) => l.includes('OOS')) ?? '';
      expect(cells(barLine)).toBe(10); // cols=84 >= 82 -> full header -> gauge width 10
    }
  });

  // ---- I10: color vs no-color render identical visible text (palette is pure decoration) ----
  it('I10: color and no-color modes produce identical ANSI-stripped output', () => {
    const i = input({ dailyRealizedPnl: -60 }, [trade({ clv_bps: 120 })], {
      sessionSeq: 3,
      lastSummary: 'TUYET_DIA risk detected on open market.',
    });
    expect(plain(renderBloombergQuantTerminal(i, { color: true, columns: 84 })))
      .toBe(plain(render(i, { columns: 84 })));
  });

  // ---- I11: determinism — repeated renders with same input are byte-identical (fixed clock) ----
  it('I11: renderer is deterministic (repeated calls byte-identical with fixed now)', () => {
    const i = input({}, [trade()], { sessionSeq: 9, lastSummary: 'ok' });
    const now = new Date(1797000000000); // fixed epoch — no wall-clock flake across second boundaries
    expect(render(i, { columns: 84, tickIndex: 1, now })).toBe(render(i, { columns: 84, tickIndex: 1, now }));
  });

  // ---- I11b: invalid Date in opts.now fails closed (never renders 'Invalid ') ----
  it('I11b: invalid Date now renders a valid HH:MM:SS, never "Invalid "', () => {
    const out = render(input({}, [], { sessionSeq: 1 }), { columns: 84, now: new Date('not-a-date') });
    expect(out).not.toContain('Invalid');
    expect(out).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(LEAK.test(out)).toBe(false);
  });

  // ---- I12: position table caps at 8 rows regardless of open trade count ----
  it('I12: at most 8 position rows are rendered even with 20 open trades', () => {
    const many = Array.from({ length: 20 }, (_, k) => trade({ id: `PM-LIVE-T${k}`, clv_bps: k - 10 }));
    const out = render(input({}, many), { columns: 84 });
    // shortTradeId slices ids to 7 chars; count rendered position rows (box rows containing an id token).
    const idRows = out.split('\n').filter((l) => l.includes('│') && /PM-LIV|T\d{1,2}/.test(plain(l)));
    expect(idRows.length).toBeLessThanOrEqual(8);
    expect(idRows.length).toBeGreaterThan(0);
  });

  // ---- I13: CLV sort is descending by clv_bps (NaN/missing sort last) ----
  it('I13: rows render sorted by clv_bps descending; NaN clv rows sink to the bottom', () => {
    const out = render(
      input({}, [trade({ id: 'PM-LIVE-LOW', clv_bps: -100 }), trade({ id: 'PM-LIVE-HIGH', clv_bps: 200 }), trade({ id: 'PM-LIVE-NAN', clv_bps: NaN })]),
      { columns: 84 },
    );
    const lines = out.split('\n');
    const idxHigh = lines.findIndex((l) => l.includes('HIGH'));
    const idxLow = lines.findIndex((l) => l.includes('LOW'));
    const idxNan = lines.findIndex((l) => l.includes('NAN'));
    expect(idxHigh).toBeGreaterThan(-1);
    expect(idxLow).toBeGreaterThan(idxHigh);
    expect(idxNan).toBeGreaterThan(idxLow);
  });

  // ---- I14: output shape — ends with newline, has top/bottom box rules, LIVE pulse present ----
  it('I14: output ends with newline, contains box frame and LIVE pulse', () => {
    const out = render(input({}, [], { sessionSeq: 1 }));
    expect(out.endsWith('\n')).toBe(true);
    expect(out).toContain('┌');
    expect(out).toContain('└');
    expect(out).toMatch(/● LIVE|○ LIVE/);
    expect(LEAK.test(out)).toBe(false);
  });
});
