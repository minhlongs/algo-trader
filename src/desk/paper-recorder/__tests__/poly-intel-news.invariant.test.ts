/**
 * poly-intel-news.invariant.test.ts — Invariant & Property Tests for the
 * News Velocity fetcher (poly-intel-news.ts).
 *
 * EVERGREEN-INVARIANT-POLY-INTEL-NEWS: Hunt implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-intel-news.ts, line refs pre-docblock):
 *  I1  Query gate & normalization (L19-20, L27): empty / whitespace-only query
 *      (incl. tabs, NBSP, BOM, LS/PS) → null WITHOUT calling newsFn. Otherwise
 *      `\s+`→single-space + trim, and newsFn is called EXACTLY ONCE with the
 *      normalized query and `{ maxItems: 20 }`.
 *  I2  `when:` token preservation (L26): regex `/\bwhen:\d+[hdmy]\b/i` is
 *      case-insensitive with units h/d/m/y. A matching token is preserved
 *      verbatim; otherwise ` when:1d` is appended. `\b` is ASCII-word-based:
 *      adjacency to [a-zA-Z0-9_] blocks the match (token appended), while ALL
 *      non-ASCII-word chars (punctuation, emoji, CJK, Cyrillic, combining
 *      marks, PUA, Hangul syllables/Jamo) form boundaries (token preserved).
 *      A space between `:` and digits breaks the match → appended.
 *  I3  Window counting (L21-23, L32-38): lower bounds are INCLUSIVE
 *      (`ts >= dayAgo`, `ts >= sixHoursAgo`); there is NO upper bound — future
 *      pubDates count in BOTH windows. Unparseable / empty / absent pubDate →
 *      fail-open: count24h += 1, count6h += 0. nowMs = NaN / Infinity →
 *      valid dates count 0 (comparisons false) but fail-open items STILL count;
 *      negative nowMs works; nowMs = 0 is honored via `??` (not `||`).
 *  I4  Title selection (L39-41): first 2 items with a non-empty TRIMMED title,
 *      REGARDLESS of pubDate (old items contribute); whitespace-only titles are
 *      skipped (item still counted). Order is normalize (`\s+`→space, trim)
 *      THEN slice(0, 100) — UTF-16 units, so a 99-ASCII + emoji title orphans
 *      the high surrogate. No dedup. Title validation is LAZY: once 2 titles
 *      are collected, later items' titles are never touched (missing title
 *      beyond the cap does not throw).
 *  I5  Capped flag (L43): `items.length >= 20` — 19 → false, 20 → true, 21 → true.
 *  I6  Never-throws (L25, L44-46): newsFn throwing ANY value → null; returning
 *      a non-iterable (number/boolean/plain object/null/undefined) → null;
 *      array with a null entry → null; item with missing or numeric title →
 *      null (`.trim()` throws). A string return IS iterable but chars lack
 *      `.title` → null.
 *  I7  Shape & determinism (L43): result has EXACTLY 4 keys; count24h/count6h
 *      are non-negative integers; titles is an array of ≤ 2 strings;
 *      count6h ≤ count24h always (6h window ⊆ 24h window); opts object and
 *      input query are not mutated; same input → deep-equal output.
 *
 * Deterministic: `nowMs` is injected (no fake timers); `newsFn` is a stub
 * (no live HTTP). Consumer contract: poly-intel.ts `formatIntelLine` reads
 * `count6h`/`count24h`/`capped` — the shape locked by I7 is its guarantee.
 */

import { describe, it, expect, vi } from 'vitest';
import { fetchNewsVelocity } from '../poly-intel-news';
import type { NewsHeadline } from '../qwen-batch-runner-types';

/** Fixed clock: 2026-12-12T12:00:00Z. dayAgo = 2026-12-11T12:00Z, sixHoursAgo = 06:00Z. */
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const DAY_MS = 24 * 3600_000;
const SIX_H_MS = 6 * 3600_000;

