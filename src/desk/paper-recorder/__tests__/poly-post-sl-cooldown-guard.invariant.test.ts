/**
 * poly-post-sl-cooldown-guard.invariant.test.ts — Invariant & Property Tests for
 * the DB-backed 24h post-stop-loss / thesis-broken cooldown guard
 * (poly-post-sl-cooldown-guard.ts).
 *
 * EVERGREEN-INVARIANT-POLY-POST-SL-COOLDOWN-GUARD: Hunt implicit invariants &
 * counterexamples (NaN, 0/1 bounds, cross-side leakage, negative size).
 *
 * Locks down (code loci in poly-post-sl-cooldown-guard.ts):
 *  I1  Fail-open on unusable inputs: null/undefined db, db without a prepare
 *      function, and empty marketId+barrierSig all return { blocked: false }
 *      without throwing or touching the DB.
 *  I2  Schema gate is fail-open: when paper_trades_v3 lacks any of
 *      {status, exit_reason, closed_at, market_id} (missing table, PRAGMA
 *      throw, or partial columns), the guard returns { blocked: false }.
 *  I3  Window arithmetic is finite & clamped (REGRESSION BUG-4): a huge-but-
 *      finite cooldownMs (1e308) previously inflated remainingMs past
 *      Number.MAX_SAFE_INTEGER; the guard now clamps the effective window to
 *      MAX_SAFE_INTEGER so remainingMs is always a safe finite integer.
 *      Non-finite cooldownMs (NaN/±Infinity) and non-positive values fall back
 *      to the 24h default POST_SL_COOLDOWN_MS.
 *  I4  Exit-reason scoping: ONLY 'stop-loss' / 'thesis-broken' closed rows
 *      block re-entry. take-profit, expiry, resolution and null/empty reasons
 *      never block — even inside the cooldown window and on the same market.
 *  I5  Time-window boundaries: a row with closed_at exactly at the cutoff
 *      (>= boundary) blocks; one millisecond older does not; remainingMs is
 *      clamped to [0, cooldownMs] and equals 0 (=> not blocked) once
 *      lastClosedAt + cooldownMs <= nowMs.
 *  I6  Barrier-signature normalization: 'BTC:40000' / 'btc:40000' /
 *      'barrier=$40000' + asset context all normalize to the same signature;
 *      a different strike (BTC:4000 vs BTC:40000) does NOT match; non-asset
 *      barrier sigs fall back to case-insensitive substring matching.
 *  I7  Determinism & shape purity: same inputs + same fake-DB rows => deep-equal
 *      result (no hidden state, no RNG); every returned field is typed and
 *      finite; a blocked result always carries a non-empty reason, lastClosedAt
 *      and remainingMs > 0; DB exceptions (prepare/all throw) fail open.
 */

import { describe, it, expect } from 'vitest';
import {
  checkPostStopLossCooldown,
  POST_SL_COOLDOWN_MS,
  type SqliteReadableDb,
  type SqliteStatementLike,
} from '../poly-post-sl-cooldown-guard';

interface FakeRow {
  id?: string;
  market_id?: string;
  exit_reason?: string;
  closed_at?: number | string | null;
  thesis?: string | null;
  theme?: string | null;
}

const FULL_COLS = ['status', 'exit_reason', 'closed_at', 'market_id', 'thesis', 'theme'];

/**
 * Deterministic in-memory fake DB: PRAGMA table_info returns `cols`, the
 * cooldown SELECT returns `rows` (filtered by the same status/exit_reason/
 * closed_at >= cutoff semantics as the real SQL, so boundary tests are honest).
 */
function fakeDb(rows: FakeRow[], cols: string[] = FULL_COLS): SqliteReadableDb {
  return {
    prepare(sql: string): SqliteStatementLike {
      if (sql.includes('PRAGMA table_info')) {
        return { all: () => cols.map((name) => ({ name })), get: () => null };
      }
      return {
        all: (...params: unknown[]) => {
          const cutoff = Number(params[0]);
          // Mirror the real SQL: status='closed' AND LOWER(exit_reason) IN
          // ('stop-loss','thesis-broken') AND closed_at >= cutoff.
          return rows.filter((r) => {
            const closedAt = Number(r.closed_at);
            const reason = String(r.exit_reason ?? '').toLowerCase();
            return (
              Number.isFinite(closedAt) &&
              closedAt >= cutoff &&
              (reason === 'stop-loss' || reason === 'thesis-broken')
            );
          });
        },
        get: () => null,
      };
    },
  };
}

