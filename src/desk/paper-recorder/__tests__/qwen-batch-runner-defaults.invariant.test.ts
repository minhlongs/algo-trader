/**
 * EVERGREEN-INVARIANT-QWEN-BATCH-RUNNER-DEFAULTS
 *
 * Invariant / counterexample lock for the resolved-config companion
 * `qwen-batch-runner-defaults.ts` (resolveDefaults + DEFAULT_LLM_* constants).
 * The module is pure (no DB, no network) — these tests never touch the live
 * `data/paper-trades.db` or frozen OOS fixtures. Env vars are saved/restored
 * around EVERY test so precedence assertions are deterministic regardless of
 * the host shell environment.
 *
 * The baseline suite (qwen-batch-runner-defaults.test.ts) covers the happy
 * precedence paths. THIS suite locks the IMPLICIT invariants the baseline
 * leaves open — the ones a future refactor could silently break:
 *
 *  DF1  Shape: output has EXACTLY 19 keys in a FIXED insertion order
 *       (llmUrl, llmModel, maxMarkets, deepK, minVolume24h, minLiquidity,
 *       maxSpread, minEdge, minConfidence, maxDaysToExpiry, maxOpenPositions,
 *       bankrollUsd, maxTradeUsd, minTradeUsd, source, strategy, dryRun,
 *       enableNews, now); a FRESH plain object per call (not a shared
 *       singleton, not frozen); mutating one result never leaks into the next.
 *  DF2  Hard defaults: exact 19-value snapshot; llmUrl/llmModel are
 *       REFERENCE-IDENTICAL (toBe) to the exported constants when env is empty.
 *  DF3  NO validation / clamping / coercion: `??`-only merge — every defined
 *       value passes through by IDENTITY (toBe): 0, -0 (Object.is), NaN,
 *       Infinity, negatives, huge numbers, strings-via-cast, objects-via-
 *       reference. Downstream consumers receive UNVALIDATED config.
 *  DF4  Nullish fallthrough ASYMMETRY: explicit `undefined` and runtime
 *       `null` fall through to env/default, but `''` is PRESERVED (opts.llmUrl
 *       '' beats a set LLM_QWEN_URL env).
 *  DF5  Env precedence chain: opts > LLM_QWEN_URL > LLM_PRIMARY_URL >
 *       DEFAULT_LLM_URL (same shape for MODEL); env is read LAZILY AT CALL
 *       TIME — mutating env between two calls changes the second result.
 *  DF6  Empty-string env values are treated as SET (?? semantics, not ||) for
 *       both keys; unrelated env vars (e.g. bare LLM_URL) are IGNORED.
 *  DF7  now: Date.now() AT CALL TIME — exact equality under fake timers;
 *       opts.now passthrough includes falsy 0 and NaN (no sanitization).
 *  DF8  No leakage: opts fetcher callbacks (marketFetcher, newsFetcher,
 *       triageRunner, llmCalibrator, resolutionFetcher) and unknown extra keys
 *       NEVER appear in the output — exactly 19 keys, zero function values.
 *  DF9  Purity: deep-frozen opts neither throws nor mutates; same inputs →
 *       byte-identical JSON; result object is mutable and isolated per call.
 *  DF10 Export contract: module exports EXACTLY [resolveDefaults,
 *       DEFAULT_LLM_URL, DEFAULT_LLM_MODEL] (no default); barrel
 *       qwen-batch-runner re-exports all three REFERENCE-IDENTICAL; constants
 *       are the exact documented strings.
 *
 * Counterexample strategy: every invariant is paired with a value a mutant
 * would break — `||` instead of `??` (DF3/DF4/DF7), clamping/validation
 * (DF3), import-time env snapshotting OR opts-identity memoization (DF5d
 * reuses ONE opts object across three env states), spread-through of unknown
 * opts keys (DF8), singleton result (DF1/DF9).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  resolveDefaults,
  DEFAULT_LLM_URL,
  DEFAULT_LLM_MODEL,
} from '../qwen-batch-runner-defaults';
import * as defaultsModule from '../qwen-batch-runner-defaults';
import * as barrel from '../qwen-batch-runner';
import type { QwenBatchOptions } from '../qwen-batch-runner-types';

const ENV_KEYS = [
  'LLM_QWEN_URL',
  'LLM_PRIMARY_URL',
  'LLM_QWEN_MODEL',
  'LLM_PRIMARY_MODEL',
  // DF6: plausible-but-UNRELATED env vars that must be ignored.
  'LLM_URL',
  'LLM_MODEL',
] as const;

/** Fixed wall-clock for fake-timer `now` assertions. */
const NOW = new Date('2026-12-14T00:00:00Z').getTime();