/** Build a NewsHeadline with an RFC-2822 pubDate from an epoch-ms timestamp. */
const item = (tsMs: number, title = 'Headline'): NewsHeadline => ({
  title,
  pubDate: new Date(tsMs).toUTCString(),
  source: 'Wire',
});

/** Stub newsFn returning a fixed item list; records every call. */
const stubNews = (items: NewsHeadline[]) => {
  const calls: Array<{ query: string; opts: { maxItems?: number } }> = [];
  const fn = vi.fn(async (query: string, opts: { maxItems?: number }) => {
    calls.push({ query, opts });
    return items;
  });
  return { fn: fn as unknown as typeof import('../poly-desk-inspector').fetchCleanNewsDigest, calls };
};

/** Stub newsFn returning arbitrary garbage (cast through unknown — I6 probes). */
const garbageNews = (value: unknown) =>
  (async () => value) as unknown as typeof import('../poly-desk-inspector').fetchCleanNewsDigest;

describe('I1 query gate & normalization (L19-20, L27)', () => {
  it('returns null WITHOUT calling newsFn for empty / whitespace-only queries', async () => {
    for (const q of ['', ' ', '\t', '\n', '\r\n', ' \t\n ', ' ', ' ', '﻿', '　', ' ']) {
      const { fn, calls } = stubNews([]);
      const res = await fetchNewsVelocity(q, { nowMs: NOW, newsFn: fn });
      expect(res).toBeNull();
      expect(calls).toHaveLength(0);
    }
  });

  it('collapses ALL JS \\s whitespace (tabs, NBSP, BOM, LS/PS, VT, FF) to single spaces + trims', async () => {
    const cases: Array<[string, string]> = [
      ['  fed   rate  ', 'fed rate'],
      ['\tfed\nrate\r\n', 'fed rate'],
      ['fed rate rate', 'fed rate rate'], // NBSP + LS
      ['﻿fed﻿rate﻿', 'fed rate'], // BOM around words
      ['fedrate', 'fed rate'], // VT + FF
      [' fed ', 'fed'], // LS / PS
    ];
    for (const [input, expected] of cases) {
      const { fn, calls } = stubNews([]);
      await fetchNewsVelocity(input, { nowMs: NOW, newsFn: fn });
      expect(calls[0].query).toBe(`${expected} when:1d`);
    }
  });

  it('calls newsFn EXACTLY ONCE with { maxItems: 20 }', async () => {
    const { fn, calls } = stubNews([item(NOW - 1000)]);
    await fetchNewsVelocity('fed rate', { nowMs: NOW, newsFn: fn });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([{ query: 'fed rate when:1d', opts: { maxItems: 20 } }]);
  });
});

describe('I2 `when:` token preservation (L26)', () => {
  it('preserves a matching token verbatim for all units and cases', async () => {
    for (const tok of ['when:1h', 'when:2d', 'when:3m', 'when:4y', 'WHEN:5H', 'When:6D', 'when:10d']) {
      const { fn, calls } = stubNews([]);
      await fetchNewsVelocity(`q ${tok}`, { nowMs: NOW, newsFn: fn });
      expect(calls[0].query).toBe(`q ${tok}`);
    }
  });

  it('appends ` when:1d` when no token matches', async () => {
    const { fn, calls } = stubNews([]);
    await fetchNewsVelocity('fed rate', { nowMs: NOW, newsFn: fn });
    expect(calls[0].query).toBe('fed rate when:1d');
  });

  it('ASCII word adjacency blocks the match → token appended (\\b is [a-zA-Z0-9_])', async () => {
    for (const q of [
      'rewhen:1d', // letter before
      '_when:1d_', // underscore before/after
      '1when:1d1', // digit adjacency
      'when:1dx', // letter after digits
      'when:1dd', // double unit
      'when:-1d', // sign breaks \\d+
      'when:1', // no unit
      'when1d', // no colon
      'when:1d when:2x', // second token invalid but first valid → preserved
    ]) {
      const { fn, calls } = stubNews([]);
      await fetchNewsVelocity(q, { nowMs: NOW, newsFn: fn });
      const expected = q === 'when:1d when:2x' ? q : `${q} when:1d`;
      expect(calls[0].query).toBe(expected);
    }
  });

  it('non-ASCII-word chars form boundaries → token preserved (punctuation, emoji, CJK, Cyrillic, combining, PUA, Hangul)', async () => {
    for (const q of [
      '(when:1d)', // parens
      '"when:1d"', // quotes
      '🎉when:1d🎉', // emoji
      '中文when:1d中文', // CJK
      'Приветwhen:1dПривет', // Cyrillic
      'éwhen:1d́', // combining acute (U+0301) on both sides
      '﷼when:1d﷼', // Arabic ligature
      'when:1d', // Private Use Area U+E000
      '🀀when:1d🀀', // CJK ext
      '가when:1d나', // Hangul syllables
      'ᅀwhen:1dᅁ', // Hangul Jamo Ext-A
      'ힰwhen:1dힱ', // Hangul Jamo Ext-B
      '☈when:1d☈', // misc symbols
    ]) {
      const { fn, calls } = stubNews([]);
      await fetchNewsVelocity(q, { nowMs: NOW, newsFn: fn });
      expect(calls[0].query).toBe(q);
    }
  });

  it('space between colon and digits breaks the match → appended', async () => {
    const { fn, calls } = stubNews([]);
    await fetchNewsVelocity('fed when: 1d', { nowMs: NOW, newsFn: fn });
    expect(calls[0].query).toBe('fed when: 1d when:1d');
  });
});

