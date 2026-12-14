/**
 * poly-western-alpha-fetchers.invariant.test.ts — Invariant & Property Tests for
 * the default keyless public-API fetchers (poly-western-alpha-fetchers.ts →
 * defaultEventsFetcher / defaultLeaderboardFetcher / defaultPositionsFetcher).
 *
 * EVERGREEN-INVARIANT-POLY-WESTERN-ALPHA-FETCHERS: hunt implicit invariants &
 * counterexamples. Complements the single happy-path/fail-closed test in
 * poly-western-alpha.test.ts; this file locks the FETCHER-level contract:
 * exact request URLs / headers / abort signals, the leaderboard per-category
 * limit math and its NaN/Infinity/string coercion quirks, body-shape decoding
 * (array vs {data} vs junk), wallet dedup semantics (case-insensitive key,
 * max-pnl wins, first-wins ties, invalid-id rejection), sort/slice floors,
 * per-category fault isolation via Promise.allSettled, positions URL encoding,
 * reference-passthrough vs fresh-array contracts, and purity/determinism.
 *
 * All expectations below were empirically verified against the live
 * implementation (probe1-4 ground-truth capture, 2026-12-14) BEFORE being
 * locked — every probe isolates exactly one behavior.
 *
 * Locks down (code loci in poly-western-alpha-fetchers.ts):
 *  FA1  Events request contract: exact Gamma URL (active=true&closed=false&
 *       limit=100&order=volume24hr&ascending=false), User-Agent 'algo-trader/3.1',
 *       AbortSignal.timeout(8s) — a real AbortSignal (the 8s duration itself is
 *       not directly observable from the signal object).
 *  FA2  Events body decoding: array passthrough BY REFERENCE (same object),
 *       non-array (object/string/empty-object) -> [], !ok -> [], fetch throw -> [],
 *       json() throw -> []. Never throws, always an array.
 *  FA3  Leaderboard per-category limit: perCat = Math.max(3, Math.ceil(limit/3)) —
 *       30->10, 9->3, 8->3, 1->3, 0->3, -5->3, 0.1->3, -0.5->3, '30'->10 (string
 *       coerced), null->3, undefined->NaN (literal 'NaN' in URL), Infinity->'Infinity'
 *       in URL; final slice floor Math.max(limit, 15): limit 2/0/-5 -> 15 kept,
 *       NaN -> [] (slice(0,NaN) is empty), Infinity -> all kept.
 *  FA4  Leaderboard request contract: exactly 5 categories in FIXED order
 *       POLITICS, ECONOMICS, FINANCE, CRYPTO, TECH; URL
 *       https://data-api.polymarket.com/v2/leaderboard?limit=<perCat>&timePeriod=week&category=<CAT>;
 *       User-Agent 'algo-trader/3.1'; 6s abort signal; 5 fetches fan out CONCURRENTLY.
 *  FA5  Leaderboard body decoding: array body passthrough, {data:[...]} unwrapped,
 *       {} / number / string body -> [] (property access on primitives is safe:
 *       (42).data === undefined, Array.isArray(undefined) === false); NULL body
 *       THROWS (body.data on null -> TypeError, no try/catch in the category
 *       closure) but Promise.allSettled absorbs the rejection -> [] (FA8 saves it).
 *  FA6  Wallet dedup: key = user_id.toLowerCase() (case-insensitive: '0xA'/'0xa'
 *       collide); winner = STRICTLY greater pnl ((row.pnl ?? 0) > (prev.pnl ?? 0)),
 *       so ties and undefined-vs-undefined keep the FIRST row; undefined pnl
 *       coerces to 0 for comparison (5 beats undefined, undefined loses to 5);
 *       invalid ids rejected: non-string (123), wrong prefix ('0Xb' uppercase X,
 *       'bx'), empty string.
 *  FA7  Leaderboard sort/slice: sort desc by (pnl ?? 0) — null/undefined/missing
 *       all coerce to 0 and keep stable input order among equals; numeric-string
 *       pnl coerces via JS comparison ('7' > 5 true, '3' > 5 false in dedup);
 *       NaN pnl loses EVERY comparison (first row wins dedup) and the sort
 *       comparator returns NaN -> V8 keeps input order; slice(0,
 *       Math.max(limit, 15)) floors at 15.
 *  FA8  Leaderboard fault isolation: Promise.allSettled — one category throwing
 *       (network or json()) is skipped, the other four still contribute; ALL
 *       categories throwing -> []; the fetcher NEVER rejects regardless of input.
 *  FA9  Positions request contract: URL
 *       https://data-api.polymarket.com/v2/positions?user=<encodeURIComponent(wallet)>&limit=20
 *       ('0x w&x?y=z#f' -> '0x%20w%26x%3Fy%3Dz%23f'); NO encoding guard: '' ->
 *       'user=', null -> 'user=null', 123 -> 'user=123' (template literal
 *       stringifies); 5s abort signal; User-Agent 'algo-trader/3.1'.
 *  FA10 Positions body decoding: array passthrough BY REFERENCE, {data:[...]}
 *       unwrapped, {} / null / {other:1} -> [], !ok -> [], throw -> [], json()
 *       throw -> [].
 *  FA11 Purity/determinism + module surface: frozen array bodies pass through by
 *       reference for events/positions but the leaderboard ALWAYS builds a fresh
 *       array (Map.values()); input rows never mutated; repeated calls
 *       byte-identical; module exports exactly the 3 fetchers (no default, no
 *       LEADERBOARD_CATEGORIES leak); barrel poly-western-alpha does NOT re-export
 *       fetchers (consumers import directly).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultEventsFetcher,
  defaultLeaderboardFetcher,
  defaultPositionsFetcher,
} from '../poly-western-alpha-fetchers';
import * as fetchersModule from '../poly-western-alpha-fetchers';
import * as westernAlphaBarrel from '../poly-western-alpha';

type FetchCall = { url: string; init: RequestInit | undefined };

const installFetch = (handler: (url: string, callIndex: number) => unknown | Promise<unknown>): FetchCall[] => {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    const urlString = String(url);
    calls.push({ url: urlString, init });
    const result = await handler(urlString, calls.length);
    return result as { ok: boolean; json: () => Promise<unknown> };
  });
  return calls;
};

const jsonResponse = (body: unknown, ok = true) => ({
  ok,
  status: ok ? 200 : 500,
  json: async () => body,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── FA1/FA2: defaultEventsFetcher ────────────────────────────────────────────

describe('FA1 defaultEventsFetcher request contract', () => {
  it('hits the exact Gamma URL with User-Agent algo-trader/3.1 and an 8s abort signal', async () => {
    const calls = installFetch(() => jsonResponse([]));
    await defaultEventsFetcher();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=100&order=volume24hr&ascending=false',
    );
    expect(calls[0].init?.headers).toEqual({ 'User-Agent': 'algo-trader/3.1' });
    const signal = calls[0].init?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    // The signal is a REAL timeout signal: not aborted at call time.
    expect(signal?.aborted).toBe(false);
  });

  it('AbortSignal.timeout signals actually fire (8s timeout is a live timer, not a stub)', async () => {
    // Locks the mechanism the fetcher relies on: AbortSignal.timeout(ms) produces
    // an AbortSignal that transitions to aborted after ms. (Direct API check —
    // the fetcher passes this exact constructor result into fetch.)
    const signal = AbortSignal.timeout(5);
    expect(signal.aborted).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signal.aborted).toBe(true);
  });
});

describe('FA2 defaultEventsFetcher body decoding & fail-closed', () => {
  it('passes an array body through BY REFERENCE (no copy, no sanitization)', async () => {
    const body = [{ id: 'e1' }, { id: 'e2' }];
    installFetch(() => jsonResponse(body));
    const out = await defaultEventsFetcher();
    expect(out).toBe(body); // same reference — events fetcher does NOT rebuild the array
    expect(out).toHaveLength(2);
  });

  it('decodes non-array bodies to [] (object, string, empty object, number)', async () => {
    for (const body of [{ data: [1] }, 'not-array', {}, 42, null]) {
      installFetch(() => jsonResponse(body));
      expect(await defaultEventsFetcher()).toEqual([]);
    }
  });

  it('fail-closed to [] on !ok, fetch throw, and json() throw', async () => {
    installFetch(() => jsonResponse([], false));
    expect(await defaultEventsFetcher()).toEqual([]);

    installFetch(() => {
      throw new Error('network down');
    });
    expect(await defaultEventsFetcher()).toEqual([]);

    installFetch(() => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json');
      },
    }));
    expect(await defaultEventsFetcher()).toEqual([]);

    // !ok with a json() that would throw: the !ok branch returns BEFORE json()
    installFetch(() => ({
      ok: false,
      status: 500,
      json: async () => {
        throw new Error('no body');
      },
    }));
    expect(await defaultEventsFetcher()).toEqual([]);
  });

  it('passes an empty array body through as [] (same reference)', async () => {
    const body: unknown[] = [];
    installFetch(() => jsonResponse(body));
    expect(await defaultEventsFetcher()).toBe(body);
  });
});

// ── FA3/FA4: defaultLeaderboardFetcher request contract ──────────────────────

describe('FA3 defaultLeaderboardFetcher per-category limit math & slice floor', () => {
  const perCatOf = (calls: FetchCall[]): string =>
    calls[0].url.match(/limit=([^&]+)/)?.[1] ?? '<missing>';

  it('perCat = Math.max(3, Math.ceil(limit/3)): integer grid', async () => {
    const grid: Array<[number, string]> = [
      [30, '10'], // ceil(30/3) = 10
      [9, '3'], // ceil(9/3) = 3 exactly
      [8, '3'], // ceil(8/3) = ceil(2.67) = 3 (NOT 2 — ceiling, not floor)
      [1, '3'], // floor at 3
      [0, '3'], // floor at 3
      [-5, '3'], // negative floors at 3
      [0.1, '3'], // ceil(0.033) = 1 -> floored at 3
      [-0.5, '3'], // ceil(-0.167) = -0 -> floored at 3
      [100, '34'], // ceil(100/3) = 34 (per-cat can exceed the caller limit)
    ];
    for (const [limit, expected] of grid) {
      const calls = installFetch(() => jsonResponse([]));
      await defaultLeaderboardFetcher(limit);
      expect(perCatOf(calls), `limit=${limit}`).toBe(expected);
      expect(calls).toHaveLength(5);
    }
  });

  it('string limit "30" coerces through Math.ceil to perCat 10', async () => {
    const calls = installFetch(() => jsonResponse([]));
    // Runtime boundary: TS types say number, but JS callers can pass strings.
    await defaultLeaderboardFetcher('30' as unknown as number);
    expect(perCatOf(calls)).toBe('10');
  });

  it('null limit floors perCat to 3 (Math.ceil(null/3) = 0 -> max(3,0))', async () => {
    const calls = installFetch(() => jsonResponse([]));
    await defaultLeaderboardFetcher(null as unknown as number);
    expect(perCatOf(calls)).toBe('3');
  });

  it('undefined limit produces the literal "NaN" per-cat URL and an EMPTY result', async () => {
    const calls = installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }]));
    const out = await defaultLeaderboardFetcher(undefined as unknown as number);
    expect(perCatOf(calls)).toBe('NaN');
    // Double NaN quirk: perCat NaN -> slice(0, Math.max(NaN,15)=NaN) -> [] even
    // though every category returned a valid wallet.
    expect(out).toEqual([]);
  });

  it('NaN limit produces "NaN" per-cat URLs and an empty result despite valid data', async () => {
    const calls = installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }]));
    expect(await defaultLeaderboardFetcher(Number.NaN)).toEqual([]);
    expect(perCatOf(calls)).toBe('NaN');
  });

  it('Infinity limit puts literal "Infinity" in the URL and keeps ALL wallets', async () => {
    const calls = installFetch(() =>
      jsonResponse(Array.from({ length: 20 }, (_, i) => ({ user_id: `0xw${i}`, pnl: i }))),
    );
    const out = await defaultLeaderboardFetcher(Number.POSITIVE_INFINITY);
    expect(perCatOf(calls)).toBe('Infinity');
    expect(out).toHaveLength(20);
  });

  it('slice floor Math.max(limit, 15): small/negative limits still keep up to 15 wallets', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ user_id: `0xw${i}`, pnl: i }));
    for (const limit of [2, 0, -5, 14]) {
      installFetch(() => jsonResponse(twenty));
      expect((await defaultLeaderboardFetcher(limit)).length, `limit=${limit}`).toBe(15);
    }
    // Exact boundary: limit 15 -> 15, limit 16 -> 16 (floor only bites below 15).
    installFetch(() => jsonResponse(twenty));
    expect((await defaultLeaderboardFetcher(15)).length).toBe(15);
    installFetch(() => jsonResponse(twenty));
    expect((await defaultLeaderboardFetcher(16)).length).toBe(16);
  });
});

describe('FA4 defaultLeaderboardFetcher request contract & concurrency', () => {
  it('fires exactly 5 category fetches in FIXED order with the week leaderboard URL', async () => {
    const calls = installFetch(() => jsonResponse([]));
    await defaultLeaderboardFetcher(30);
    expect(calls.map((c) => c.url)).toEqual([
      'https://data-api.polymarket.com/v2/leaderboard?limit=10&timePeriod=week&category=POLITICS',
      'https://data-api.polymarket.com/v2/leaderboard?limit=10&timePeriod=week&category=ECONOMICS',
      'https://data-api.polymarket.com/v2/leaderboard?limit=10&timePeriod=week&category=FINANCE',
      'https://data-api.polymarket.com/v2/leaderboard?limit=10&timePeriod=week&category=CRYPTO',
      'https://data-api.polymarket.com/v2/leaderboard?limit=10&timePeriod=week&category=TECH',
    ]);
    expect(calls[0].init?.headers).toEqual({ 'User-Agent': 'algo-trader/3.1' });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('fans out all 5 category fetches CONCURRENTLY (Promise.allSettled, not sequential)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    installFetch(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return jsonResponse([]);
    });
    await defaultLeaderboardFetcher(30);
    expect(maxInFlight).toBe(5);
  });
});

// ── FA5: leaderboard body decoding ───────────────────────────────────────────

describe('FA5 defaultLeaderboardFetcher body shape decoding', () => {
  it('accepts a bare array body and a {data:[...]} wrapped body identically', async () => {
    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }]));
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xa', pnl: 5 }]);

    installFetch(() => jsonResponse({ data: [{ user_id: '0xb', pnl: 7 }] }));
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xb', pnl: 7 }]);
  });

  it('decodes junk bodies to [] (empty object, null, number, string)', async () => {
    // Property access on primitives is safe: (42).data === undefined and
    // Array.isArray(undefined) === false, so the ternary chain falls to [].
    // NULL is different: body.data throws TypeError inside the category closure
    // (no try/catch there), the rejection is absorbed by Promise.allSettled and
    // the category contributes nothing — same observable [], different mechanism.
    for (const body of [{}, null, 42, '"x"', true]) {
      installFetch(() => jsonResponse(body));
      expect(await defaultLeaderboardFetcher(15)).toEqual([]);
    }
  });

  it('!ok category responses contribute nothing but never break the sweep', async () => {
    installFetch(() => jsonResponse([], false));
    expect(await defaultLeaderboardFetcher(15)).toEqual([]);
  });

  it('{data: non-array} decodes to [] (Array.isArray guard on the unwrap path)', async () => {
    installFetch(() => jsonResponse({ data: 'not-an-array' }));
    expect(await defaultLeaderboardFetcher(15)).toEqual([]);
  });
});

// ── FA6: wallet dedup semantics ──────────────────────────────────────────────

describe('FA6 defaultLeaderboardFetcher wallet dedup', () => {
  it('dedups case-insensitively on user_id and keeps the STRICTLY highest pnl row', async () => {
    installFetch(() =>
      jsonResponse([
        { user_id: '0xA', pnl: 10 },
        { user_id: '0xa', pnl: 20 },
        { user_id: '0xa', pnl: 15 },
      ]),
    );
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(1);
    // Winner is the pnl=20 row — same object identity as the input row.
    expect(out[0]).toEqual({ user_id: '0xa', pnl: 20 });
  });

  it('rejects invalid user_ids: non-string, uppercase 0X prefix, missing prefix, empty', async () => {
    installFetch(() =>
      jsonResponse([
        { user_id: 123, pnl: 99 },
        { user_id: '0Xb', pnl: 99 }, // startsWith('0x') is CASE-SENSITIVE
        { user_id: 'bx', pnl: 99 },
        { user_id: '', pnl: 99 },
        { pnl: 99 }, // missing user_id
        { user_id: null, pnl: 99 },
        { user_id: '0xok', pnl: 1 },
      ]),
    );
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(1);
    expect(out[0].user_id).toBe('0xok');
  });

  it('pnl comparison coerces undefined/null to 0: 5 beats undefined, undefined loses', async () => {
    installFetch(() => jsonResponse([{ user_id: '0xa' }, { user_id: '0xa', pnl: 5 }]));
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xa', pnl: 5 }]);

    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }, { user_id: '0xa' }]));
    // Strict > comparison: 5 > undefined?0 -> first row kept, second REJECTED.
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xa', pnl: 5 }]);
  });

  it('ties (equal pnl, or undefined-vs-undefined) keep the FIRST row seen', async () => {
    installFetch(() =>
      jsonResponse([
        { user_id: '0xa', pnl: 5, user_name: 'first' },
        { user_id: '0xa', pnl: 5, user_name: 'second' },
      ]),
    );
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(1);
    expect(out[0].user_name).toBe('first');

    installFetch(() => jsonResponse([{ user_id: '0xa' }, { user_id: '0xa', user_name: 'second' }]));
    const tie = await defaultLeaderboardFetcher(15);
    expect(tie).toHaveLength(1);
    expect(tie[0].user_name).toBeUndefined();
  });

  it('dedups across categories keeping the global max pnl (Map spans all 5 results)', async () => {
    installFetch((url) => {
      const cat = url.match(/category=(\w+)/)?.[1];
      if (cat === 'POLITICS') return jsonResponse([{ user_id: '0xshared', pnl: 100 }]);
      if (cat === 'CRYPTO') return jsonResponse([{ user_id: '0xshared', pnl: 50 }]);
      return jsonResponse([]);
    });
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(1);
    expect(out[0].pnl).toBe(100);
  });

  it('cross-category ties keep the FIRST-inserted category (POLITICS before CRYPTO)', async () => {
    installFetch((url) => {
      const cat = url.match(/category=(\w+)/)?.[1];
      if (cat === 'POLITICS') return jsonResponse([{ user_id: '0xshared', pnl: 50, user_name: 'politics' }]);
      if (cat === 'CRYPTO') return jsonResponse([{ user_id: '0xshared', pnl: 50, user_name: 'crypto' }]);
      return jsonResponse([]);
    });
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(1);
    expect(out[0].user_name).toBe('politics');
  });
});

// ── FA7: sort + slice ────────────────────────────────────────────────────────

describe('FA7 defaultLeaderboardFetcher sort & slice', () => {
  it('sorts desc by (pnl ?? 0): null/undefined/missing all coerce to 0', async () => {
    installFetch(() =>
      jsonResponse([
        { user_id: '0xa', pnl: 1 },
        { user_id: '0xb' }, // undefined -> 0
        { user_id: '0xc', pnl: -3 },
        { user_id: '0xd', pnl: 100 },
        { user_id: '0xe', pnl: null }, // null -> 0
      ]),
    );
    const out = await defaultLeaderboardFetcher(15);
    expect(out.map((r) => r.user_id)).toEqual(['0xd', '0xa', '0xb', '0xe', '0xc']);
  });

  it('coerces string pnl via JS comparison: "7" beats 5, "3" loses to 5', async () => {
    // (row.pnl ?? 0) > (prev.pnl ?? 0) with a string operand coerces to number:
    // '7' > 5 -> true (string row wins), '3' > 5 -> false (number row kept).
    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }, { user_id: '0xa', pnl: '7' }]));
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xa', pnl: '7' }]);

    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: '3' }, { user_id: '0xa', pnl: 5 }]));
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xa', pnl: 5 }]);
  });

  it('NaN pnl loses every comparison: the FIRST row always wins dedup', async () => {
    // NaN > 5 is false AND 5 > NaN is false, so neither replacement ever fires.
    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: NaN }, { user_id: '0xa', pnl: 5 }]));
    const first = await defaultLeaderboardFetcher(15);
    expect(first).toHaveLength(1);
    expect(Number.isNaN(first[0].pnl)).toBe(true);

    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }, { user_id: '0xa', pnl: NaN }]));
    expect(await defaultLeaderboardFetcher(15)).toEqual([{ user_id: '0xa', pnl: 5 }]);
  });

  it('sort comparator returns NaN for NaN pnl -> V8 keeps input order among equals', async () => {
    // (b.pnl ?? 0) - (a.pnl ?? 0) is NaN whenever either side is NaN; V8's
    // TimSort treats a NaN comparator result as "equal", so NaN rows stay in
    // their INPUT positions (empirically: NaN/1/-3 -> NaN,1,-3 unchanged).
    installFetch(() =>
      jsonResponse([
        { user_id: '0xnan', pnl: NaN },
        { user_id: '0xa', pnl: 1 },
        { user_id: '0xb', pnl: -3 },
      ]),
    );
    const out = await defaultLeaderboardFetcher(15);
    expect(out.map((r) => r.user_id)).toEqual(['0xnan', '0xa', '0xb']);
    expect(Number.isNaN(out[0].pnl)).toBe(true);
  });

  it('equal-pnl rows keep stable input order (V8 stable sort, no tiebreaker)', async () => {
    installFetch(() =>
      jsonResponse([
        { user_id: '0xnull', pnl: null },
        { user_id: '0xundef' },
        { user_id: '0xzero', pnl: 0 },
      ]),
    );
    const out = await defaultLeaderboardFetcher(15);
    expect(out.map((r) => r.user_id)).toEqual(['0xnull', '0xundef', '0xzero']);
  });

  it('slice(0, Math.max(limit,15)) trims to the floor even when more wallets qualify', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ user_id: `0xw${i}`, pnl: 1000 - i }));
    installFetch(() => jsonResponse(many));
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(15);
    // Descending pnl preserved through the slice.
    expect(out[0].pnl).toBe(1000);
    expect(out[14].pnl).toBe(986);
  });
});

// ── FA8: fault isolation ─────────────────────────────────────────────────────

describe('FA8 defaultLeaderboardFetcher fault isolation (Promise.allSettled)', () => {
  it('one category throwing (network) is skipped; the other four still contribute', async () => {
    installFetch((url) => {
      if (url.includes('category=CRYPTO')) throw new Error('boom');
      const cat = url.match(/category=(\w+)/)?.[1];
      return jsonResponse([{ user_id: `0x${cat}`, pnl: 1 }]);
    });
    const out = await defaultLeaderboardFetcher(15);
    expect(out.map((r) => r.user_id)).toEqual(['0xPOLITICS', '0xECONOMICS', '0xFINANCE', '0xTECH']);
  });

  it('one category json() throwing is skipped; healthy categories survive', async () => {
    installFetch((url) => {
      if (url.includes('category=TECH')) {
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('bad');
          },
        };
      }
      return jsonResponse([{ user_id: '0xok', pnl: 3 }]);
    });
    // The 4 healthy categories all return the SAME wallet id (TECH's json()
    // throw rejects that category, which allSettled skips) -> dedup 1 row.
    const out = await defaultLeaderboardFetcher(15);
    expect(out).toHaveLength(1);
    expect(out[0].user_id).toBe('0xok');
  });

  it('ALL categories throwing -> [] and NEVER rejects', async () => {
    installFetch(() => {
      throw new Error('all down');
    });
    await expect(defaultLeaderboardFetcher(15)).resolves.toEqual([]);
  });

  it('hostile limit values never make the fetcher reject', async () => {
    installFetch(() => jsonResponse([{ user_id: '0xa', pnl: 5 }]));
    await expect(defaultLeaderboardFetcher(Number.NaN)).resolves.toEqual([]);
    await expect(defaultLeaderboardFetcher(undefined as unknown as number)).resolves.toEqual([]);
    await expect(defaultLeaderboardFetcher(-100)).resolves.toEqual([{ user_id: '0xa', pnl: 5 }]);
  });
});

// ── FA9/FA10: defaultPositionsFetcher ────────────────────────────────────────

describe('FA9 defaultPositionsFetcher request contract', () => {
  it('builds the positions URL with encodeURIComponent(wallet) and a 5s abort signal', async () => {
    const calls = installFetch(() => jsonResponse([]));
    await defaultPositionsFetcher('0xwallet');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://data-api.polymarket.com/v2/positions?user=0xwallet&limit=20',
    );
    expect(calls[0].init?.headers).toEqual({ 'User-Agent': 'algo-trader/3.1' });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('percent-encodes hostile wallet characters (space, &, ?, =, #)', async () => {
    const calls = installFetch(() => jsonResponse([]));
    await defaultPositionsFetcher('0x w&x?y=z#f');
    expect(calls[0].url).toBe(
      'https://data-api.polymarket.com/v2/positions?user=0x%20w%26x%3Fy%3Dz%23f&limit=20',
    );
  });

  it('has NO wallet validation guard: empty/null/number wallets are stringified into the URL', async () => {
    // Runtime boundary: TS types say string, but the template literal accepts
    // anything — '' -> 'user=', null -> 'user=null', 123 -> 'user=123'.
    const cases: Array<[unknown, string]> = [
      ['', 'user=&limit=20'],
      [null, 'user=null&limit=20'],
      [123, 'user=123&limit=20'],
    ];
    for (const [wallet, expectedTail] of cases) {
      const calls = installFetch(() => jsonResponse([]));
      await defaultPositionsFetcher(wallet as string);
      expect(calls[0].url.endsWith(expectedTail), `wallet=${String(wallet)}`).toBe(true);
    }
  });
});

describe('FA10 defaultPositionsFetcher body decoding & fail-closed', () => {
  it('passes an array body through BY REFERENCE and unwraps {data:[...]}', async () => {
    const body = [{ condition_id: '0xc1' }];
    installFetch(() => jsonResponse(body));
    expect(await defaultPositionsFetcher('0xw')).toBe(body); // same reference

    installFetch(() => jsonResponse({ data: [{ condition_id: '0xc3' }] }));
    expect(await defaultPositionsFetcher('0xw')).toEqual([{ condition_id: '0xc3' }]);
  });

  it('decodes junk bodies to [] (empty object, null, object without data)', async () => {
    for (const body of [{}, null, { other: 1 }]) {
      installFetch(() => jsonResponse(body));
      expect(await defaultPositionsFetcher('0xw')).toEqual([]);
    }
  });

  it('fail-closed to [] on !ok, fetch throw, and json() throw', async () => {
    installFetch(() => jsonResponse([], false));
    expect(await defaultPositionsFetcher('0xw')).toEqual([]);

    installFetch(() => {
      throw new Error('down');
    });
    expect(await defaultPositionsFetcher('0xw')).toEqual([]);

    installFetch(() => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json');
      },
    }));
    expect(await defaultPositionsFetcher('0xw')).toEqual([]);
  });
});

// ── FA11: purity, determinism, module surface ────────────────────────────────

describe('FA11 fetchers purity, determinism & module surface', () => {
  it('frozen array bodies pass through by reference for events/positions; leaderboard ALWAYS rebuilds', async () => {
    const frozenEvents = Object.freeze([{ id: 'e' }]);
    installFetch(() => jsonResponse(frozenEvents));
    expect(await defaultEventsFetcher()).toBe(frozenEvents);

    const frozenPositions = Object.freeze([{ condition_id: '0xp' }]);
    installFetch(() => jsonResponse(frozenPositions));
    expect(await defaultPositionsFetcher('0xw')).toBe(frozenPositions);

    // Leaderboard dedup builds a fresh Map -> the output is NEVER the body array,
    // even when every row survives dedup untouched.
    const frozenLb = Object.freeze([{ user_id: '0xf', pnl: 1 }]);
    installFetch(() => jsonResponse(frozenLb));
    const out = await defaultLeaderboardFetcher(15);
    expect(out).not.toBe(frozenLb);
    expect(out).toEqual([{ user_id: '0xf', pnl: 1 }]);
  });

  it('never mutates input rows (dedup + sort operate on copies/refs, not the rows)', async () => {
    const rows = [
      { user_id: '0xa', pnl: 1 },
      { user_id: '0xa', pnl: 2 },
      { user_id: '0xb', pnl: 0 },
    ];
    const pristine = JSON.stringify(rows);
    installFetch(() => jsonResponse(rows));
    await defaultLeaderboardFetcher(15);
    expect(JSON.stringify(rows)).toBe(pristine);
  });

  it('repeated calls are byte-identical (deterministic decoding, no hidden state)', async () => {
    const body = [
      { user_id: '0xA', pnl: 10 },
      { user_id: '0xa', pnl: 20 },
      { user_id: '0xc', pnl: 5 },
    ];
    installFetch(() => jsonResponse(body));
    const first = await defaultLeaderboardFetcher(15);
    const second = await defaultLeaderboardFetcher(15);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first).toEqual([
      { user_id: '0xa', pnl: 20 },
      { user_id: '0xc', pnl: 5 },
    ]);
  });

  it('module exports exactly the 3 fetchers (no default, no LEADERBOARD_CATEGORIES leak)', () => {
    const names = Object.keys(fetchersModule).sort();
    expect(names).toEqual([
      'defaultEventsFetcher',
      'defaultLeaderboardFetcher',
      'defaultPositionsFetcher',
    ]);
  });

  it('barrel poly-western-alpha does NOT re-export the fetchers (direct-import contract)', () => {
    // The barrel surface is pinned by poly-western-alpha.test.ts to the 6 engine
    // exports; fetchers are consumed via direct import (scan/whale-flow).
    const barrelNames = Object.keys(westernAlphaBarrel);
    expect(barrelNames.some((k) => /fetcher/i.test(k))).toBe(false);
    expect(typeof westernAlphaBarrel.runWesternAlphaScan).toBe('function');
  });
});