/** The EXACT 19-key insertion order of the resolved object (DF1). */
const EXACT_KEY_ORDER = [
  'llmUrl',
  'llmModel',
  'maxMarkets',
  'deepK',
  'minVolume24h',
  'minLiquidity',
  'maxSpread',
  'minEdge',
  'minConfidence',
  'maxDaysToExpiry',
  'maxOpenPositions',
  'bankrollUsd',
  'maxTradeUsd',
  'minTradeUsd',
  'source',
  'strategy',
  'dryRun',
  'enableNews',
  'now',
] as const;

describe('resolveDefaults (defaults companion) — invariants DF1-DF10', () => {
  let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.useRealTimers();
  });

  // ─── DF1: exact shape, fixed key order, fresh object per call ────────────

  it('DF1a: output has EXACTLY 19 keys in the FIXED insertion order', () => {
    const d = resolveDefaults({});
    expect(Object.keys(d)).toEqual([...EXACT_KEY_ORDER]);
  });

  it('DF1b: key order is INDEPENDENT of opts key order (literal-defined)', () => {
    // opts built with keys in reverse order — output order must not follow.
    const opts: QwenBatchOptions = { now: 1, enableNews: false, dryRun: true };
    const d = resolveDefaults(opts);
    expect(Object.keys(d)).toEqual([...EXACT_KEY_ORDER]);
  });

  it('DF1c: result is a FRESH plain object per call; mutation never leaks', () => {
    const a = resolveDefaults({});
    const b = resolveDefaults({});
    expect(a).not.toBe(b); // no shared singleton
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    a.maxMarkets = 99_999; // mutate result A
    expect(b.maxMarkets).toBe(24); // B untouched
    expect(resolveDefaults({}).maxMarkets).toBe(24); // next call untouched
  });

  // ─── DF2: hard-default snapshot + constant reference identity ────────────

  it('DF2a: exact 19-value hard-default snapshot under fake clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(resolveDefaults({})).toEqual({
      llmUrl: 'http://127.0.0.1:8088/v1',
      llmModel: 'Qwen4-35B-A3B',
      maxMarkets: 24,
      deepK: 8,
      minVolume24h: 10_000,
      minLiquidity: 5_000,
      maxSpread: 0.04,
      minEdge: 0.055,
      minConfidence: 0.65,
      maxDaysToExpiry: 45,
      maxOpenPositions: 20,
      bankrollUsd: 1_000,
      maxTradeUsd: 50,
      minTradeUsd: 10,
      source: 'qwen',
      strategy: 'qwen-calibration-v1',
      dryRun: false,
      enableNews: true,
      now: NOW,
    });
  });

  it('DF2b: llmUrl/llmModel are REFERENCE-IDENTICAL to the exported constants', () => {
    const d = resolveDefaults({});
    expect(d.llmUrl).toBe(DEFAULT_LLM_URL); // toBe, not toEqual — same reference
    expect(d.llmModel).toBe(DEFAULT_LLM_MODEL);
  });

  it('DF2c: exported constants are the exact documented strings', () => {
    expect(DEFAULT_LLM_URL).toBe('http://127.0.0.1:8088/v1');
    expect(DEFAULT_LLM_MODEL).toBe('Qwen4-35B-A3B');
  });

  // ─── DF3: NO validation / clamping / coercion — identity passthrough ─────

  it('DF3a: falsy-but-defined opts values survive (?? not ||)', () => {
    const d = resolveDefaults({
      maxMarkets: 0,
      deepK: 0,
      minEdge: 0,
      maxSpread: 0,
      minTradeUsd: 0,
      dryRun: false,
      enableNews: false,
      source: '',
      strategy: '',
    });
    expect(d.maxMarkets).toBe(0);
    expect(d.deepK).toBe(0);
    expect(d.minEdge).toBe(0);
    expect(d.maxSpread).toBe(0); // no minimum-spread clamp
    expect(d.minTradeUsd).toBe(0);
    expect(d.dryRun).toBe(false);
    expect(d.enableNews).toBe(false);
    expect(d.source).toBe(''); // empty string source PRESERVED
    expect(d.strategy).toBe('');
  });

  it('DF3b: -0 survives as -0 (Object.is — no normalization)', () => {
    const d = resolveDefaults({ maxMarkets: -0 });
    expect(Object.is(d.maxMarkets, -0)).toBe(true);
  });

  it('DF3c: NaN passes through UNSANITIZED (no isFinite guard)', () => {
    const d = resolveDefaults({ minEdge: NaN, minConfidence: NaN, now: NaN });
    expect(Number.isNaN(d.minEdge)).toBe(true);
    expect(Number.isNaN(d.minConfidence)).toBe(true);
    expect(Number.isNaN(d.now)).toBe(true); // opts.now NaN NOT replaced by Date.now()
  });

  it('DF3d: Infinity / negatives / huge values are NOT clamped', () => {
    const d = resolveDefaults({
      maxMarkets: -5,
      deepK: 1e9,
      bankrollUsd: Infinity,
      maxTradeUsd: -1,
      maxDaysToExpiry: 1e308 * 10, // Infinity via overflow
      minConfidence: 1.5, // above the [0,1] band — no clamp
      maxSpread: -0.01,
    });
    expect(d.maxMarkets).toBe(-5);
    expect(d.deepK).toBe(1e9);
    expect(d.bankrollUsd).toBe(Infinity);
    expect(d.maxTradeUsd).toBe(-1);
    expect(d.maxDaysToExpiry).toBe(Infinity);
    expect(d.minConfidence).toBe(1.5);
    expect(d.maxSpread).toBe(-0.01);
  });

  it('DF3e: runtime type violations pass through by IDENTITY (no coercion)', () => {
    // A JS caller (not typechecked) could pass wrong types; resolveDefaults
    // must NOT coerce — values arrive downstream verbatim.
    const objVal = { weird: true };
    const d = resolveDefaults({
      maxMarkets: '5' as unknown as number,
      minLiquidity: objVal as unknown as number,
      bankrollUsd: null as unknown as number,
    });
    expect(d.maxMarkets).toBe('5'); // string kept, NOT Number('5')
    expect(d.minLiquidity).toBe(objVal); // same reference
    // null IS nullish → falls through to the hard default (DF4 asymmetry).
    expect(d.bankrollUsd).toBe(1_000);
  });

  // ─── DF4: nullish fallthrough asymmetry (undefined/null vs '') ───────────

  it('DF4a: explicit undefined fields fall through to defaults/env', () => {
    process.env['LLM_QWEN_URL'] = 'http://env:8088/v1';
    const d = resolveDefaults({
      maxMarkets: undefined,
      deepK: undefined,
      llmUrl: undefined,
      source: undefined,
      dryRun: undefined,
    });
    expect(d.maxMarkets).toBe(24);
    expect(d.deepK).toBe(8);
    expect(d.llmUrl).toBe('http://env:8088/v1'); // env, not default
    expect(d.source).toBe('qwen');
    expect(d.dryRun).toBe(false);
  });

  it('DF4b: runtime null falls through (nullish) — ASYMMETRIC with ""', () => {
    const d = resolveDefaults({
      llmUrl: null as unknown as string,
      llmModel: null as unknown as string,
      maxMarkets: null as unknown as number,
      source: null as unknown as string,
    });
    expect(d.llmUrl).toBe(DEFAULT_LLM_URL); // null → default
    expect(d.llmModel).toBe(DEFAULT_LLM_MODEL);
    expect(d.maxMarkets).toBe(24);
    expect(d.source).toBe('qwen');
    // Contrast: '' is DEFINED and preserved (DF4c).
    const d2 = resolveDefaults({ source: '' });
    expect(d2.source).toBe('');
  });

  it('DF4c: opts.llmUrl "" BEATS a set LLM_QWEN_URL env (?? not ||)', () => {
    process.env['LLM_QWEN_URL'] = 'http://env:8088/v1';
    process.env['LLM_QWEN_MODEL'] = 'Env-Model';
    const d = resolveDefaults({ llmUrl: '', llmModel: '' });
    expect(d.llmUrl).toBe(''); // empty string wins over env
    expect(d.llmModel).toBe('');
  });

  // ─── DF5: env precedence chain + LAZY call-time reads ────────────────────

  it('DF5a: full chain — opts wins over BOTH env vars', () => {
    process.env['LLM_QWEN_URL'] = 'http://qwen:8088/v1';
    process.env['LLM_PRIMARY_URL'] = 'http://primary:8088/v1';
    process.env['LLM_QWEN_MODEL'] = 'Qwen-Model';
    process.env['LLM_PRIMARY_MODEL'] = 'Primary-Model';
    const d = resolveDefaults({
      llmUrl: 'http://opts:8088/v1',
      llmModel: 'Opts-Model',
    });
    expect(d.llmUrl).toBe('http://opts:8088/v1');
    expect(d.llmModel).toBe('Opts-Model');
  });

  it('DF5b: LLM_QWEN_* beats LLM_PRIMARY_* when both set', () => {
    process.env['LLM_QWEN_URL'] = 'http://qwen:8088/v1';
    process.env['LLM_PRIMARY_URL'] = 'http://primary:8088/v1';
    process.env['LLM_QWEN_MODEL'] = 'Qwen-Model';
    process.env['LLM_PRIMARY_MODEL'] = 'Primary-Model';
    const d = resolveDefaults({});
    expect(d.llmUrl).toBe('http://qwen:8088/v1');
    expect(d.llmModel).toBe('Qwen-Model');
  });

  it('DF5c: LLM_PRIMARY_* used only when LLM_QWEN_* unset (both keys)', () => {
    process.env['LLM_PRIMARY_URL'] = 'http://primary:8088/v1';
    process.env['LLM_PRIMARY_MODEL'] = 'Primary-Model';
    const d = resolveDefaults({});
    expect(d.llmUrl).toBe('http://primary:8088/v1');
    expect(d.llmModel).toBe('Primary-Model');
    // Now set the QWEN keys — PRIMARY must be shadowed.
    process.env['LLM_QWEN_URL'] = 'http://qwen:8088/v1';
    process.env['LLM_QWEN_MODEL'] = 'Qwen-Model';
    const d2 = resolveDefaults({});
    expect(d2.llmUrl).toBe('http://qwen:8088/v1');
    expect(d2.llmModel).toBe('Qwen-Model');
  });

  it('DF5d: env is read LAZILY AT CALL TIME (not import-time snapshot)', () => {
    // A module that captured env at import — or memoized on opts IDENTITY
    // (e.g. a WeakMap cache added for perf) — would return the SAME value
    // across all three calls. Reusing ONE opts object kills both mutants:
    // the memo cache hits on calls 2-3 and would return the stale first
    // result. The real implementation re-reads env on every call.
    const sharedOpts: QwenBatchOptions = {};
    process.env['LLM_QWEN_URL'] = 'http://first:8088/v1';
    const d1 = resolveDefaults(sharedOpts);
    expect(d1.llmUrl).toBe('http://first:8088/v1');
    process.env['LLM_QWEN_URL'] = 'http://second:8088/v1';
    const d2 = resolveDefaults(sharedOpts);
    expect(d2.llmUrl).toBe('http://second:8088/v1');
    delete process.env['LLM_QWEN_URL'];
    const d3 = resolveDefaults(sharedOpts);
    expect(d3.llmUrl).toBe(DEFAULT_LLM_URL); // back to default
  });

  // ─── DF6: empty-string env is SET; unrelated env IGNORED ─────────────────

  it('DF6a: empty-string env values are treated as SET (?? semantics)', () => {
    process.env['LLM_QWEN_URL'] = '';
    process.env['LLM_PRIMARY_URL'] = 'http://primary:8088/v1';
    // '' is defined → wins over LLM_PRIMARY_URL and the hard default.
    expect(resolveDefaults({}).llmUrl).toBe('');
    process.env['LLM_QWEN_MODEL'] = '';
    process.env['LLM_PRIMARY_MODEL'] = 'Primary-Model';
    expect(resolveDefaults({}).llmModel).toBe('');
  });

  it('DF6b: unrelated env vars (bare LLM_URL / LLM_MODEL) are IGNORED', () => {
    process.env['LLM_URL'] = 'http://unrelated:8088/v1';
    process.env['LLM_MODEL'] = 'Unrelated-Model';
    const d = resolveDefaults({});
    expect(d.llmUrl).toBe(DEFAULT_LLM_URL);
    expect(d.llmModel).toBe(DEFAULT_LLM_MODEL);
  });

  // ─── DF7: now semantics — call-time Date.now(), verbatim passthrough ─────

  it('DF7a: now === Date.now() EXACTLY at call time under fake timers', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(resolveDefaults({}).now).toBe(NOW);
    vi.setSystemTime(NOW + 5_000);
    expect(resolveDefaults({}).now).toBe(NOW + 5_000); // re-read per call
  });

  it('DF7b: opts.now = 0 is PRESERVED (falsy, not nullish)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(resolveDefaults({ now: 0 }).now).toBe(0);
  });

  it('DF7c: opts.now = NaN is PRESERVED (no isFinite sanitization)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const d = resolveDefaults({ now: NaN });
    expect(Number.isNaN(d.now)).toBe(true);
  });

  // ─── DF8: fetchers / unknown keys NEVER leak into the output ─────────────

  it('DF8a: opts fetcher callbacks + unknown extra keys are DROPPED', () => {
    const opts = {
      maxMarkets: 3,
      marketFetcher: async () => [],
      newsFetcher: async () => [],
      triageRunner: async (markets: unknown[]) => markets,
      llmCalibrator: async () => null,
      resolutionFetcher: async () => null,
      topK: 7, // MarketRadarOptions extension — not a defaults field
      someUnknownKey: 'leak-me',
    } as unknown as QwenBatchOptions;
    const d = resolveDefaults(opts);
    expect(Object.keys(d)).toEqual([...EXACT_KEY_ORDER]); // exactly 19
    expect(d.maxMarkets).toBe(3);
    expect('topK' in d).toBe(false);
    expect('someUnknownKey' in d).toBe(false);
    expect('marketFetcher' in d).toBe(false);
    expect('newsFetcher' in d).toBe(false);
    expect('triageRunner' in d).toBe(false);
    expect('llmCalibrator' in d).toBe(false);
    expect('resolutionFetcher' in d).toBe(false);
  });

  it('DF8b: output contains ZERO function values (pure config only)', () => {
    const d = resolveDefaults({});
    for (const value of Object.values(d)) {
      expect(typeof value).not.toBe('function');
    }
  });

  // ─── DF9: purity — frozen inputs, deterministic outputs ──────────────────

  it('DF9a: deep-frozen opts neither throws nor mutates', () => {
    const frozen = Object.freeze({
      maxMarkets: 5,
      deepK: Object.freeze(2),
      now: NOW,
    });
    const d = resolveDefaults(frozen);
    expect(d.maxMarkets).toBe(5);
    expect(d.deepK).toBe(2);
    expect(frozen.maxMarkets).toBe(5); // unchanged
    expect(Object.isFrozen(frozen)).toBe(true);
  });

  it('DF9b: same inputs → byte-identical JSON (deterministic)', () => {
    const opts: QwenBatchOptions = { now: 1_700_000_000_000, maxMarkets: 4 };
    const j1 = JSON.stringify(resolveDefaults(opts));
    const j2 = JSON.stringify(resolveDefaults(opts));
    expect(j1).toBe(j2);
  });

  it('DF9c: result object is NOT frozen (mutable, but isolated per call)', () => {
    const d = resolveDefaults({});
    expect(Object.isFrozen(d)).toBe(false);
    d.source = 'mutated';
    d.maxMarkets = -1;
    const d2 = resolveDefaults({});
    expect(d2.source).toBe('qwen');
    expect(d2.maxMarkets).toBe(24);
  });

  // ─── DF10: export contract ────────────────────────────────────────────────

  it('DF10a: module exports EXACTLY [resolveDefaults, DEFAULT_LLM_URL, DEFAULT_LLM_MODEL] (no default)', () => {
    expect(Object.keys(defaultsModule).sort()).toEqual([
      'DEFAULT_LLM_MODEL',
      'DEFAULT_LLM_URL',
      'resolveDefaults',
    ]);
    expect((defaultsModule as Record<string, unknown>)['default']).toBeUndefined();
  });

  it('DF10b: barrel re-exports all three REFERENCE-IDENTICAL', () => {
    expect(barrel.resolveDefaults).toBe(defaultsModule.resolveDefaults);
    expect(barrel.DEFAULT_LLM_URL).toBe(DEFAULT_LLM_URL);
    expect(barrel.DEFAULT_LLM_MODEL).toBe(DEFAULT_LLM_MODEL);
  });
});