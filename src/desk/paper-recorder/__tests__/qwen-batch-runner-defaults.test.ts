/**
 * EVERGREEN-TEST-QWEN-BATCH-RUNNER-DEFAULTS
 *
 * Deterministic unit coverage for the resolved-config companion
 * `qwen-batch-runner-defaults.ts` (resolveDefaults + DEFAULT_LLM_* constants).
 * The module is pure (no DB, no network), so these tests never touch the live
 * `data/paper-trades.db` or frozen OOS fixtures. Env vars are saved/restored
 * around every test so precedence assertions are deterministic regardless of
 * the host shell environment.
 *
 * Coverage:
 *   - hard-default snapshot for every resolved field
 *   - opts precedence over env vars and hard defaults (incl. falsy 0/false)
 *   - LLM_QWEN_* env precedence over LLM_PRIMARY_* and hard defaults
 *   - LLM_PRIMARY_* fallback when LLM_QWEN_* is unset
 *   - empty-string env values are NOT treated as unset (?? semantics)
 *   - now defaults to Date.now() (bounded, not frozen)
 *   - exported DEFAULT_LLM_URL / DEFAULT_LLM_MODEL constants
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  resolveDefaults,
  DEFAULT_LLM_URL,
  DEFAULT_LLM_MODEL,
} from '../qwen-batch-runner-defaults';
import type { QwenBatchOptions } from '../qwen-batch-runner-types';

const ENV_KEYS = [
  'LLM_QWEN_URL',
  'LLM_PRIMARY_URL',
  'LLM_QWEN_MODEL',
  'LLM_PRIMARY_MODEL',
] as const;

describe('resolveDefaults (defaults companion)', () => {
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
  });

  it('returns hard defaults when no opts and no env are set', () => {
    const d = resolveDefaults({});
    expect(d).toEqual({
      llmUrl: DEFAULT_LLM_URL,
      llmModel: DEFAULT_LLM_MODEL,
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
      now: expect.any(Number),
    });
  });

  it('opts override hard defaults for every scalar field', () => {
    const opts: QwenBatchOptions = {
      maxMarkets: 3,
      deepK: 2,
      minVolume24h: 100,
      minLiquidity: 50,
      maxSpread: 0.01,
      minEdge: 0.02,
      minConfidence: 0.9,
      maxDaysToExpiry: 7,
      maxOpenPositions: 1,
      bankrollUsd: 500,
      maxTradeUsd: 25,
      minTradeUsd: 5,
      source: 'custom-src',
      strategy: 'custom-strategy',
      dryRun: true,
      enableNews: false,
      now: 1_700_000_000_000,
    };
    const d = resolveDefaults(opts);
    expect(d.maxMarkets).toBe(3);
    expect(d.deepK).toBe(2);
    expect(d.minVolume24h).toBe(100);
    expect(d.minLiquidity).toBe(50);
    expect(d.maxSpread).toBe(0.01);
    expect(d.minEdge).toBe(0.02);
    expect(d.minConfidence).toBe(0.9);
    expect(d.maxDaysToExpiry).toBe(7);
    expect(d.maxOpenPositions).toBe(1);
    expect(d.bankrollUsd).toBe(500);
    expect(d.maxTradeUsd).toBe(25);
    expect(d.minTradeUsd).toBe(5);
    expect(d.source).toBe('custom-src');
    expect(d.strategy).toBe('custom-strategy');
    expect(d.dryRun).toBe(true);
    expect(d.enableNews).toBe(false);
    expect(d.now).toBe(1_700_000_000_000);
  });

  it('preserves falsy-but-defined opts values (?? not ||)', () => {
    const d = resolveDefaults({
      maxMarkets: 0,
      deepK: 0,
      minEdge: 0,
      dryRun: false,
      enableNews: true,
    });
    expect(d.maxMarkets).toBe(0);
    expect(d.deepK).toBe(0);
    expect(d.minEdge).toBe(0);
    expect(d.dryRun).toBe(false);
    expect(d.enableNews).toBe(true);
  });

  it('LLM_QWEN_URL env overrides hard default', () => {
    process.env['LLM_QWEN_URL'] = 'http://qwen-env:8088/v1';
    const d = resolveDefaults({});
    expect(d.llmUrl).toBe('http://qwen-env:8088/v1');
  });

  it('LLM_QWEN_URL env is overridden by explicit opts.llmUrl', () => {
    process.env['LLM_QWEN_URL'] = 'http://qwen-env:8088/v1';
    const d = resolveDefaults({ llmUrl: 'http://opts:9000/v1' });
    expect(d.llmUrl).toBe('http://opts:9000/v1');
  });

  it('LLM_PRIMARY_URL is used only when LLM_QWEN_URL is unset', () => {
    process.env['LLM_PRIMARY_URL'] = 'http://primary:8088/v1';
    expect(resolveDefaults({}).llmUrl).toBe('http://primary:8088/v1');
    process.env['LLM_QWEN_URL'] = 'http://qwen:8088/v1';
    expect(resolveDefaults({}).llmUrl).toBe('http://qwen:8088/v1');
  });

  it('LLM_QWEN_MODEL env overrides hard default model', () => {
    process.env['LLM_QWEN_MODEL'] = 'Env-Model-7B';
    expect(resolveDefaults({}).llmModel).toBe('Env-Model-7B');
  });

  it('LLM_PRIMARY_MODEL is used only when LLM_QWEN_MODEL is unset', () => {
    process.env['LLM_PRIMARY_MODEL'] = 'Primary-Model-7B';
    expect(resolveDefaults({}).llmModel).toBe('Primary-Model-7B');
    process.env['LLM_QWEN_MODEL'] = 'Qwen-Model-7B';
    expect(resolveDefaults({}).llmModel).toBe('Qwen-Model-7B');
  });

  it('explicit opts.llmModel overrides env vars', () => {
    process.env['LLM_QWEN_MODEL'] = 'Env-Model-7B';
    process.env['LLM_PRIMARY_MODEL'] = 'Primary-Model-7B';
    expect(resolveDefaults({ llmModel: 'Opts-Model-7B' }).llmModel).toBe(
      'Opts-Model-7B',
    );
  });

  it('empty-string env values are treated as set (?? semantics, not ||)', () => {
    process.env['LLM_QWEN_URL'] = '';
    expect(resolveDefaults({}).llmUrl).toBe('');
    process.env['LLM_QWEN_MODEL'] = '';
    expect(resolveDefaults({}).llmModel).toBe('');
  });

  it('now defaults to Date.now() within a bounded window', () => {
    const before = Date.now();
    const d = resolveDefaults({});
    const after = Date.now();
    expect(d.now).toBeGreaterThanOrEqual(before);
    expect(d.now).toBeLessThanOrEqual(after);
  });

  it('exports the documented hard-default LLM constants', () => {
    expect(DEFAULT_LLM_URL).toBe('http://127.0.0.1:8088/v1');
    expect(DEFAULT_LLM_MODEL).toBe('Qwen4-35B-A3B');
    // constants must match resolveDefaults output for an empty opts/env state
    const d = resolveDefaults({});
    expect(d.llmUrl).toBe(DEFAULT_LLM_URL);
    expect(d.llmModel).toBe(DEFAULT_LLM_MODEL);
  });

  it('resolveDefaults is a pure function of inputs (no mutation of opts)', () => {
    const opts: QwenBatchOptions = { maxMarkets: 5 };
    const frozen = Object.freeze({ ...opts });
    resolveDefaults(frozen);
    expect(frozen).toEqual({ maxMarkets: 5 });
  });
});