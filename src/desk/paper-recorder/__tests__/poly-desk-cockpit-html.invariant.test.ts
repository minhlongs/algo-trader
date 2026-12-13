/**
 * poly-desk-cockpit-html.invariant.test.ts — Tier 1 Evergreen invariant lock for
 * `renderDeskCockpitHtml()` (pure static HTML+JS emitter).
 *
 * The module has no runtime inputs; every "dynamic" value is sanitized inside the
 * embedded <script> (esc/num helpers, oosPct clamp, CLV heatmap clamp). These tests
 * lock the implicit invariants by:
 *   (1) extracting the inline <script> and running it in a sandboxed vm with a DOM stub,
 *   (2) feeding counterexample snapshots (NaN / Infinity / negative / null / XSS),
 *   (3) asserting the rendered innerHTML never leaks invalid numbers or unescaped markup.
 */
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { renderDeskCockpitHtml } from '../poly-desk-cockpit-html';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractScript(html: string): string {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('inline <script> block not found in rendered HTML');
  return m[1]!;
}

interface StubEl {
  id: string;
  innerHTML: string;
  textContent: string;
  className: string;
  style: Record<string, string>;
}

function makeStubEl(id: string): StubEl {
  return { id, innerHTML: '', textContent: '', className: '', style: {} };
}

/**
 * Build a sandbox that executes the cockpit <script> with a minimal DOM stub,
 * then exposes `render`, `esc`, `num`, `drawSpark`, and `mtmHist` for probing.
 */
function buildSandbox(script: string): {
  render: (d: unknown) => void;
  esc: (s: unknown) => string;
  num: (v: unknown, fb?: number) => number;
  drawSpark: (vals: number[]) => void;
  mtmHist: number[];
  els: Map<string, StubEl>;
} {
  const els = new Map<string, StubEl>();
  const getEl = (id: string): StubEl => {
    let el = els.get(id);
    if (!el) {
      el = makeStubEl(id);
      els.set(id, el);
    }
    return el;
  };
  const sandbox = {
    document: { getElementById: getEl },
    EventSource: function () {
      return { onmessage: null, onerror: null };
    },
    fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve(null) }),
    console,
    Math,
    Number,
    String,
    Array,
    Date,
    JSON,
  };
  const ctx = vm.createContext(sandbox);
  // Append an export hook so we can reach the internal functions.
  vm.runInContext(
    script +
      '\n;globalThis.__probe = { render, esc, num, drawSpark, mtmHist };',
    ctx,
  );
  const probe = (sandbox as unknown as { __probe: ReturnType<typeof buildSandbox> }).__probe;
  return { ...probe, els };
}

// ---------------------------------------------------------------------------
// 1. Structural / purity invariants of the emitted HTML string
// ---------------------------------------------------------------------------

