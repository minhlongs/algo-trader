/**
 * poly-realtime-streamer-handoff.invariant.test.ts — Invariant & Property Tests for
 * the cross-session handoff contract (poly-realtime-streamer-handoff.ts):
 * `readPolySessionHandoff` (defensive reader) + `writePolySessionHandoff`
 * (sessionSeq bump, watch->deep-tournament escalation, merged skip TTLs,
 * trimmed watch positions) + `isValidConditionIdHex` / `CONDITION_ID_HEX_RE`.
 *
 * EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-HANDO (wave 201): hunt implicit
 * invariants & counterexamples.
 *
 * The handoff file is the ONLY state channel between /poly-live cycles: a slip
 * here silently starves the watch loop (skip blanket never drains), resurrects
 * drained cooldowns, or corrupts the streak counter the starvation relief is
 * gated on. The companion suites (poly-realtime-streamer.test.ts happy path,
 * post-72h-alpha-risk-hardening strict-hex) lock the surface; THIS suite locks
 * the implicit invariants and counterexamples:
 *
 *   HO1  Reader fallback: missing file AND corrupt JSON both degrade to the
 *        zero-state fallback (sessionSeq 0, 'watch' modes, empty skips,
 *        default firstSafeStep, updatedAt = ISO(nowMs), updatedAtMs 0) — never
 *        throws.
 *   HO2  Reader purity: reading never mutates the file (byte-identical).
 *   HO3  Skip pruning: effectiveExpiry > nowMs is STRICT — an entry expiring
 *        exactly at nowMs is pruned; the returned entry carries the EFFECTIVE
 *        (capped) expiresAt, not the raw on-disk value.
 *   HO4  Fail-closed finiteness (wave-201 fix): expiresAt 1e999 (JSON parses
 *        to Infinity) / non-number values are ALL pruned — a corrupt entry can
 *        never fail open and block a market forever (matches
 *        readRawSkipMarkets + the D1 finiteness-guard precedent). HO4c locks the
 *        writer-side SELF-HEAL: a corrupt entry is dropped from the persisted
 *        output on the first writer pass (readRawSkipMarkets seeds mergedSkips).
 *   HO5  Starvation cap (waves 91/93): under an active streak (>= 15) or relief
 *        latch, `skipped-low-edge` effective expiry = min(raw, anchor + 10min)
 *        with anchor = entry.writtenAtMs -> file updatedAtMs -> raw (fail-open);
 *        risk reasons keep the FULL TTL; entries expiring sooner keep raw.
 *   HO6  Relief latch (wave 109): skipReliefUntilMs > nowMs (STRICT) keeps the
 *        cap engaged after the streak drops; non-finite latch -> undefined.
 *   HO7  Reader coercion whitelist: modes are 'deep-tournament' or 'watch'
 *        (anything else -> 'watch'); watchPositions must be an array;
 *        firstSafeStep must be trim-nonblank; numeric fields typeof-number else 0.
 *   HO8  Writer streak/seq: sessionSeq = prev + 1; entered = max(0, floor(?? 0))
 *        resets the streak on > 0, else prev + 1.
 *   HO9  Mode escalation priority: explicit non-'auto' > deep-tournament->watch
 *        demotion > streak >= 2 escalation > watch. Boundaries pinned (1 vs 2).
 *   HO10 skipTtlMs = max(1, ?? 30) * 60_000: undefined -> 30min, 0/negative ->
 *        1min (clamped, never 0/negative TTL).
 *   HO11 Raw merge: carried-forward entries keep their FULL on-disk expiresAt
 *        even under starvation (the cap is reader-side only).
 *   HO12 Wave-109-M1 prune: while relief is active, drained `skipped-low-edge`
 *        entries are DROPPED (no resurrection); legacy entries without a finite
 *        writtenAtMs are kept; risk reasons are never pruned; relief inactive ->
 *        nothing is pruned (expired entries still carried, reader-side prune).
 *   HO13 Key sanitization: strict mode requires full 0x+64-hex; non-strict drops
 *        corrupted long hex (0x+16..63) but allows short/arbitrary keys;
 *        empty/whitespace keys dropped; trim applied.
 *   HO14 Re-skip clock: writtenAtMs = existing first-write clock (NEVER slides);
 *        legacy entry without a clock gets a fresh one; reason =
 *        (skipReason ?? 'skipped-low-edge').slice(0, 80).
 *   HO15 Output hygiene: watchPositions trim->filter(Boolean)->slice(0,10);
 *        lastSummary trim+slice(0,400); firstSafeStep trim+slice(0,320).
 *   HO16 isValidConditionIdHex trims before testing; the regex is
 *        case-insensitive; CONDITION_ID_HEX_RE is exactly 0x+64 hex.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CONDITION_ID_HEX_RE,
  isValidConditionIdHex,
  readPolySessionHandoff,
  writePolySessionHandoff,
} from '../poly-realtime-streamer-handoff';
import {
  L4_ZERO_STREAK_THRESHOLD,
  STARVATION_SKIP_CAP_MINUTES,
} from '../poly-realtime-streamer-starvation';
import type {
  PolySessionHandoff,
  WritePolyHandoffInput,
} from '../poly-realtime-streamer-watch-types';

/** Deterministic clock: 2026-12-12T09:00:00Z. */
const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
/** Starvation cap window in ms (10 min). */
const CAP_MS = STARVATION_SKIP_CAP_MINUTES * 60_000;