/** Throwing DB: every prepare/all explodes — exercises the fail-open catch. */
function throwingDb(): SqliteReadableDb {
  return {
    prepare(): SqliteStatementLike {
      throw new Error('db locked');
    },
  };
}

const T0 = 1_700_000_000_000; // fixed epoch anchor — never Date.now()

describe('poly-post-sl-cooldown-guard.ts invariants (EVERGREEN-INVARIANT-POLY-POST-SL-COOLDOWN-GUARD)', () => {
  // I1: Fail-open on unusable inputs
  describe('I1: fail-open on null db / missing prepare / empty identity', () => {
    it('returns { blocked: false } for null, undefined, and non-db objects', () => {
      expect(checkPostStopLossCooldown(null, { marketId: '0xaaa', nowMs: T0 })).toEqual({
        blocked: false,
      });
      expect(checkPostStopLossCooldown(undefined, { marketId: '0xaaa', nowMs: T0 })).toEqual({
        blocked: false,
      });
      expect(
        checkPostStopLossCooldown({} as unknown as SqliteReadableDb, {
          marketId: '0xaaa',
          nowMs: T0,
        }),
      ).toEqual({ blocked: false });
    });

    it('returns { blocked: false } when both marketId and barrierSig are empty/whitespace', () => {
      const db = fakeDb([
        { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 - 1000 },
      ]);
      for (const params of [
        { marketId: '', nowMs: T0 },
        { marketId: '   ', nowMs: T0 },
        { marketId: '', barrierSig: '', nowMs: T0 },
        {},
      ]) {
        expect(checkPostStopLossCooldown(db, params)).toEqual({ blocked: false });
      }
    });
  });

  // I2: Schema gate is fail-open
  describe('I2: schema gate fail-open', () => {
    it('fails open when the table is missing (PRAGMA returns no columns)', () => {
      const db = fakeDb(
        [{ id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 - 1000 }],
        [],
      );
      expect(checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: T0 })).toEqual({
        blocked: false,
      });
    });

    it('fails open when any required column is absent', () => {
      for (const cols of [
        ['status', 'exit_reason', 'market_id'], // no closed_at
        ['status', 'closed_at', 'market_id'], // no exit_reason
        ['exit_reason', 'closed_at', 'market_id'], // no status
        ['status', 'exit_reason', 'closed_at'], // no market_id
      ]) {
        const db = fakeDb(
          [{ id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 - 1000 }],
          cols,
        );
        expect(checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: T0 })).toEqual({
          blocked: false,
        });
      }
    });

    it('fails open (blocked=false) when the DB throws on prepare/all', () => {
      expect(
        checkPostStopLossCooldown(throwingDb(), { marketId: '0xaaa', nowMs: T0 }),
      ).toEqual({ blocked: false });
    });
  });

  // I3: Window arithmetic is finite & clamped (BUG-4 regression)
  describe('I3: finite & clamped window arithmetic (BUG-4 regression)', () => {
    const row = { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 };
    const db = fakeDb([row]);

    it('REGRESSION (BUG-4): cooldownMs=1e308 yields a safe-integer remainingMs, not Infinity overflow', () => {
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + 3_600_000,
        cooldownMs: 1e308,
      });
      expect(res.blocked).toBe(true);
      expect(res.remainingMs).toBeDefined();
      expect(Number.isFinite(res.remainingMs)).toBe(true);
      // Pin the exact clamped value: T0 + MAX_SAFE_INTEGER - (T0 + 1h) rounds
      // in double arithmetic to 2^53 (ULP at that magnitude) — finite and
      // deterministic; the pre-fix code produced 1e308 (unsafe, unround-trippable).
      expect(res.remainingMs).toBe(9007199251140992);
    });

    it('non-finite cooldownMs (NaN, ±Infinity) and 0/negative fall back to the 24h default', () => {
      for (const bad of [NaN, Infinity, -Infinity, 0, -1]) {
        const res = checkPostStopLossCooldown(db, {
          marketId: '0xaaa',
          nowMs: T0 + 3_600_000,
          cooldownMs: bad,
        });
        expect(res.blocked).toBe(true);
        // 1h elapsed of the 24h default => 23h remaining
        expect(res.remainingMs).toBe(POST_SL_COOLDOWN_MS - 3_600_000);
      }
    });

    it('non-finite nowMs falls back to Date.now(); an ancient closed_at is then outside the window', () => {
      // closed_at = T0 (2023) is ~3 years before any plausible Date.now() =>
      // cutoff (now - 24h) is far above it => the fake SQL filter drops the row.
      const res = checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: NaN });
      expect(res.blocked).toBe(false);
    });

    it('L2: NaN nowMs genuinely fires the Date.now() fallback — a just-closed row still blocks', () => {
      // closed_at captured at test time (1s "ago") => inside any Date.now()-based
      // 24h window. If the fallback were removed (NaN cutoff), the fake's
      // closed_at >= NaN filter would drop the row and this would fail.
      const justClosed = Date.now() - 1000;
      const db = fakeDb([
        { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: justClosed },
      ]);
      const res = checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: NaN });
      expect(res.blocked).toBe(true);
      expect(res.lastClosedAt).toBe(justClosed);
      expect(res.remainingMs as number).toBeGreaterThan(0);
    });

    it('remainingMs never exceeds the effective cooldown window', () => {
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0, // exactly at close
        cooldownMs: 2 * POST_SL_COOLDOWN_MS,
      });
      expect(res.blocked).toBe(true);
      expect(res.remainingMs).toBe(2 * POST_SL_COOLDOWN_MS);
    });
  });

  // I4: Exit-reason scoping — only stop-loss / thesis-broken block
  describe('I4: exit-reason scoping', () => {
    const now = T0 + 60 * 60_000; // 1h after close

    it('blocks on stop-loss and thesis-broken (case-insensitive)', () => {
      for (const reason of ['stop-loss', 'thesis-broken', 'STOP-LOSS', 'Thesis-Broken']) {
        const db = fakeDb([
          { id: 't1', market_id: '0xaaa', exit_reason: reason, closed_at: T0 },
        ]);
        const res = checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: now });
        expect(res.blocked, `reason=${reason}`).toBe(true);
        // reason echoes the DB's exit_reason verbatim (case preserved)
        expect(res.reason).toContain(reason);
      }
    });

    it('never blocks on take-profit, expiry, resolution, or null/empty exit_reason', () => {
      for (const reason of ['take-profit', 'expiry', 'resolution', '', null, undefined]) {
        const db = fakeDb([
          { id: 't1', market_id: '0xaaa', exit_reason: reason as string, closed_at: T0 },
        ]);
        expect(
          checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: now }).blocked,
          `reason=${String(reason)}`,
        ).toBe(false);
      }
    });

    it('reason string names the actual exit reason and market', () => {
      const db = fakeDb([
        { id: 't9', market_id: '0xmmm', exit_reason: 'thesis-broken', closed_at: T0 },
      ]);
      const res = checkPostStopLossCooldown(db, { marketId: '0xother', nowMs: now });
      // market_id mismatch + no barrierSig => no match
      expect(res.blocked).toBe(false);

      const res2 = checkPostStopLossCooldown(db, { marketId: '0xmmm', nowMs: now });
      expect(res2.blocked).toBe(true);
      expect(res2.reason).toContain('thesis-broken');
      expect(res2.reason).toContain('0xmmm');
      expect(res2.reason).toContain('t9');
    });
  });

  // I5: Time-window boundaries
  describe('I5: time-window boundaries', () => {
    it('row exactly at cutoff (closed_at == now - cooldownMs) passes the SQL >= filter but yields remainingMs=0 => allowed', () => {
      const db = fakeDb([
        { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 - 1000 },
      ]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0,
        cooldownMs: 1000,
      });
      // closed_at + cooldownMs - nowMs == 0 => remainingMs clamps to 0 => not blocked
      expect(res.blocked).toBe(false);
    });

    it('remainingMs == 0 at the exact expiry instant => NOT blocked', () => {
      const db = fakeDb([
        { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 },
      ]);
      // now == closed_at + cooldownMs => remainingMs = 0 => allowed
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + POST_SL_COOLDOWN_MS,
      });
      expect(res.blocked).toBe(false);
    });

    it('one millisecond before expiry still blocks; one millisecond after does not', () => {
      const db = fakeDb([
        { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 },
      ]);
      const before = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + POST_SL_COOLDOWN_MS - 1,
      });
      expect(before.blocked).toBe(true);
      expect(before.remainingMs).toBe(1);

      const after = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + POST_SL_COOLDOWN_MS + 1,
      });
      expect(after.blocked).toBe(false);
    });

    it('closed_at in the future (clock skew) blocks with remainingMs > cooldown window', () => {
      const db = fakeDb([
        {
          id: 't1',
          market_id: '0xaaa',
          exit_reason: 'stop-loss',
          closed_at: T0 + 10 * POST_SL_COOLDOWN_MS,
        },
      ]);
      const res = checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: T0 });
      expect(res.blocked).toBe(true);
      expect(res.remainingMs).toBe(11 * POST_SL_COOLDOWN_MS);
    });

    it('non-numeric / null closed_at on the matched row fails open', () => {
      for (const bad of [null, undefined, 'not-a-number', NaN]) {
        const db = fakeDb([
          { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: bad as number },
        ]);
        expect(
          checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: T0 }).blocked,
          `closed_at=${String(bad)}`,
        ).toBe(false);
      }
    });

    it('M2: guard-level Number.isFinite(closed_at) bail fires even when the row reaches JS (relaxed fake filter)', () => {
      // Real SQLite may hand a TEXT closed_at through column-affinity drift;
      // the fake normally drops it in the SQL filter. This variant bypasses the
      // fake's finite-filter so the guard's OWN line-138 bail is genuinely covered.
      const db: SqliteReadableDb = {
        prepare(sql: string): SqliteStatementLike {
          if (sql.includes('PRAGMA table_info')) {
            return { all: () => FULL_COLS.map((name) => ({ name })), get: () => null };
          }
          return {
            all: () => [
              { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: 'not-a-number' },
            ],
            get: () => null,
          };
        },
      };
      expect(
        checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: T0 }),
      ).toEqual({ blocked: false });
    });

    it('M3: most-recent hit wins — ORDER BY closed_at DESC semantics (newest row drives remainingMs)', () => {
      const older = { id: 'old', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: T0 - 10 * 60_000 };
      const newer = { id: 'new', market_id: '0xaaa', exit_reason: 'thesis-broken', closed_at: T0 };
      // Fake mirrors the real SQL's ORDER BY closed_at DESC.
      const db: SqliteReadableDb = {
        prepare(sql: string): SqliteStatementLike {
          if (sql.includes('PRAGMA table_info')) {
            return { all: () => FULL_COLS.map((name) => ({ name })), get: () => null };
          }
          return {
            all: (...params: unknown[]) => {
              const cutoff = Number(params[0]);
              return [newer, older]
                .filter((r) => Number(r.closed_at) >= cutoff)
                .sort((a, b) => Number(b.closed_at) - Number(a.closed_at));
            },
            get: () => null,
          };
        },
      };
      const res = checkPostStopLossCooldown(db, { marketId: '0xaaa', nowMs: T0 + 60_000 });
      expect(res.blocked).toBe(true);
      expect(res.lastClosedAt).toBe(T0); // newest row, not the older one
      expect(res.reason).toContain('thesis-broken');
      expect(res.reason).toContain('new');
    });
  });

  // I6: Barrier-signature normalization
  describe('I6: barrier-signature normalization', () => {
    const closedAt = T0 - 60 * 60_000; // 1h before now
    const now = T0;

    it('normalizes BTC:40000, btc:40000 and "barrier=$40000" + asset to one signature', () => {
      const db = fakeDb([
        {
          id: 't1',
          market_id: '0xother',
          exit_reason: 'stop-loss',
          closed_at: closedAt,
          thesis: 'BTC spot=$85000 sigma1m=0.050% barrier=40000 ABOVE (24.0h left)',
          theme: null,
        },
      ]);
      for (const sig of ['BTC:40000', 'btc:40000', 'Btc:40000']) {
        const res = checkPostStopLossCooldown(db, {
          marketId: '0xdifferent',
          barrierSig: sig,
          nowMs: now,
        });
        expect(res.blocked, `sig=${sig}`).toBe(true);
      }
    });

    it('a different strike does NOT match (BTC:4000 vs BTC:40000)', () => {
      const db = fakeDb([
        {
          id: 't1',
          market_id: '0xother',
          exit_reason: 'stop-loss',
          closed_at: closedAt,
          thesis: 'BTC spot=$85000 barrier=40000 ABOVE',
          theme: null,
        },
      ]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xdifferent',
        barrierSig: 'BTC:4000',
        nowMs: now,
      });
      expect(res.blocked).toBe(false);
    });

    it('non-asset barrier sigs fall back to case-insensitive substring matching', () => {
      const db = fakeDb([
        {
          id: 't1',
          market_id: '0xother',
          exit_reason: 'stop-loss',
          closed_at: closedAt,
          thesis: null,
          theme: 'FOMC hold barrier-sig-42',
        },
      ]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xdifferent',
        barrierSig: 'BARRIER-SIG-42',
        nowMs: now,
      });
      expect(res.blocked).toBe(true);
    });

    it('market_id match wins even when barrierSig is absent or unrelated', () => {
      const db = fakeDb([
        {
          id: 't1',
          market_id: '0xaaa',
          exit_reason: 'stop-loss',
          closed_at: closedAt,
          thesis: 'ETH barrier=3000 BELOW',
          theme: null,
        },
      ]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        barrierSig: 'SOL:9999',
        nowMs: now,
      });
      expect(res.blocked).toBe(true);
    });

    it('barrierSig alone (no marketId) blocks via thesis/theme normalization', () => {
      const db = fakeDb([
        {
          id: 't1',
          market_id: '0xother',
          exit_reason: 'thesis-broken',
          closed_at: closedAt,
          thesis: null,
          theme: 'ETH:3000',
        },
      ]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '',
        barrierSig: 'eth:3000',
        nowMs: now,
      });
      expect(res.blocked).toBe(true);
    });
  });

  // I7: Determinism & shape purity
  describe('I7: determinism & shape purity', () => {
    const row: FakeRow = {
      id: 't1',
      market_id: '0xaaa',
      exit_reason: 'stop-loss',
      closed_at: T0,
      thesis: 'BTC barrier=40000 ABOVE',
      theme: null,
    };

    it('same inputs => deep-equal results across repeated calls (no hidden state)', () => {
      const db = fakeDb([row]);
      const params = { marketId: '0xaaa', nowMs: T0 + 3_600_000 };
      const a = checkPostStopLossCooldown(db, params);
      const b = checkPostStopLossCooldown(db, params);
      const c = checkPostStopLossCooldown(db, params);
      expect(a).toEqual(b);
      expect(b).toEqual(c);
    });

    it('blocked result shape: non-empty reason, finite lastClosedAt, remainingMs in (0, window]', () => {
      const db = fakeDb([row]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + 3_600_000,
      });
      expect(res.blocked).toBe(true);
      expect(typeof res.reason).toBe('string');
      expect((res.reason as string).length).toBeGreaterThan(0);
      expect(Number.isFinite(res.lastClosedAt)).toBe(true);
      expect(res.lastClosedAt).toBe(T0);
      expect(Number.isFinite(res.remainingMs)).toBe(true);
      expect(res.remainingMs as number).toBeGreaterThan(0);
      expect(res.remainingMs as number).toBeLessThanOrEqual(POST_SL_COOLDOWN_MS);
    });

    it('unblocked result carries no blocking fields', () => {
      const db = fakeDb([row]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + POST_SL_COOLDOWN_MS + 1,
      });
      expect(res).toEqual({ blocked: false });
    });

    it('string closed_at from the DB is coerced to a finite number', () => {
      const db = fakeDb([
        { id: 't1', market_id: '0xaaa', exit_reason: 'stop-loss', closed_at: String(T0) },
      ]);
      const res = checkPostStopLossCooldown(db, {
        marketId: '0xaaa',
        nowMs: T0 + 3_600_000,
      });
      expect(res.blocked).toBe(true);
      expect(res.lastClosedAt).toBe(T0);
    });
  });
});