describe('I3 window counting (L21-23, L32-38)', () => {
  it('counts items inside each window; boundaries are INCLUSIVE', async () => {
    // exactly dayAgo → 24h yes, 6h no; exactly sixHoursAgo → both; +1ms inside → both; -1ms outside → neither
    const atDayAgo = await fetchNewsVelocity('q', { nowMs: NOW, newsFn: stubNews([item(NOW - DAY_MS)]).fn });
    expect(atDayAgo).toMatchObject({ count24h: 1, count6h: 0 });
    const atSixH = await fetchNewsVelocity('q', { nowMs: NOW, newsFn: stubNews([item(NOW - SIX_H_MS)]).fn });
    expect(atSixH).toMatchObject({ count24h: 1, count6h: 1 });
    const justInside = await fetchNewsVelocity('q', { nowMs: NOW, newsFn: stubNews([item(NOW - DAY_MS + 1)]).fn });
    expect(justInside).toMatchObject({ count24h: 1, count6h: 0 });
    const justOutside = await fetchNewsVelocity('q', { nowMs: NOW, newsFn: stubNews([item(NOW - DAY_MS - 1)]).fn });
    expect(justOutside).toMatchObject({ count24h: 0, count6h: 0 });
  });

  it('has NO upper bound — future pubDates count in BOTH windows', async () => {
    const future = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([item(NOW + 10 * DAY_MS), item(NOW + 1)]).fn,
    });
    expect(future).toMatchObject({ count24h: 2, count6h: 2 });
  });

  it('fail-open: unparseable / empty / absent pubDate → count24h += 1, count6h += 0', async () => {
    const bad = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([
        { title: 'A', pubDate: 'garbage', source: 'S' },
        { title: 'B', pubDate: '', source: 'S' },
        { title: 'C', pubDate: undefined as unknown as string, source: 'S' },
        item(NOW - 3600_000), // valid, 1h ago → inside BOTH windows
      ]).fn,
    });
    expect(bad).toMatchObject({ count24h: 4, count6h: 1 });
  });

  it('nowMs = NaN / Infinity → valid dates count 0, but fail-open items STILL count', async () => {
    for (const nowMs of [NaN, Infinity]) {
      const valid = await fetchNewsVelocity('q', { nowMs, newsFn: stubNews([item(NOW - 1000)]).fn });
      expect(valid).toMatchObject({ count24h: 0, count6h: 0 });
      const invalid = await fetchNewsVelocity('q', { nowMs, newsFn: stubNews([{ title: 'A', pubDate: 'x', source: 'S' }]).fn });
      expect(invalid).toMatchObject({ count24h: 1, count6h: 0 });
    }
  });

  it('negative nowMs works (pre-epoch clock)', async () => {
    const res = await fetchNewsVelocity('q', {
      nowMs: -1e12,
      newsFn: stubNews([item(-1e12 - 1000)]).fn,
    });
    expect(res).toMatchObject({ count24h: 1, count6h: 1 });
  });

  it('nowMs = 0 is honored via ?? (NOT ||): pre-epoch items count relative to epoch', async () => {
    // `opts.nowMs ?? Date.now()` — 0 is not nullish, so the real clock must NOT
    // take over. A `||` regression would silently rebase to Date.now() and drop
    // both counts to 0.
    const res = await fetchNewsVelocity('q', {
      nowMs: 0,
      newsFn: stubNews([item(-1000), item(-DAY_MS - 1)]).fn,
    });
    expect(res).toMatchObject({ count24h: 1, count6h: 1 });
  });
});

