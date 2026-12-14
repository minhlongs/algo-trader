/**
 * poly-weather-oracle-fetchers.invariant.test.ts — Invariant & Property Tests for the
 * network fetchers of the Weather / METAR oracle (poly-weather-oracle-fetchers.ts).
 *
 * EVERGREEN-INVARIANT-POLY-WEATHER-ORACLE-FETCHERS: Hunt implicit invariants &
 * counterexamples. Complements the happy-path / barrel-identity coverage in
 * poly-weather-oracle.test.ts; this file locks the boundary conditions, fail-closed
 * behavior, normalization rules and result-shape invariants of the three fetchers:
 *   defaultWeatherEventsFetcher, fetchMetarBatchChunked, fetchRawOpenMeteoSeries.
 *
 * Locks down (code loci in poly-weather-oracle-fetchers.ts):
 *
 *  defaultWeatherEventsFetcher (Gamma public-search):
 *   FE1  HTTP non-ok → THROWS `Gamma weather search failed: HTTP <status>` (fail-closed;
 *        never silently returns [] on a transport/HTTP error — the scan must not treat a
 *        500 as "no weather markets").
 *   FE2  active gate is STRICT `=== true`: active undefined / false / 1 / 'true' are all
 *        EXCLUDED; only the boolean true passes.
 *   FE3  closed gate is LENIENT `!== true`: closed false / undefined / missing are all
 *        INCLUDED; only the boolean true is EXCLUDED.
 *   FE4  missing / nullish `events` key → `[]` (nullish coalescing, no throw).
 *   FE5  purity: filter returns the SAME object references and does not mutate the input.
 *
 *  fetchMetarBatchChunked (aviationweather.gov chunked METAR):
 *   FE6  empty / all-blank icaos → empty Map with ZERO fetch calls (early return before
 *        any network I/O). (All-duplicate-of-a-REAL icao normalizes to one station → 1
 *        fetch; that is FE7, not FE6.)
 *   FE7  normalization: trim + uppercase + dedup — [' kphx ','KPHX',''] collapses to a
 *        single 'KPHX' (one chunk, one fetch).
 *   FE8  chunk boundary at METAR_BATCH_CHUNK_SIZE === 6: 7 stations → 2 fetch calls with
 *        chunk sizes 6 and 1; the URL `ids=` carries the comma-joined encoded set.
 *   FE9  HTTP non-ok OR status 204 → that chunk is silently skipped (no throw) and its
 *        stations are absent; sibling chunks are still processed.
 *   FE10 empty / whitespace body → skip; non-array JSON (object, or rows that are not
 *        objects) → skip gracefully without throwing.
 *   FE11 SPECI rejection: metarType 'SPECI' (case/space normalized) excluded; a rawOb
 *        starting with 'SPECI' (after trimStart+uppercase) excluded even when metarType
 *        is absent (defaults to 'METAR').
 *   FE12 null-vs-0: temp 0 is a VALID reading (kept, never dropped); temp null / '' →
 *        row skipped (parseStrictFiniteNumber rejects non-finite; the real-NaN branch is
 *        locked in FE21/FE22 since JSON serializes NaN → null).
 *   FE13 required-field gate: empty icaoId, or null lat/lon/obsTime/temp → row skipped.
 *   FE14 chunk failure isolation: a chunk whose fetch rejects does NOT abort sibling
 *        chunks (Promise.all + per-chunk try/catch); the healthy chunk's readings survive.
 *   FE15 accumulation & keying: multiple rows sharing an icaoId accumulate into one list;
 *        the map is keyed by the ROW's normalized icaoId (not the request token).
 *   FE16 purity: the input icaos array is not mutated (no in-place trim/sort).
 *
 *  fetchRawOpenMeteoSeries (Open-Meteo multi-model series):
 *   FE17 HTTP non-ok → null (fail-closed, never throws).
 *   FE18 fetch rejects / throws → null (caught).
 *   FE19 empty dailyDates OR missing daily → null.
 *   FE20 unit mapping: 'F' → URL temperature_unit=fahrenheit; 'C' → celsius; the returned
 *        `unit` echoes the INPUT verbatim (never normalized/repaired).
 *   FE21 dailyModelMaxes non-finite → NaN sentinel (`?? Number.NaN`), preserving array
 *        length/position (null/NaN/±Inf → NaN; finite kept).
 *   FE22 hourlyModelTemps non-finite → null (parseStrictFiniteNumber kept as null),
 *        preserving length — ASYMMETRIC vs the daily NaN sentinel.
 *   FE23 missing model array → `[]` per model, preserving the 3-model structure
 *        (dailyModelMaxes.length === 3, hourlyModelTemps.length === 3).
 *   FE24 timezone: non-empty trimmed string used verbatim; empty / whitespace / non-string
 *        → 'UTC'.
 *   FE25 utcOffsetSeconds: parseStrictFiniteNumber ?? 0 — null / NaN / missing → 0; a
 *        finite number is echoed verbatim.
 *   FE26 lat/lon are rendered with toFixed(4) in the URL; ragged daily/hourly model rows
 *        are mapped 1:1 with their source array length.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  defaultWeatherEventsFetcher,
  fetchMetarBatchChunked,
  fetchRawOpenMeteoSeries,
} from '../poly-weather-oracle-fetchers';
import type {
  MetarStationReading,
  WeatherGammaEvent,
  WeatherHourlyForecastSeries,
} from '../poly-weather-oracle-types';

/** Minimal Response stub: ok/status/text/json driven by the test. */
function stubResp(init: {
  ok?: boolean;
  status?: number;
  text?: string;
  json?: unknown;
}): Response {
  const ok = init.ok ?? true;
  const status = init.status ?? (ok ? 200 : 500);
  return {
    ok,
    status,
    text: async () => init.text ?? '',
    json: async () => init.json ?? {},
  } as unknown as Response;
}