/** Valid 64-hex condition id seeded by n (distinct per test). */
const cid = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

/** Minimal writer input with overridable fields. */
function writeInput(over: Partial<WritePolyHandoffInput> = {}): WritePolyHandoffInput {
  return { lastSummary: 'cycle done', firstSafeStep: 'run watch', ...over };
}

/** Seed a handoff file with a raw (pre-coercion) object. */
function seedHandoff(filePath: string, obj: Record<string, unknown>): void {
  fs.writeFileSync(filePath, JSON.stringify(obj), 'utf8');
}

describe('poly-realtime-streamer-handoff invariants (EVERGREEN-INVARIANT-POLY-REALTIME-STREAMER-HANDO)', () => {
  let tmpDir: string;
  let handoffPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-handoff-inv-'));
    handoffPath = path.join(tmpDir, 'poly-next-input.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ─── HO1: reader fallback (missing + corrupt) ───────────────────────────────

  it('HO1a: missing file degrades to the zero-state fallback, never throws', () => {
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h).toEqual({
      updatedAt: new Date(T0).toISOString(),
      updatedAtMs: 0,
      sessionSeq: 0,
      lastMode: 'watch',
      lastSummary: 'No prior /poly-live cycle recorded yet',
      tradesEnteredLastTurn: 0,
      consecutiveZeroTradeTurns: 0,
      recommendedNextMode: 'watch',
      watchPositions: [],
      skipMarkets: {},
      firstSafeStep: 'Run poly-ledger watch --timeout 35 --top 2 to listen for live WS triggers',
    });
    expect(h.skipReliefUntilMs).toBeUndefined();
  });

  it('HO1b: corrupt JSON degrades to the SAME fallback (fail-safe)', () => {
    fs.writeFileSync(handoffPath, '{not valid json!!', 'utf8');
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.sessionSeq).toBe(0);
    expect(h.lastMode).toBe('watch');
    expect(h.skipMarkets).toEqual({});
    expect(h.firstSafeStep).toContain('Run poly-ledger watch');
  });

  // ─── HO2: reader purity ─────────────────────────────────────────────────────

  it('HO2: reading never mutates the file (byte-identical, even with expired/capped entries)', () => {
    const raw = {
      updatedAtMs: T0 - 60_000,
      sessionSeq: 7,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: {
        [cid(1)]: { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 30 * 60_000, reason: 'skipped-low-edge' },
        [cid(2)]: { expiresAt: T0 - 1, reason: 'skipped-uma-trap' },
      },
    };
    seedHandoff(handoffPath, raw);
    const before = fs.readFileSync(handoffPath, 'utf8');
    readPolySessionHandoff(handoffPath, T0);
    expect(fs.readFileSync(handoffPath, 'utf8')).toBe(before);
  });

  // ─── HO3: strict pruning + effective expiry surfacing ───────────────────────

  it('HO3a: effectiveExpiry > nowMs is STRICT — exactly-nowMs is pruned, +1ms is active', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      skipMarkets: {
        [cid(1)]: { expiresAt: T0, reason: 'skipped-uma-trap' },
        [cid(2)]: { expiresAt: T0 + 1, reason: 'skipped-uma-trap' },
      },
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(Object.keys(h.skipMarkets)).toEqual([cid(2)]);
  });

  it('HO3b: returned entry carries the EFFECTIVE expiresAt (capped under starvation, raw otherwise)', () => {
    // Non-starved: effective == raw.
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 30 * 60_000, reason: 'skipped-low-edge' } },
    });
    const plain = readPolySessionHandoff(handoffPath, T0);
    expect(plain.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000);
    // Starved: effective = writtenAtMs + 10min (writtenAtMs 2min ago -> now+8min).
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: {
        [cid(1)]: { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 2 * 60_000, reason: 'skipped-low-edge' },
      },
    });
    const capped = readPolySessionHandoff(handoffPath, T0);
    expect(capped.skipMarkets[cid(1)]?.expiresAt).toBe(T0 - 2 * 60_000 + CAP_MS);
  });

  // ─── HO4: fail-closed finiteness (wave-201 fix) ─────────────────────────────

  it('HO4a: expiresAt 1e999 (JSON -> Infinity) is PRUNED even for risk reasons (fail-closed)', () => {
    // Raw JSON text: JSON.stringify would coerce Infinity -> null, so write 1e999
    // literally (JSON.parse('1e999') === Infinity) to exercise the isFinite branch.
    fs.writeFileSync(
      handoffPath,
      `{"updatedAtMs": ${T0}, "skipMarkets": {"${cid(1)}": {"expiresAt": 1e999, "reason": "skipped-uma-trap"}, "${cid(2)}": {"expiresAt": 1e999, "reason": "skipped-low-edge"}}}`,
      'utf8',
    );
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipMarkets).toEqual({});
  });

  it('HO4b: non-number expiresAt (string / null / missing / object) is pruned', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      skipMarkets: {
        [cid(1)]: { expiresAt: String(T0 + 60_000), reason: 'skipped-uma-trap' },
        [cid(2)]: { expiresAt: null, reason: 'skipped-uma-trap' },
        [cid(3)]: { reason: 'skipped-uma-trap' },
        [cid(4)]: { expiresAt: {}, reason: 'skipped-uma-trap' },
        [cid(5)]: null,
      },
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipMarkets).toEqual({});
  });

  it('HO4c: writer SELF-HEALS a corrupt Infinity expiresAt — the entry is dropped from the persisted output', () => {
    // Reader-side HO4a proves the corrupt entry is not HONORED; this locks the
    // writer-side self-heal: writePolySessionHandoff seeds mergedSkips from
    // readRawSkipMarkets (which already drops non-finite expiresAt), so a corrupt
    // entry never survives into the next on-disk contract — it self-heals out of
    // the file on the first writer pass instead of lingering forever.
    fs.writeFileSync(
      handoffPath,
      `{"updatedAtMs": ${T0}, "skipMarkets": {"${cid(1)}": {"expiresAt": 1e999, "reason": "skipped-uma-trap"}, "${cid(2)}": {"expiresAt": ${T0 + 30 * 60_000}, "writtenAtMs": ${T0 - 5 * 60_000}, "reason": "skipped-low-edge"}}}`,
      'utf8',
    );
    const next = writePolySessionHandoff(writeInput(), handoffPath, T0);
    // cid(1) (Infinity) is dropped by readRawSkipMarkets; cid(2) (finite, active)
    // is carried forward with its FULL on-disk TTL (raw merge, no starvation).
    expect(Object.keys(next.skipMarkets)).toEqual([cid(2)]);
    expect(next.skipMarkets[cid(2)]?.expiresAt).toBe(T0 + 30 * 60_000);
    // The persisted file no longer contains the corrupt cid(1) entry.
    const onDisk = JSON.parse(fs.readFileSync(handoffPath, 'utf8')) as PolySessionHandoff;
    expect(onDisk.skipMarkets[cid(1)]).toBeUndefined();
    expect(onDisk.skipMarkets[cid(2)]).toBeDefined();
  });

  // ─── HO5: starvation cap semantics (waves 91/93) ────────────────────────────

  it('HO5a: streak boundary — 14 does NOT cap (raw TTL), 15 caps at writtenAtMs + 10min', () => {
    const entry = { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 5 * 60_000, reason: 'skipped-low-edge' };
    seedHandoff(handoffPath, { updatedAtMs: T0, consecutiveZeroTradeTurns: 14, skipMarkets: { [cid(1)]: entry } });
    const under = readPolySessionHandoff(handoffPath, T0);
    expect(under.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000); // raw, uncapped
    seedHandoff(handoffPath, { updatedAtMs: T0, consecutiveZeroTradeTurns: 15, skipMarkets: { [cid(1)]: entry } });
    const at = readPolySessionHandoff(handoffPath, T0);
    expect(at.skipMarkets[cid(1)]?.expiresAt).toBe(T0 - 5 * 60_000 + CAP_MS); // capped
  });

  it('HO5b: risk-based reasons keep the FULL TTL under starvation (cap is low-edge only)', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: {
        [cid(1)]: { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 30 * 60_000, reason: 'skipped-uma-trap' },
        [cid(2)]: { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 30 * 60_000, reason: 'skipped-risk-guard' },
      },
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000);
    expect(h.skipMarkets[cid(2)]?.expiresAt).toBe(T0 + 30 * 60_000);
  });

  it('HO5c: anchor fallback — legacy entry (no writtenAtMs) anchors to the file updatedAtMs; non-finite entry clock also falls back', () => {
    // File anchor 30min ago -> capped expiry = anchor + 10min = now-20min -> PRUNED.
    seedHandoff(handoffPath, {
      updatedAtMs: T0 - 30 * 60_000,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 30 * 60_000, reason: 'skipped-low-edge' } },
    });
    const legacy = readPolySessionHandoff(handoffPath, T0);
    expect(legacy.skipMarkets[cid(1)]).toBeUndefined();
    // writtenAtMs: 1e999 (Infinity) is NOT finite -> falls back to the file anchor.
    // Raw JSON text (JSON.stringify would coerce Infinity -> null).
    fs.writeFileSync(
      handoffPath,
      `{"updatedAtMs": ${T0 - 2 * 60_000}, "consecutiveZeroTradeTurns": ${L4_ZERO_STREAK_THRESHOLD}, "skipMarkets": {"${cid(1)}": {"expiresAt": ${T0 + 30 * 60_000}, "writtenAtMs": 1e999, "reason": "skipped-low-edge"}}}`,
      'utf8',
    );
    const infClock = readPolySessionHandoff(handoffPath, T0);
    expect(infClock.skipMarkets[cid(1)]?.expiresAt).toBe(T0 - 2 * 60_000 + CAP_MS);
  });

  it('HO5d: entries expiring SOONER than the cap keep their raw expiry (min semantics)', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 60_000, writtenAtMs: T0, reason: 'skipped-low-edge' } },
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 60_000); // min(now+1min, now+10min)
  });

  // ─── HO6: relief latch (wave 109) ───────────────────────────────────────────

  it('HO6a: recovered desk (streak 0) with a live latch keeps the cap engaged', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: 0,
      skipReliefUntilMs: T0 + 5 * 60_000,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 5 * 60_000, reason: 'skipped-low-edge' } },
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipMarkets[cid(1)]?.expiresAt).toBe(T0 - 5 * 60_000 + CAP_MS); // capped via latch
  });

  it('HO6b: latch boundary is STRICT — skipReliefUntilMs === nowMs is INACTIVE (raw TTL)', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: 0,
      skipReliefUntilMs: T0,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 30 * 60_000, writtenAtMs: T0 - 5 * 60_000, reason: 'skipped-low-edge' } },
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000); // raw, latch expired
  });

  it('HO6c: non-finite latch (1e999) is coerced to undefined -> inactive', () => {
    // Raw JSON text (JSON.stringify would coerce Infinity -> null).
    fs.writeFileSync(
      handoffPath,
      `{"updatedAtMs": ${T0}, "consecutiveZeroTradeTurns": 0, "skipReliefUntilMs": 1e999, "skipMarkets": {"${cid(1)}": {"expiresAt": ${T0 + 30 * 60_000}, "writtenAtMs": ${T0 - 5 * 60_000}, "reason": "skipped-low-edge"}}}`,
      'utf8',
    );
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.skipReliefUntilMs).toBeUndefined();
    expect(h.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000);
  });

  // ─── HO7: reader coercion whitelist ─────────────────────────────────────────

  it('HO7a: lastMode / recommendedNextMode are whitelisted — anything but deep-tournament -> watch', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      lastMode: 'BOGUS',
      recommendedNextMode: 42,
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.lastMode).toBe('watch');
    expect(h.recommendedNextMode).toBe('watch');
    seedHandoff(handoffPath, { updatedAtMs: T0, lastMode: 'deep-tournament', recommendedNextMode: 'deep-tournament' });
    const deep = readPolySessionHandoff(handoffPath, T0);
    expect(deep.lastMode).toBe('deep-tournament');
    expect(deep.recommendedNextMode).toBe('deep-tournament');
  });

  it('HO7b: watchPositions must be an array (non-array -> []); arrays pass through UNTRIMMED', () => {
    for (const wp of ['x', null, {}, 42]) {
      seedHandoff(handoffPath, { updatedAtMs: T0, watchPositions: wp });
      expect(readPolySessionHandoff(handoffPath, T0).watchPositions).toEqual([]);
    }
    seedHandoff(handoffPath, { updatedAtMs: T0, watchPositions: [' 0xkeep ', ''] });
    expect(readPolySessionHandoff(handoffPath, T0).watchPositions).toEqual([' 0xkeep ', '']);
  });

  it('HO7c: firstSafeStep falls back on blank/non-string; lastSummary falls back on non-string', () => {
    for (const fss of ['', '   ', '\t\n', 42, null]) {
      seedHandoff(handoffPath, { updatedAtMs: T0, firstSafeStep: fss });
      expect(readPolySessionHandoff(handoffPath, T0).firstSafeStep).toContain('Run poly-ledger watch');
    }
    seedHandoff(handoffPath, { updatedAtMs: T0, firstSafeStep: '  real step  ', lastSummary: 7 });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.firstSafeStep).toBe('  real step  '); // trim only gates the fallback; value kept raw
    expect(h.lastSummary).toBe('No prior /poly-live cycle recorded yet');
  });

  it('HO7d: numeric fields missing or wrong-typed coerce to 0', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: 'nope',
      sessionSeq: null,
      tradesEnteredLastTurn: 'x',
      consecutiveZeroTradeTurns: {},
    });
    const h = readPolySessionHandoff(handoffPath, T0);
    expect(h.updatedAtMs).toBe(0);
    expect(h.sessionSeq).toBe(0);
    expect(h.tradesEnteredLastTurn).toBe(0);
    expect(h.consecutiveZeroTradeTurns).toBe(0);
  });

  // ─── HO8: writer streak + sessionSeq ────────────────────────────────────────

  it('HO8a: sessionSeq increments by exactly +1 per write (monotonic)', () => {
    const base = writeInput();
    expect(writePolySessionHandoff(base, handoffPath, T0).sessionSeq).toBe(1);
    expect(writePolySessionHandoff(base, handoffPath, T0 + 1000).sessionSeq).toBe(2);
    expect(writePolySessionHandoff(base, handoffPath, T0 + 2000).sessionSeq).toBe(3);
  });

  it('HO8b: entered > 0 resets the streak; entered 0/negative/undefined increments prev + 1', () => {
    // Build a streak of 2 first.
    writePolySessionHandoff(writeInput(), handoffPath, T0);
    const second = writePolySessionHandoff(writeInput(), handoffPath, T0 + 1000);
    expect(second.consecutiveZeroTradeTurns).toBe(2);
    const reset = writePolySessionHandoff(writeInput({ tradesEnteredLastTurn: 1 }), handoffPath, T0 + 2000);
    expect(reset.consecutiveZeroTradeTurns).toBe(0);
    const neg = writePolySessionHandoff(writeInput({ tradesEnteredLastTurn: -3 }), handoffPath, T0 + 3000);
    expect(neg.tradesEnteredLastTurn).toBe(0); // clamped by max(0, ...)
    expect(neg.consecutiveZeroTradeTurns).toBe(1); // 0 is not > 0 -> increments
  });

  it('HO8c: fractional entered floors (2.7 -> 2) and still resets the streak', () => {
    const h = writePolySessionHandoff(
      writeInput({ tradesEnteredLastTurn: 2.7 }),
      handoffPath,
      T0,
    );
    expect(h.tradesEnteredLastTurn).toBe(2);
    expect(h.consecutiveZeroTradeTurns).toBe(0);
  });

  // ─── HO9: mode escalation priority ──────────────────────────────────────────

  it('HO9a: explicit non-auto recommendation WINS over lastMode demotion and streak escalation', () => {
    // deep-tournament lastMode would demote to watch, but explicit deep wins.
    const kept = writePolySessionHandoff(
      writeInput({ lastMode: 'deep-tournament', recommendedNextMode: 'deep-tournament' }),
      handoffPath,
      T0,
    );
    expect(kept.recommendedNextMode).toBe('deep-tournament');
    // watch lastMode + explicit deep wins.
    const forced = writePolySessionHandoff(
      writeInput({ lastMode: 'watch', recommendedNextMode: 'deep-tournament' }),
      handoffPath,
      T0 + 1000,
    );
    expect(forced.recommendedNextMode).toBe('deep-tournament');
  });

  it('HO9b: recommendedNextMode "auto" falls through to the escalation ladder', () => {
    const h = writePolySessionHandoff(
      writeInput({ lastMode: 'deep-tournament', recommendedNextMode: 'auto' }),
      handoffPath,
      T0,
    );
    expect(h.recommendedNextMode).toBe('watch'); // deep -> watch demotion
  });

  it('HO9c: streak escalation boundary — streak 1 -> watch, streak 2 -> deep-tournament', () => {
    const first = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(first.consecutiveZeroTradeTurns).toBe(1);
    expect(first.recommendedNextMode).toBe('watch');
    const second = writePolySessionHandoff(writeInput(), handoffPath, T0 + 1000);
    expect(second.consecutiveZeroTradeTurns).toBe(2);
    expect(second.recommendedNextMode).toBe('deep-tournament');
  });

  it('HO9d: explicit "watch" overrides the streak>=2 escalation', () => {
    writePolySessionHandoff(writeInput(), handoffPath, T0); // streak 1
    const second = writePolySessionHandoff(
      writeInput({ recommendedNextMode: 'watch' }),
      handoffPath,
      T0 + 1000,
    );
    expect(second.consecutiveZeroTradeTurns).toBe(2);
    expect(second.recommendedNextMode).toBe('watch'); // explicit wins over escalation
  });

  // ─── HO10: skipTtl clamp ────────────────────────────────────────────────────

  it('HO10: skipTtlMs = max(1, ?? 30) * 60_000 — undefined -> 30min, 0/negative -> 1min', () => {
    const def = writePolySessionHandoff(writeInput({ skipMarketIds: [cid(1)] }), handoffPath, T0);
    expect(def.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000);
    const zero = writePolySessionHandoff(
      writeInput({ skipMarketIds: [cid(2)], skipTtlMin: 0 }),
      handoffPath,
      T0 + 1000,
    );
    expect(zero.skipMarkets[cid(2)]?.expiresAt).toBe(T0 + 1000 + 60_000);
    const neg = writePolySessionHandoff(
      writeInput({ skipMarketIds: [cid(3)], skipTtlMin: -5 }),
      handoffPath,
      T0 + 2000,
    );
    expect(neg.skipMarkets[cid(3)]?.expiresAt).toBe(T0 + 2000 + 60_000);
    const big = writePolySessionHandoff(
      writeInput({ skipMarketIds: [cid(4)], skipTtlMin: 45 }),
      handoffPath,
      T0 + 3000,
    );
    expect(big.skipMarkets[cid(4)]?.expiresAt).toBe(T0 + 3000 + 45 * 60_000);
  });

  // ─── HO11: raw merge keeps the FULL on-disk TTL ─────────────────────────────

  it('HO11: carried-forward entries keep their raw expiresAt even under starvation (cap is reader-side only)', () => {
    // Entry is ACTIVE under both raw and capped expiry (writtenAtMs 5min ago -> capped
    // = now+5min > now), so the M1 prune keeps it and the RAW merge is what's observed:
    // the on-disk TTL stays the caller's full 30min, NOT the 10min cap.
    const rawExpires = T0 + 30 * 60_000;
    const writtenAt = T0 - 5 * 60_000;
    seedHandoff(handoffPath, {
      updatedAtMs: T0 - 60_000,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: { [cid(1)]: { expiresAt: rawExpires, writtenAtMs: writtenAt, reason: 'skipped-low-edge' } },
    });
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    // On-disk contract: full TTL preserved (NOT capped to writtenAtMs + 10min).
    expect(saved.skipMarkets[cid(1)]?.expiresAt).toBe(rawExpires);
    expect(saved.skipMarkets[cid(1)]?.writtenAtMs).toBe(writtenAt);
    // Reader-side cap still applies to the same file: min(raw, writtenAt + 10min) = now+5min.
    const read = readPolySessionHandoff(handoffPath, T0);
    expect(read.skipMarkets[cid(1)]?.expiresAt).toBe(writtenAt + CAP_MS);
  });

  // ─── HO12: wave-109-M1 drained-entry prune ──────────────────────────────────

  it('HO12a: relief active — drained skipped-low-edge entries are DROPPED (no resurrection)', () => {
    // writtenAtMs 20min ago -> capped expiry = writtenAt + 10min = now-10min <= now (drained).
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 10 * 60_000, writtenAtMs: T0 - 20 * 60_000, reason: 'skipped-low-edge' } },
    });
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(saved.skipMarkets[cid(1)]).toBeUndefined();
  });

  it('HO12b: relief active — risk-reason entries are NEVER pruned (even when drained)', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: L4_ZERO_STREAK_THRESHOLD,
      skipMarkets: {
        [cid(1)]: { expiresAt: T0 + 10 * 60_000, writtenAtMs: T0 - 20 * 60_000, reason: 'skipped-uma-trap' },
      },
    });
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(saved.skipMarkets[cid(1)]?.reason).toBe('skipped-uma-trap');
  });

  it('HO12c: relief active — legacy low-edge entry WITHOUT a finite writtenAtMs is kept (prune skips it)', () => {
    // cid(1): no writtenAtMs at all; cid(2): writtenAtMs 1e999 (Infinity, raw JSON —
    // JSON.stringify would coerce it to null). Both fail the finite-anchor check, so
    // the M1 prune skips them (a drained entry is only dropped when its anchor is known).
    fs.writeFileSync(
      handoffPath,
      `{"updatedAtMs": ${T0}, "consecutiveZeroTradeTurns": ${L4_ZERO_STREAK_THRESHOLD}, "skipMarkets": {"${cid(1)}": {"expiresAt": ${T0 + 10 * 60_000}, "reason": "skipped-low-edge"}, "${cid(2)}": {"expiresAt": ${T0 + 10 * 60_000}, "writtenAtMs": 1e999, "reason": "skipped-low-edge"}}}`,
      'utf8',
    );
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(saved.skipMarkets[cid(1)]).toBeDefined();
    expect(saved.skipMarkets[cid(2)]).toBeDefined();
  });

  it('HO12d: relief INACTIVE — nothing is pruned (drained low-edge entry carried forward)', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: 0,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 10 * 60_000, writtenAtMs: T0 - 20 * 60_000, reason: 'skipped-low-edge' } },
    });
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(saved.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 10 * 60_000); // full TTL kept
  });

  it('HO12e: latch path — streak 0 but live skipReliefUntilMs engages the prune', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      consecutiveZeroTradeTurns: 0,
      skipReliefUntilMs: T0 + 5 * 60_000,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 10 * 60_000, writtenAtMs: T0 - 20 * 60_000, reason: 'skipped-low-edge' } },
    });
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(saved.skipMarkets[cid(1)]).toBeUndefined();
  });

  it('HO12f: writer stamps the latch under a streak and carries max(prior, 0) after it ends', () => {
    // Under streak: skipReliefUntilMs = now + CAP_MS.
    const under = writePolySessionHandoff(
      writeInput({ tradesEnteredLastTurn: 0 }),
      handoffPath,
      T0,
    );
    // under: streak = prev(0) + 1 = 1 < 15 -> no new stamp; prior latch 0 -> undefined.
    expect(under.skipReliefUntilMs).toBeUndefined();
    // Build a streak to exactly 14 (under=1, then 13 more writes) so the NEXT write
    // crosses the threshold and stamps the latch.
    for (let i = 1; i < L4_ZERO_STREAK_THRESHOLD - 1; i++) {
      writePolySessionHandoff(writeInput(), handoffPath, T0 + i * 1000);
    }
    const streaked = writePolySessionHandoff(writeInput(), handoffPath, T0 + L4_ZERO_STREAK_THRESHOLD * 1000);
    expect(streaked.consecutiveZeroTradeTurns).toBe(L4_ZERO_STREAK_THRESHOLD);
    expect(streaked.skipReliefUntilMs).toBe(T0 + L4_ZERO_STREAK_THRESHOLD * 1000 + CAP_MS);
    // Recovered desk: latch carried forward (max(prior, 0)), not cleared.
    const recovered = writePolySessionHandoff(
      writeInput({ tradesEnteredLastTurn: 2 }),
      handoffPath,
      T0 + (L4_ZERO_STREAK_THRESHOLD + 1) * 1000,
    );
    expect(recovered.consecutiveZeroTradeTurns).toBe(0);
    expect(recovered.skipReliefUntilMs).toBe(T0 + L4_ZERO_STREAK_THRESHOLD * 1000 + CAP_MS);
  });

  // ─── HO13: skip-key sanitization ────────────────────────────────────────────

  it('HO13a: strict mode — full 64-hex kept; corrupted long hex and arbitrary ids dropped', () => {
    const valid = cid(9);
    const truncated = `0x${'ab'.repeat(20)}`; // 0x + 40 hex (16..63 band)
    const saved = writePolySessionHandoff(
      writeInput({ skipMarketIds: [valid, truncated, 'not-a-hex-id'], strictHexSkipIds: true }),
      handoffPath,
      T0,
    );
    expect(Object.keys(saved.skipMarkets)).toEqual([valid]);
  });

  it('HO13b: non-strict mode — corrupted long hex dropped even when CARRIED FORWARD from the file', () => {
    const valid = cid(8);
    const truncated = `0x${'cd'.repeat(30)}`; // 0x + 60 hex
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      skipMarkets: {
        [valid]: { expiresAt: T0 + 60_000, reason: 'skipped-low-edge' },
        [truncated]: { expiresAt: T0 + 60_000, reason: 'skipped-low-edge' },
      },
    });
    const saved = writePolySessionHandoff(writeInput(), handoffPath, T0);
    expect(Object.keys(saved.skipMarkets)).toEqual([valid]);
  });

  it('HO13c: non-strict mode allows short/arbitrary keys but drops empty/whitespace ones', () => {
    const saved = writePolySessionHandoff(
      writeInput({ skipMarketIds: ['foo', '  bar  ', '', '   ', `0x${'ef'.repeat(2)}`] }),
      handoffPath,
      T0,
    );
    expect(Object.keys(saved.skipMarkets)).toEqual(['foo', 'bar', `0x${'ef'.repeat(2)}`]);
  });

  it('HO13d: strict mode trims keys before validation (padded valid hex passes)', () => {
    const valid = cid(7);
    const saved = writePolySessionHandoff(
      writeInput({ skipMarketIds: [`  ${valid}  `], strictHexSkipIds: true }),
      handoffPath,
      T0,
    );
    expect(Object.keys(saved.skipMarkets)).toEqual([valid]);
  });

  // ─── HO14: re-skip clock + reason ───────────────────────────────────────────

  it('HO14a: re-skip NEVER slides writtenAtMs (first-write clock preserved)', () => {
    const first = writePolySessionHandoff(writeInput({ skipMarketIds: [cid(1)] }), handoffPath, T0);
    expect(first.skipMarkets[cid(1)]?.writtenAtMs).toBe(T0);
    const reskipped = writePolySessionHandoff(
      writeInput({ skipMarketIds: [cid(1)], skipTtlMin: 45 }),
      handoffPath,
      T0 + 60_000,
    );
    expect(reskipped.skipMarkets[cid(1)]?.writtenAtMs).toBe(T0); // preserved
    expect(reskipped.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 60_000 + 45 * 60_000); // TTL re-extended
  });

  it('HO14b: legacy entry without a clock gets a FRESH writtenAtMs on re-skip', () => {
    seedHandoff(handoffPath, {
      updatedAtMs: T0,
      skipMarkets: { [cid(1)]: { expiresAt: T0 + 60_000, reason: 'skipped-low-edge' } },
    });
    const saved = writePolySessionHandoff(writeInput({ skipMarketIds: [cid(1)] }), handoffPath, T0 + 5000);
    expect(saved.skipMarkets[cid(1)]?.writtenAtMs).toBe(T0 + 5000);
  });

  it('HO14c: reason defaults to skipped-low-edge and is sliced to 80 chars', () => {
    const def = writePolySessionHandoff(writeInput({ skipMarketIds: [cid(1)] }), handoffPath, T0);
    expect(def.skipMarkets[cid(1)]?.reason).toBe('skipped-low-edge');
    const long = writePolySessionHandoff(
      writeInput({ skipMarketIds: [cid(2)], skipReason: 'r'.repeat(120) }),
      handoffPath,
      T0 + 1000,
    );
    expect(long.skipMarkets[cid(2)]?.reason).toBe('r'.repeat(80));
    const empty = writePolySessionHandoff(
      writeInput({ skipMarketIds: [cid(3)], skipReason: '' }),
      handoffPath,
      T0 + 2000,
    );
    // ?? semantics: '' is NOT nullish -> empty reason kept (slice of '' is '').
    expect(empty.skipMarkets[cid(3)]?.reason).toBe('');
  });

  // ─── HO15: output hygiene ───────────────────────────────────────────────────

  it('HO15a: watchPositions are trimmed, empties dropped, capped at 10', () => {
    const positions = Array.from({ length: 14 }, (_, i) => `  pos-${i}  `);
    const saved = writePolySessionHandoff(
      writeInput({ watchPositions: [...positions, '', '   ', 'keep-tail'] }),
      handoffPath,
      T0,
    );
    expect(saved.watchPositions).toHaveLength(10);
    expect(saved.watchPositions[0]).toBe('pos-0');
    expect(saved.watchPositions[9]).toBe('pos-9');
    expect(saved.watchPositions.every((p) => p === p.trim() && p.length > 0)).toBe(true);
  });

  it('HO15b: lastSummary trimmed + sliced to 400; firstSafeStep trimmed + sliced to 320', () => {
    const saved = writePolySessionHandoff(
      writeInput({
        lastSummary: `  ${'s'.repeat(450)}  `,
        firstSafeStep: `  ${'f'.repeat(350)}  `,
      }),
      handoffPath,
      T0,
    );
    expect(saved.lastSummary).toBe('s'.repeat(400));
    expect(saved.firstSafeStep).toBe('f'.repeat(320));
  });

  it('HO15c: written file round-trips through the reader (JSON-stable contract)', () => {
    const saved = writePolySessionHandoff(
      writeInput({
        skipMarketIds: [cid(1)],
        watchPositions: ['0xwatch'],
        tradesEnteredLastTurn: 1,
      }),
      handoffPath,
      T0,
    );
    const read = readPolySessionHandoff(handoffPath, T0 + 1000);
    expect(read.sessionSeq).toBe(saved.sessionSeq);
    expect(read.consecutiveZeroTradeTurns).toBe(0);
    expect(read.skipMarkets[cid(1)]?.expiresAt).toBe(T0 + 30 * 60_000);
    expect(read.watchPositions).toEqual(['0xwatch']);
    expect(read.skipReliefUntilMs).toBeUndefined();
  });

  // ─── HO16: condition-id hex helpers ─────────────────────────────────────────

  it('HO16a: isValidConditionIdHex trims before testing and is case-insensitive', () => {
    expect(isValidConditionIdHex(cid(1))).toBe(true);
    expect(isValidConditionIdHex(`  ${cid(1)}  `)).toBe(true);
    expect(isValidConditionIdHex(cid(1).toUpperCase())).toBe(true);
    expect(isValidConditionIdHex(cid(1).slice(0, 63))).toBe(false); // 63 hex
    expect(isValidConditionIdHex(`0x${'g'.repeat(64)}`)).toBe(false); // non-hex char
    expect(isValidConditionIdHex(cid(1).slice(2))).toBe(false); // missing 0x
  });

  it('HO16b: CONDITION_ID_HEX_RE is exactly 0x + 64 hex (anchored, case-insensitive)', () => {
    expect(CONDITION_ID_HEX_RE.test(cid(2))).toBe(true);
    expect(CONDITION_ID_HEX_RE.test(`0x${'ab'.repeat(32)}extra`)).toBe(false); // trailing junk
    expect(CONDITION_ID_HEX_RE.test(`x0x${'ab'.repeat(32)}`)).toBe(false); // leading junk
  });
});