describe('I4 title selection (L39-41)', () => {
  it('takes the FIRST 2 non-empty trimmed titles regardless of pubDate (old items contribute)', async () => {
    const res = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([
        item(NOW - 48 * DAY_MS, 'Old headline'), // outside 24h window
        item(NOW - 3 * SIX_H_MS, 'Fresh'),
        item(NOW - 1000, 'Newest'),
      ]).fn,
    });
    expect(res?.titles).toEqual(['Old headline', 'Fresh']);
  });

  it('skips whitespace-only titles but still counts the items', async () => {
    const res = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([
        item(NOW - 1000, '   '),
        item(NOW - 1000, '\t\n'),
        item(NOW - 1000, 'Real'),
      ]).fn,
    });
    expect(res).toMatchObject({ count24h: 3, titles: ['Real'] });
  });

  it('normalizes whitespace THEN slices to 100 UTF-16 units (may orphan a high surrogate)', async () => {
    const res = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([item(NOW, `  ${'a'.repeat(99)}🎉  `)]).fn,
    });
    const t = res?.titles[0] ?? '';
    expect(t.length).toBe(100);
    expect(t.charCodeAt(99)).toBe(0xd83c); // orphaned high surrogate of 🎉
    // normalization first: internal runs collapse before the slice
    const res2 = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([item(NOW, 'a'.repeat(60) + '   ' + 'b'.repeat(60))]).fn,
    });
    expect(res2?.titles[0]).toBe('a'.repeat(60) + ' ' + 'b'.repeat(39));
  });

  it('does NOT dedup identical titles', async () => {
    const res = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([item(NOW, 'Same'), item(NOW, 'Same')]).fn,
    });
    expect(res?.titles).toEqual(['Same', 'Same']);
  });

  it('title validation is LAZY — items beyond the 2-title cap are never touched', async () => {
    // 3rd item has NO title property; because titles.length === 2 already,
    // `item.title.trim()` is never evaluated for it → no throw.
    const res = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([
        item(NOW, 'A'),
        item(NOW, 'B'),
        { pubDate: 'x', source: 'S' } as unknown as NewsHeadline,
      ]).fn,
    });
    expect(res).toMatchObject({ count24h: 3, count6h: 2, titles: ['A', 'B'] });
  });
});

describe('I5 capped flag (L43)', () => {
  it('capped === (items.length >= 20): 19 → false, 20 → true, 21 → true', async () => {
    for (const [len, expected] of [[19, false], [20, true], [21, true]] as const) {
      const res = await fetchNewsVelocity('q', {
        nowMs: NOW,
        newsFn: stubNews(Array.from({ length: len }, (_, i) => item(NOW, `h${i}`))).fn,
      });
      expect(res?.capped).toBe(expected);
    }
  });
});