/** A fetch stub that records every URL it was called with and replays queued responses. */
function recordingFetch(responses: Array<Response | (() => Promise<Response>)>) {
  const urls: string[] = [];
  let i = 0;
  const impl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
    urls.push(String(url));
    const next = responses[i++];
    if (next === undefined) throw new Error(`unexpected fetch #${i} for ${String(url)}`);
    return typeof next === 'function' ? await next() : next;
  });
  return { impl: impl as unknown as typeof fetch, urls };
}

// ---------------------------------------------------------------------------
// defaultWeatherEventsFetcher (FE1–FE5)
// ---------------------------------------------------------------------------
describe('defaultWeatherEventsFetcher — fail-closed HTTP + strict/lenient gates (FE1–FE5)', () => {
  it('FE1: throws on a non-ok HTTP response (never silently returns [])', async () => {
    const { impl } = recordingFetch([stubResp({ ok: false, status: 503 })]);
    await expect(defaultWeatherEventsFetcher(impl)).rejects.toThrow(
      'Gamma weather search failed: HTTP 503',
    );
  });

  it('FE2: active gate is STRICT === true (undefined/false/1/"true" all excluded)', async () => {
    const events = [
      { id: 'a', active: true },
      { id: 'b', active: false },
      { id: 'c' }, // active undefined
      { id: 'd', active: 1 as unknown as boolean },
      { id: 'e', active: 'true' as unknown as boolean },
    ];
    const { impl } = recordingFetch([stubResp({ json: { events } })]);
    const out = await defaultWeatherEventsFetcher(impl);
    expect(out.map((e) => e.id)).toEqual(['a']);
  });

  it('FE3: closed gate is LENIENT !== true (false/undefined/missing/truthy-non-true included; true excluded)', async () => {
    const events = [
      { id: 'a', active: true, closed: false },
      { id: 'b', active: true }, // closed undefined
      { id: 'c', active: true, closed: true }, // excluded — the ONLY boolean true
      { id: 'd', active: true, closed: undefined },
      { id: 'e', active: true, closed: 1 as unknown as boolean }, // truthy non-true → INCLUDED (pins `!== true`, not `!closed`)
    ];
    const { impl } = recordingFetch([stubResp({ json: { events } })]);
    const out = await defaultWeatherEventsFetcher(impl);
    expect(out.map((e) => e.id)).toEqual(['a', 'b', 'd', 'e']);
  });

  it('FE4: missing / nullish events key → [] (no throw)', async () => {
    const { impl: empty } = recordingFetch([stubResp({ json: {} })]);
    expect(await defaultWeatherEventsFetcher(empty)).toEqual([]);
    const { impl: nullish } = recordingFetch([stubResp({ json: { events: null } })]);
    expect(await defaultWeatherEventsFetcher(nullish)).toEqual([]);
  });

  it('FE5: purity — returns the SAME object references; input array unmutated', async () => {
    const a: WeatherGammaEvent = { id: 'a', active: true, closed: false };
    const b: WeatherGammaEvent = { id: 'b', active: true, closed: true };
    const events = [a, b];
    const { impl } = recordingFetch([stubResp({ json: { events } })]);
    const out = await defaultWeatherEventsFetcher(impl);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(a); // identity preserved, not a clone
    expect(events).toHaveLength(2); // input not mutated
    expect(events[1]).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// fetchMetarBatchChunked (FE6–FE16)
// ---------------------------------------------------------------------------
describe('fetchMetarBatchChunked — normalization, chunking & fail-closed rows (FE6–FE16)', () => {
  it('FE6: empty / all-blank icaos → empty Map with ZERO fetch calls (early return)', async () => {
    // The `unique.length === 0` early return fires only when EVERY icao is blank/empty.
    // (All-duplicate-of-a-REAL icao normalizes to one station → 1 fetch; that is FE7.)
    for (const input of [[], ['   ', ''], ['', '  ', '']]) {
      const { impl, urls } = recordingFetch([]);
      const map = await fetchMetarBatchChunked(input, impl);
      expect(map.size).toBe(0);
      expect(urls).toHaveLength(0); // no network I/O at all
    }
  });

  it('FE7: trim + uppercase + dedup collapses to one station / one fetch', async () => {
    const row = { icaoId: 'KPHX', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 10 };
    const { impl, urls } = recordingFetch([stubResp({ text: JSON.stringify([row]) })]);
    const map = await fetchMetarBatchChunked([' kphx ', 'KPHX', ''], impl);
    expect(urls).toHaveLength(1);
    expect(map.get('KPHX')).toHaveLength(1);
    expect(urls[0]).toContain('ids=KPHX');
  });

  it('FE8: chunk boundary at 6 — 7 stations → 2 fetches (sizes 6 and 1)', async () => {
    const icaos = ['KAAA', 'KBBB', 'KCCC', 'KDDD', 'KEEE', 'KFFF', 'KGGG'];
    const { impl, urls } = recordingFetch([stubResp({ text: '[]' }), stubResp({ text: '[]' })]);
    await fetchMetarBatchChunked(icaos, impl);
    expect(urls).toHaveLength(2);
    const firstIds = decodeURIComponent(new URL(urls[0]!).searchParams.get('ids') ?? '');
    const secondIds = decodeURIComponent(new URL(urls[1]!).searchParams.get('ids') ?? '');
    expect(firstIds.split(',')).toHaveLength(6);
    expect(secondIds.split(',')).toHaveLength(1);
    expect(secondIds).toBe('KGGG');
  });

  it('FE9: HTTP non-ok → chunk silently skipped (no throw); siblings survive', async () => {
    const good = { icaoId: 'KPHX', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 10 };
    // 7 stations → chunk0 = first 6 (HTTP 500), chunk1 = KGGG (returns a good row).
    const { impl } = recordingFetch([
      stubResp({ ok: false, status: 500 }),
      stubResp({ text: JSON.stringify([{ ...good, icaoId: 'KGGG' }]) }),
    ]);
    const map = await fetchMetarBatchChunked(
      ['KAAA', 'KBBB', 'KCCC', 'KDDD', 'KEEE', 'KFFF', 'KGGG'],
      impl,
    );
    expect(map.has('KAAA')).toBe(false); // non-ok chunk produced nothing
    expect(map.get('KGGG')).toHaveLength(1); // sibling chunk still processed
  });

  it('FE9: HTTP 204 with a NON-EMPTY body is still skipped (pins the status===204 disjunct)', async () => {
    // Real Response.ok is status∈[200,300), so a real 204 has ok===true. The module's
    // `|| resp.status === 204` disjunct must skip the chunk EVEN THOUGH ok is true; the
    // `!text` guard (fetchers.ts:67) would NOT catch a non-empty body, so without the
    // disjunct the row would accumulate. This bites independently of the !ok path.
    const row = { icaoId: 'KPHX', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 10 };
    const { impl } = recordingFetch([stubResp({ ok: true, status: 204, text: JSON.stringify([row]) })]);
    const map = await fetchMetarBatchChunked(['KPHX'], impl);
    expect(map.size).toBe(0); // 204 disjunct skipped despite ok===true + non-empty body
  });

  it('FE10: empty body / non-array JSON / non-object rows → skip gracefully', async () => {
    const emptyBody = recordingFetch([stubResp({ text: '   ' })]);
    expect((await fetchMetarBatchChunked(['KPHX'], emptyBody.impl)).size).toBe(0);

    const objectBody = recordingFetch([stubResp({ text: JSON.stringify({ not: 'array' }) })]);
    expect((await fetchMetarBatchChunked(['KPHX'], objectBody.impl)).size).toBe(0);

    const junkRows = recordingFetch([
      stubResp({ text: JSON.stringify([null, 42, 'str', { icaoId: 'KPHX' }]) }),
    ]);
    // The only object row lacks lat/lon/obsTime/temp → required-field gate drops it (FE13).
    expect((await fetchMetarBatchChunked(['KPHX'], junkRows.impl)).size).toBe(0);
  });

  it('FE11: SPECI rejected via metarType AND via rawOb prefix (metarType defaults METAR)', async () => {
    const base = { icaoId: 'KPHX', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 10 };
    const rows = [
      { ...base, metarType: 'SPECI' }, // excluded by metarType
      { ...base, metarType: ' specI ' }, // normalized → SPECI, excluded
      { ...base, rawOb: '  SPECI KPHX 33400000' }, // excluded by rawOb prefix
      { ...base, metarType: 'METAR', rawOb: 'METAR KPHX 33400000' }, // kept
    ];
    const { impl } = recordingFetch([stubResp({ text: JSON.stringify(rows) })]);
    const map = await fetchMetarBatchChunked(['KPHX'], impl);
    expect(map.get('KPHX')).toHaveLength(1); // only the METAR row survives
    expect(map.get('KPHX')![0]!.metarType).toBe('METAR');
  });

  it('FE12: temp 0 is a VALID reading; null / "" temp → row skipped', async () => {
    const base = { icaoId: 'KPHX', lat: 33.4, lon: -112.0, obsTime: 1700000000 };
    // NOTE: rows travel through JSON.stringify, which serializes Number.NaN → null, so the
    // "NaN temp" case here is really a second null case. The non-finite-NaN branch of
    // parseStrictFiniteNumber is locked separately in FE21/FE22 (which inject real NaN via
    // stubResp({ json }) and bypass JSON serialization).
    const rows = [
      { ...base, temp: 0 }, // valid — must be KEPT (never coerced/dropped)
      { ...base, temp: null }, // skipped
      { ...base, temp: '' }, // skipped (blank string → null)
    ];
    const { impl } = recordingFetch([stubResp({ text: JSON.stringify(rows) })]);
    const map = await fetchMetarBatchChunked(['KPHX'], impl);
    const list = map.get('KPHX') ?? [];
    expect(list).toHaveLength(1);
    expect(list[0]!.tempC).toBe(0); // 0 preserved, not treated as missing
  });

  it('FE13: required-field gate — empty icaoId or null lat/lon/obsTime/temp drops the row', async () => {
    const rows = [
      { icaoId: '', lat: 33, lon: -112, obsTime: 1, temp: 5 }, // empty icaoId
      { icaoId: 'KPHX', lat: null, lon: -112, obsTime: 1, temp: 5 }, // null lat
      { icaoId: 'KPHX', lat: 33, lon: -112, obsTime: 1, temp: 5 }, // valid
    ];
    const { impl } = recordingFetch([stubResp({ text: JSON.stringify(rows) })]);
    const map = await fetchMetarBatchChunked(['KPHX'], impl);
    expect(map.get('KPHX')).toHaveLength(1);
    expect(map.has('')).toBe(false);
  });

  it('FE14: a rejecting chunk does NOT abort sibling chunks (failure isolation)', async () => {
    const good = { icaoId: 'KGGG', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 10 };
    const { impl } = recordingFetch([
      () => Promise.reject(new Error('network down')), // chunk0 rejects
      stubResp({ text: JSON.stringify([good]) }), // chunk1 healthy
    ]);
    const map = await fetchMetarBatchChunked(
      ['KAAA', 'KBBB', 'KCCC', 'KDDD', 'KEEE', 'KFFF', 'KGGG'],
      impl,
    );
    expect(map.get('KGGG')).toHaveLength(1); // healthy chunk survived the sibling failure
  });

  it('FE15: same-icao rows accumulate into one list; map keyed by the ROW icaoId', async () => {
    const rows = [
      { icaoId: 'kphx', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 10 },
      { icaoId: 'KPHX', lat: 33.4, lon: -112.0, obsTime: 1700003600, temp: 12 },
    ];
    const { impl } = recordingFetch([stubResp({ text: JSON.stringify(rows) })]);
    const map = await fetchMetarBatchChunked(['KPHX'], impl);
    expect(map.size).toBe(1);
    const list = map.get('KPHX') as MetarStationReading[];
    expect(list).toHaveLength(2);
    expect(list.map((r) => r.obsTimeSec)).toEqual([1700000000, 1700003600]);
    expect(list.every((r) => r.icaoId === 'KPHX')).toBe(true); // row icao normalized

    // Discriminate row-keying from request-keying: request KPHX, but the row reports KABC
    // → the map is keyed by the ROW's normalized icaoId (KABC); the request token is absent.
    const crossRow = { icaoId: 'kabc', lat: 33.4, lon: -112.0, obsTime: 1700000000, temp: 9 };
    const { impl: impl2 } = recordingFetch([stubResp({ text: JSON.stringify([crossRow]) })]);
    const map2 = await fetchMetarBatchChunked(['KPHX'], impl2);
    expect(map2.has('KPHX')).toBe(false); // NOT keyed by the request token
    expect(map2.has('KABC')).toBe(true); // keyed by the row's normalized icaoId
  });

  it('FE16: purity — the input icaos array is not mutated', async () => {
    const icaos = [' kphx ', 'KPHX'];
    const snapshot = [...icaos];
    const { impl } = recordingFetch([stubResp({ text: '[]' })]);
    await fetchMetarBatchChunked(icaos, impl);
    expect(icaos).toEqual(snapshot); // no in-place trim/sort/dedup
  });
});

// ---------------------------------------------------------------------------
// fetchRawOpenMeteoSeries (FE17–FE26)
// ---------------------------------------------------------------------------
describe('fetchRawOpenMeteoSeries — fail-closed nulls, sentinel asymmetry & shape (FE17–FE26)', () => {
  const fullPayload = {
    timezone: 'America/New_York',
    utc_offset_seconds: -5 * 3600,
    daily: {
      time: ['2026-12-12'],
      temperature_2m_max_gfs_seamless: [10],
      temperature_2m_max_ecmwf_ifs025: [11],
      temperature_2m_max_icon_seamless: [12],
    },
    hourly: {
      time: ['2026-12-12T12:00'],
      temperature_2m_gfs_seamless: [8],
      temperature_2m_ecmwf_ifs025: [9],
      temperature_2m_icon_seamless: [7],
    },
  };

  it('FE17: HTTP non-ok → null (fail-closed, never throws)', async () => {
    const { impl } = recordingFetch([stubResp({ ok: false, status: 500 })]);
    expect(await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', impl)).toBeNull();
  });

  it('FE18: fetch rejects / throws → null (caught)', async () => {
    const { impl } = recordingFetch([() => Promise.reject(new Error('boom'))]);
    expect(await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', impl)).toBeNull();
  });

  it('FE19: empty dailyDates OR missing daily → null', async () => {
    const emptyTime = recordingFetch([
      stubResp({ json: { daily: { time: [] }, hourly: { time: [] } } }),
    ]);
    expect(await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', emptyTime.impl)).toBeNull();

    const noDaily = recordingFetch([stubResp({ json: { hourly: { time: ['x'] } } })]);
    expect(await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', noDaily.impl)).toBeNull();
  });

  it('FE20: unit → URL mapping (F→fahrenheit, C→celsius); returned unit echoes input', async () => {
    const f = recordingFetch([stubResp({ json: fullPayload })]);
    const fOut = await fetchRawOpenMeteoSeries(33.4, -112.0, 'F', f.impl);
    expect(f.urls[0]).toContain('temperature_unit=fahrenheit');
    expect(fOut!.unit).toBe('F');

    const c = recordingFetch([stubResp({ json: fullPayload })]);
    const cOut = await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', c.impl);
    expect(c.urls[0]).toContain('temperature_unit=celsius');
    expect(cOut!.unit).toBe('C');
  });

  it('FE21: dailyModelMaxes non-finite → NaN sentinel, preserving array length/position', async () => {
    const payload = {
      ...fullPayload,
      daily: {
        ...fullPayload.daily,
        temperature_2m_max_gfs_seamless: [10, null, Number.NaN],
      },
    };
    const { impl } = recordingFetch([stubResp({ json: payload })]);
    const out = await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', impl);
    expect(out).not.toBeNull();
    // length preserved (3), null/NaN → NaN, finite kept — NOT dropped.
    expect(out!.dailyModelMaxes[0]).toEqual([10, Number.NaN, Number.NaN]);
    expect(out!.dailyModelMaxes[0]).toHaveLength(3);
  });

  it('FE22: hourlyModelTemps non-finite → null sentinel (ASYMMETRIC vs daily NaN)', async () => {
    const payload = {
      ...fullPayload,
      hourly: {
        ...fullPayload.hourly,
        temperature_2m_gfs_seamless: [8, null, Number.NaN],
      },
    };
    const { impl } = recordingFetch([stubResp({ json: payload })]);
    const out = await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', impl);
    expect(out).not.toBeNull();
    // null/NaN stay null (NOT NaN), length preserved.
    expect(out!.hourlyModelTemps[0]).toEqual([8, null, null]);
    expect(out!.hourlyModelTemps[0]).toHaveLength(3);
  });

  it('FE23: missing model array → [] per model, preserving the 3-model structure', async () => {
    const payload = {
      timezone: 'UTC',
      utc_offset_seconds: 0,
      daily: { time: ['2026-12-12'] }, // no model keys at all
      hourly: { time: ['2026-12-12T12:00'] },
    };
    const { impl } = recordingFetch([stubResp({ json: payload })]);
    const out = await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', impl);
    expect(out).not.toBeNull();
    expect(out!.dailyModelMaxes).toHaveLength(3);
    expect(out!.dailyModelMaxes).toEqual([[], [], []]);
    expect(out!.hourlyModelTemps).toEqual([[], [], []]);
  });

  it('FE24: timezone non-empty string verbatim; empty/whitespace/non-string → "UTC"', async () => {
    const named = recordingFetch([
      stubResp({ json: { ...fullPayload, timezone: '  Asia/Tokyo  ' } }),
    ]);
    expect((await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', named.impl))!.timezone).toBe('Asia/Tokyo');

    const blank = recordingFetch([stubResp({ json: { ...fullPayload, timezone: '   ' } })]);
    expect((await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', blank.impl))!.timezone).toBe('UTC');

    const nonString = recordingFetch([stubResp({ json: { ...fullPayload, timezone: 42 } })]);
    expect((await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', nonString.impl))!.timezone).toBe('UTC');
  });

  it('FE25: utcOffsetSeconds — finite echoed; null/NaN/missing → 0', async () => {
    const ok = recordingFetch([stubResp({ json: { ...fullPayload, utc_offset_seconds: 3600 } })]);
    expect((await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', ok.impl))!.utcOffsetSeconds).toBe(3600);

    const bad = recordingFetch([stubResp({ json: { ...fullPayload, utc_offset_seconds: null } })]);
    expect((await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', bad.impl))!.utcOffsetSeconds).toBe(0);

    const missing = recordingFetch([
      stubResp({ json: { daily: fullPayload.daily, hourly: fullPayload.hourly } }),
    ]);
    expect((await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', missing.impl))!.utcOffsetSeconds).toBe(0);
  });

  it('FE26: lat/lon rendered with toFixed(4); ragged model rows mapped 1:1 with source length', async () => {
    const payload = {
      ...fullPayload,
      daily: {
        time: ['2026-12-12', '2026-12-13'],
        // ragged: gfs has 2, ecmwf has 1, icon missing
        temperature_2m_max_gfs_seamless: [10, 11],
        temperature_2m_max_ecmwf_ifs025: [12],
      },
    };
    const { impl, urls } = recordingFetch([stubResp({ json: payload })]);
    const out = await fetchRawOpenMeteoSeries(33.45678, -112.01234, 'C', impl);
    expect(urls[0]).toContain('latitude=33.4568');
    expect(urls[0]).toContain('longitude=-112.0123');
    expect(out!.dailyModelMaxes[0]).toHaveLength(2); // gfs: 1:1 with source
    expect(out!.dailyModelMaxes[1]).toHaveLength(1); // ecmwf: 1:1
    expect(out!.dailyModelMaxes[2]).toHaveLength(0); // icon missing → []
  });

  it('FE26: result shape satisfies the WeatherHourlyForecastSeries contract', async () => {
    const { impl } = recordingFetch([stubResp({ json: fullPayload })]);
    const out = (await fetchRawOpenMeteoSeries(33.4, -112.0, 'C', impl)) as WeatherHourlyForecastSeries;
    expect(Array.isArray(out.dailyDates)).toBe(true);
    expect(Array.isArray(out.hourlyTimes)).toBe(true);
    expect(out.dailyModelMaxes).toHaveLength(3);
    expect(out.hourlyModelTemps).toHaveLength(3);
    expect(out.dailyDates).toEqual(['2026-12-12']);
    expect(out.hourlyTimes).toEqual(['2026-12-12T12:00']);
  });
});