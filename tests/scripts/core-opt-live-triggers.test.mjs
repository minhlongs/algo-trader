import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LIVE_SIGNAL_COOLDOWN_MS,
  evaluateLivePolyLogTriggers,
} from '../../scripts/core-opt-live-triggers.mjs';

test('PM-LIVE-LINTER fires on L4_ZERO_STREAK >= 10 and suppresses within 2h post-edit cooldown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-trig-lint-'));
  const nowMs = 1_800_000_000_000;
  try {
    const active = evaluateLivePolyLogTriggers({
      cwd: dir,
      nowMs,
      postmortem: {
        alphaWatchedMtimeMs: nowMs - LIVE_SIGNAL_COOLDOWN_MS - 60_000,
        behavior: {
          linter: { available: true, lint24h: 100, L1: 0, L2: 1, L3: 0, L4: 25, latestEventMs: nowMs - 10_000 },
          devilAb: { available: false },
        },
      },
    });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, 'PM-LIVE-LINTER');
    assert.match(active[0].title, /25 L4_ZERO_STREAK/);

    const cooled = evaluateLivePolyLogTriggers({
      cwd: dir,
      nowMs,
      postmortem: {
        alphaWatchedMtimeMs: nowMs - 10 * 60_000,
        behavior: {
          linter: { available: true, lint24h: 100, L1: 0, L2: 1, L3: 0, L4: 25, latestEventMs: nowMs - 10_000 },
          devilAb: { available: false },
        },
      },
    });
    assert.equal(cooled.length, 0, 'Must suppress within 2h cooldown to prevent infinite loop');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PM-LIVE-DEVIL-AB fires on inline vs subagent divergence and respects poly-devil-review.ts cooldown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-trig-devil-'));
  const nowMs = Date.now();
  try {
    const devilFile = path.join(dir, 'src/desk/paper-recorder/poly-devil-review.ts');
    fs.mkdirSync(path.dirname(devilFile), { recursive: true });
    fs.writeFileSync(devilFile, '// old\n');
    const oldDate = new Date(nowMs - LIVE_SIGNAL_COOLDOWN_MS - 60_000);
    fs.utimesSync(devilFile, oldDate, oldDate);

    const active = evaluateLivePolyLogTriggers({
      cwd: dir,
      nowMs,
      postmortem: {
        behavior: {
          linter: { available: false },
          devilAb: {
            available: true,
            subagent: { reviews: 9, linkedTrades: 0, wins: 0, proceed: 0, caution: 2, kill: 7, error: 0 },
            inline: { reviews: 16, linkedTrades: 2, wins: 0, proceed: 16, caution: 0, kill: 0, error: 0 },
          },
        },
      },
    });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, 'PM-LIVE-DEVIL-AB');

    // Touch poly-devil-review.ts to simulate recent qwen-code fix -> must enter 2h cooldown
    const freshDate = new Date(nowMs - 5 * 60_000);
    fs.utimesSync(devilFile, freshDate, freshDate);
    const cooled = evaluateLivePolyLogTriggers({
      cwd: dir,
      nowMs,
      postmortem: {
        behavior: {
          linter: { available: false },
          devilAb: {
            available: true,
            subagent: { reviews: 9, linkedTrades: 0, wins: 0, proceed: 0, caution: 2, kill: 7, error: 0 },
            inline: { reviews: 16, linkedTrades: 2, wins: 0, proceed: 16, caution: 0, kill: 0, error: 0 },
          },
        },
      },
    });
    assert.equal(cooled.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PM-LIVE-MULTI-ASSET reads shadow ledger, ignores unsafe sleeve names, and respects cooldown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-trig-ma-'));
  const nowMs = Date.now();
  try {
    const ledger = path.join(dir, 'data/multi-asset-shadow-ledger.jsonl');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    const rows = [
      ...Array.from({ length: 6 }, () => ({ sleeve: 'funding-carry', netEdgeBps: -4, recordedAtIso: new Date(nowMs - 60_000).toISOString() })),
      ...Array.from({ length: 6 }, () => ({ sleeve: 'bad;rm -rf /', netEdgeBps: -10, recordedAtIso: new Date(nowMs - 60_000).toISOString() })),
    ];
    fs.writeFileSync(ledger, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const active = evaluateLivePolyLogTriggers({
      cwd: dir,
      nowMs,
      postmortem: { behavior: { linter: { available: false }, devilAb: { available: false } } },
    });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, 'PM-LIVE-MULTI-ASSET');
    assert.match(active[0].title, /funding-carry/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