describe('I6 never-throws (L25, L44-46)', () => {
  it('newsFn throwing ANY value → null', async () => {
    for (const thrown of [new Error('rss'), 'boom', 42, null, undefined, { code: 'X' }]) {
      const fn = (async () => {
        throw thrown;
      }) as unknown as typeof import('../poly-desk-inspector').fetchCleanNewsDigest;
      expect(await fetchNewsVelocity('q', { nowMs: NOW, newsFn: fn })).toBeNull();
    }
  });

  it('non-iterable return values → null', async () => {
    for (const value of [null, undefined, 42, 0, true, false, {}, { length: 5 }]) {
      expect(await fetchNewsVelocity('q', { nowMs: NOW, newsFn: garbageNews(value) })).toBeNull();
    }
  });

  it('array with a null entry → null (property access throws)', async () => {
    expect(await fetchNewsVelocity('q', { nowMs: NOW, newsFn: garbageNews([null]) })).toBeNull();
  });

  it('item with missing or numeric title → null while titles < 2', async () => {
    expect(
      await fetchNewsVelocity('q', { nowMs: NOW, newsFn: garbageNews([{ pubDate: 'x', source: 'S' }]) }),
    ).toBeNull();
    expect(
      await fetchNewsVelocity('q', { nowMs: NOW, newsFn: garbageNews([{ title: 42, pubDate: 'x', source: 'S' }]) }),
    ).toBeNull();
  });

  it('string return IS iterable but chars lack .title → null', async () => {
    expect(await fetchNewsVelocity('q', { nowMs: NOW, newsFn: garbageNews('abc') })).toBeNull();
  });
});

describe('I7 shape & determinism (L43)', () => {
  it('result has EXACTLY 4 keys with well-typed values', async () => {
    const res = await fetchNewsVelocity('q', {
      nowMs: NOW,
      newsFn: stubNews([item(NOW - 1000), item(NOW - 7 * SIX_H_MS), item(NOW - 30 * DAY_MS)]).fn,
    });
    expect(res).not.toBeNull();
    expect(Object.keys(res!).sort()).toEqual(['capped', 'count24h', 'count6h', 'titles']);
    expect(Number.isInteger(res!.count24h)).toBe(true);
    expect(Number.isInteger(res!.count6h)).toBe(true);
    expect(res!.count24h).toBeGreaterThanOrEqual(0);
    expect(res!.count6h).toBeGreaterThanOrEqual(0);
    expect(typeof res!.capped).toBe('boolean');
    expect(Array.isArray(res!.titles)).toBe(true);
    expect(res!.titles.length).toBeLessThanOrEqual(2);
    for (const t of res!.titles) expect(typeof t).toBe('string');
  });

  it('count6h <= count24h for every adversarial mix (6h window ⊆ 24h window)', async () => {
    const mixes: NewsHeadline[][] = [
      [item(NOW - 1000), item(NOW - 7 * SIX_H_MS), item(NOW - 30 * DAY_MS)],
      [{ title: 'A', pubDate: 'x', source: 'S' }, item(NOW + DAY_MS)],
      [item(NOW - SIX_H_MS), item(NOW - DAY_MS), item(NOW - DAY_MS - 1)],
      [],
    ];
    for (const nowMs of [NOW, NaN, -1e12]) {
      for (const items of mixes) {
        const res = await fetchNewsVelocity('q', { nowMs, newsFn: stubNews(items).fn });
        expect(res!.count6h).toBeLessThanOrEqual(res!.count24h);
      }
    }
  });

  it('does not mutate the opts object or the input query', async () => {
    const query = '  fed   rate  ';
    const opts = { nowMs: NOW, newsFn: stubNews([]).fn };
    const optsSnapshot = { ...opts };
    await fetchNewsVelocity(query, opts);
    expect(query).toBe('  fed   rate  ');
    expect(opts.nowMs).toBe(optsSnapshot.nowMs);
    expect(opts.newsFn).toBe(optsSnapshot.newsFn);
  });

  it('same input → deep-equal output (deterministic, no clock/randomness leak)', async () => {
    const items = [item(NOW - 1000, 'A'), item(NOW - 7 * SIX_H_MS, 'B'), item(NOW - 30 * DAY_MS, 'C')];
    const run = () => fetchNewsVelocity('fed rate', { nowMs: NOW, newsFn: stubNews(items).fn });
    expect(await run()).toEqual(await run());
  });
});