describe('renderDeskCockpitHtml — structural & purity invariants', () => {
  const html = renderDeskCockpitHtml();

  it('is a pure no-arg function returning a non-empty string', () => {
    expect(typeof renderDeskCockpitHtml).toBe('function');
    expect(renderDeskCockpitHtml.length).toBe(0);
    expect(typeof html).toBe('string');
    expect(html.length).toBeGreaterThan(500);
  });

  it('is deterministic — repeated calls produce byte-identical output', () => {
    expect(renderDeskCockpitHtml()).toBe(renderDeskCockpitHtml());
    expect(renderDeskCockpitHtml()).toBe(html);
  });

  it('emits a complete, balanced HTML document', () => {
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html.trimEnd().endsWith('</html>')).toBe(true);
    // Exactly one <script> … </script> pair (no stray/unbalanced tags).
    const opens = html.match(/<script>/g) ?? [];
    const closes = html.match(/<\/script>/g) ?? [];
    expect(opens).toHaveLength(1);
    expect(closes).toHaveLength(1);
    expect(html.indexOf('<script>')).toBeLessThan(html.indexOf('</script>'));
  });

  it('inline <script> parses as valid JavaScript (no unescaped-newline SyntaxError)', () => {
    expect(() => new vm.Script(extractScript(html))).not.toThrow();
  });

  it('references ZERO external assets — no http(s)/protocol-relative URLs, no <link>, no @import', () => {
    // Strip the <script> body so we only inspect markup/CSS for external refs.
    const markup = html.replace(/<script>[\s\S]*?<\/script>/g, '');
    expect(markup).not.toMatch(/https?:\/\//);
    expect(markup).not.toMatch(/["']\/\//); // protocol-relative
    expect(markup).not.toMatch(/<link\b/i);
    expect(markup).not.toMatch(/@import/i);
    // The only network endpoints are the two relative same-origin APIs.
    expect(html).toContain("'/api/snapshot'");
    expect(html).toContain("'/api/stream'");
  });

  it('declares strict XSS escaping and finite-number coercion helpers', () => {
    expect(html).toContain('const esc = s =>');
    expect(html).toContain('Number.isFinite');
  });
});

// ---------------------------------------------------------------------------
// 2. esc() — XSS escaping invariants (run the real embedded implementation)
// ---------------------------------------------------------------------------

describe('embedded esc() — escaping invariants', () => {
  const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));

  it('escapes all five dangerous characters', () => {
    expect(sb.esc('&')).toBe('&amp;');
    expect(sb.esc('<')).toBe('&lt;');
    expect(sb.esc('>')).toBe('&gt;');
    expect(sb.esc('"')).toBe('&quot;');
    expect(sb.esc("'")).toBe('&#39;');
  });

  it('neutralizes a full <script> injection payload', () => {
    const out = sb.esc('</script><script>alert(1)</script>');
    expect(out).not.toContain('<');
    expect(out).not.toContain('>');
    expect(out).toContain('&lt;');
    expect(out).toContain('&gt;');
  });

  it('coerces null/undefined to empty string (never the literal "null"/"undefined")', () => {
    expect(sb.esc(null)).toBe('');
    expect(sb.esc(undefined)).toBe('');
  });

  it('stringifies numbers and objects without throwing', () => {
    expect(sb.esc(0)).toBe('0');
    expect(sb.esc(42)).toBe('42');
    expect(typeof sb.esc({ a: 1 })).toBe('string');
  });

  it('output never contains a raw unescaped dangerous char', () => {
    const payload = '<img src=x onerror=alert(1)>&"\'';
    const out = sb.esc(payload);
    expect(out).not.toMatch(/[<>"']/);
  });
});

// ---------------------------------------------------------------------------
// 3. num() — finite-number coercion invariants
// ---------------------------------------------------------------------------

describe('embedded num() — numeric sanitization invariants', () => {
  const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));

  it('passes through finite numbers unchanged', () => {
    expect(sb.num(0)).toBe(0);
    expect(sb.num(-3.5)).toBe(-3.5);
    expect(sb.num(1e9)).toBe(1e9);
  });

  it('maps NaN / ±Infinity to the fallback (default 0)', () => {
    expect(sb.num(Number.NaN)).toBe(0);
    expect(sb.num(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sb.num(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('maps non-number types to the fallback', () => {
    expect(sb.num(null)).toBe(0);
    expect(sb.num(undefined)).toBe(0);
    expect(sb.num('12')).toBe(0); // string is NOT coerced — strict type guard
    expect(sb.num({})).toBe(0);
    expect(sb.num([])).toBe(0);
  });

  it('honors a custom fallback', () => {
    expect(sb.num(Number.NaN, 1)).toBe(1);
    expect(sb.num('x', 7)).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// 4. render() — snapshot sanitization: no NaN/Infinity/negative-width leakage
// ---------------------------------------------------------------------------

describe('embedded render() — snapshot sanitization invariants', () => {
  it('renders a full valid snapshot without throwing', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    expect(() =>
      sb.render({
        postureMode: 'AN_BINH',
        watchdog: { status: 'HEALTHY', restartsLastHourTotal: 2 },
        handoff: { sessionSeq: 530, lastMode: 'deep', lastSummary: 'ok', firstSafeStep: 'go', consecutiveZeroTradeTurns: 3 },
        scorecard: { openMtmPnl: 4.1, dailyRealizedPnl: -12.5, closed: 10, open: 2, totalOpenExposureUsd: 50 },
        positions: [{ shortId: 'p1', side: 'YES', entryPrice: 0.42, mtmPnl: 1.2, clvBps: 210 }],
        strategies: [{ name: 'arm-a', status: 'active', kellyMultiplier: 1, alpha: 2, beta: 3, generation: 1 }],
        mentorPillars: ['pillar-1', 'pillar-2'],
        glossary: [{ code: 'VETO', meaning: 'block' }],
        hyperforest: { available: true, cashBalanceUsd: 50000, openPositions: 1, tradeHistoryCount: 1 },
        timestampIso: '2026-12-13T00:00:00.000Z',
      }),
    ).not.toThrow();
  });

  it('renders an EMPTY / missing-fields snapshot without throwing (all defaults)', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    expect(() => sb.render({})).not.toThrow();
    expect(() => sb.render(null)).not.toThrow();
    expect(() => sb.render(undefined)).not.toThrow();
  });

  it('sanitizes NaN / Infinity / null scorecard numbers — no "NaN"/"Infinity" leaks into KPIs', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    sb.render({
      scorecard: {
        openMtmPnl: Number.NaN,
        dailyRealizedPnl: Number.POSITIVE_INFINITY,
        closed: Number.NaN,
        open: null,
        totalOpenExposureUsd: undefined,
      },
    });
    const kpis = sb.els.get('kpis')!.innerHTML;
    expect(kpis).not.toContain('NaN');
    expect(kpis).not.toContain('Infinity');
    expect(kpis).not.toContain('undefined');
  });

  it('sanitizes NaN / Infinity position mtm & entry — no invalid numbers in the table', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    sb.render({
      positions: [
        { shortId: 'x', side: 'YES', entryPrice: Number.NaN, mtmPnl: Number.POSITIVE_INFINITY, clvBps: 100 },
        { shortId: 'y', side: 'NO', entryPrice: 0.5, mtmPnl: Number.NaN, clvBps: Number.NaN },
      ],
    });
    const out = sb.els.get('positions')!.innerHTML;
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('Infinity');
    expect(out).not.toContain('undefined');
  });

  it('renders "n/a" CLV and a 0-width heatmap when clvBps is missing/non-finite', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    sb.render({ positions: [{ shortId: 'z', side: 'YES', entryPrice: 0.5, mtmPnl: 0, clvBps: Number.NaN }] });
    const out = sb.els.get('positions')!.innerHTML;
    expect(out).toContain('n/a');
    // heatmap width must be a finite 0..100 integer (non-vacuous: row must emit one)
    const widths = [...out.matchAll(/width:(-?\d+(?:\.\d+)?)%/g)].map((m) => Number(m[1]));
    expect(widths).toHaveLength(1);
    for (const w of widths) {
      expect(Number.isFinite(w)).toBe(true);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(100);
    }
  });

  it('clamps OOS progress bar width to 0..100 even for closed>30 or negative closed', () => {
    for (const closed of [0, 15, 30, 45, 999, -5, Number.NaN]) {
      const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
      sb.render({ scorecard: { closed, open: 0, openMtmPnl: 0, dailyRealizedPnl: 0, totalOpenExposureUsd: 0 } });
      const kpis = sb.els.get('kpis')!.innerHTML;
      const widths = [...kpis.matchAll(/width:(-?\d+(?:\.\d+)?)%/g)].map((m) => Number(m[1]));
      expect(widths, `closed=${closed} emitted no progress-bar width`).toHaveLength(1);
      for (const w of widths) {
        expect(Number.isFinite(w), `closed=${closed} produced non-finite width`).toBe(true);
        expect(w, `closed=${closed} produced out-of-range width ${w}`).toBeGreaterThanOrEqual(0);
        expect(w, `closed=${closed} produced out-of-range width ${w}`).toBeLessThanOrEqual(100);
      }
    }
  });

  it('caps the MTM sparkline history at 40 points (bounded memory)', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    for (let i = 0; i < 60; i++) {
      sb.render({ scorecard: { openMtmPnl: i, closed: 0, open: 0, dailyRealizedPnl: 0, totalOpenExposureUsd: 0 } });
    }
    expect(sb.mtmHist.length).toBeLessThanOrEqual(40);
    expect(sb.mtmHist.length).toBe(40);
    // most recent value retained
    expect(sb.mtmHist[sb.mtmHist.length - 1]).toBe(59);
  });

  it('drawSpark shows a placeholder for <2 points and a finite polyline otherwise', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    sb.drawSpark([]);
    expect(sb.els.get('spark')!.innerHTML).toContain('Collecting');
    sb.drawSpark([5]);
    expect(sb.els.get('spark')!.innerHTML).toContain('Collecting');
    sb.drawSpark([1, 2]);
    const svg = sb.els.get('spark')!.innerHTML;
    expect(svg).toContain('<polyline');
    expect(svg).not.toContain('NaN');
  });

  it('colors the sparkline by the sign of the last value', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    sb.drawSpark([-5, -1]);
    expect(sb.els.get('spark')!.innerHTML).toContain('#ff3d57'); // red for negative
    sb.drawSpark([1, 3]);
    expect(sb.els.get('spark')!.innerHTML).toContain('#00e676'); // green for positive
    sb.drawSpark([0, 0]);
    expect(sb.els.get('spark')!.innerHTML).toContain('#00e676'); // zero => green
  });

  it('escapes handoff summary / first-safe-step / glossary / pillar markup (XSS via snapshot)', () => {
    const sb = buildSandbox(extractScript(renderDeskCockpitHtml()));
    sb.render({
      handoff: { lastSummary: '<script>alert(1)</script>', firstSafeStep: '<img src=x onerror=alert(2)>' },
      mentorPillars: ['<b>bold</b>'],
      glossary: [{ code: '<c>', meaning: '<m>' }],
    });
    // Payload-derived text must be fully escaped: no raw < or > introduced by the
    // snapshot values (structural template tags like <span>/<div> are allowed, but
    // the escaped payload itself must render only as &lt;/&gt; entities).
    for (const id of ['feed', 'pillars', 'glossary']) {
      const out = sb.els.get(id)!.innerHTML;
      expect(out, `${id} leaked raw script tag`).not.toContain('<script>');
      expect(out, `${id} leaked raw img tag`).not.toContain('<img');
      // escaped forms of the payloads must be present
      expect(out, `${id} missing escaped payload`).toContain('&lt;');
    }
    // glossary template uses <b> for the code field, so check the meaning payload only
    expect(sb.els.get('glossary')!.innerHTML).not.toContain('<m>');
    expect(sb.els.get('pillars')!.innerHTML).not.toContain('<b>');
  });
});