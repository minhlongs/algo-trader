import { describe, it, expect } from 'vitest';

/**
 * Fleet canary OTA tests (recommendation #5).
 * Verifies computeCanaryRollout:
 *   - deterministic hash sharding by node_id + version
 *   - tiers: canary1pct (1%), canary10pct (10%), full (100%)
 *   - shouldRollout = bucket < threshold
 */

describe('fleet canary OTA rollout', () => {
  const { computeCanaryRollout } = require('../../scripts/polykit-metal/fleet-ota-updater.mjs');

  it('canary1pct tier rolls out to ~1% of nodes', () => {
    const results = [];
    for (let i = 0; i < 1000; i++) {
      const r = computeCanaryRollout({ nodeId: `node-${i}`, version: '2.0.0', targetTier: 'canary1pct' });
      results.push(r.shouldRollout);
    }
    const pct = (results.filter(Boolean).length / 1000) * 100;
    expect(pct).toBeGreaterThanOrEqual(0);
    expect(pct).toBeLessThanOrEqual(2);
  });

  it('canary10pct tier rolls out to ~10% of nodes', () => {
    const results = [];
    for (let i = 0; i < 1000; i++) {
      const r = computeCanaryRollout({ nodeId: `node-${i}`, version: '2.0.0', targetTier: 'canary10pct' });
      results.push(r.shouldRollout);
    }
    const pct = (results.filter(Boolean).length / 1000) * 100;
    expect(pct).toBeGreaterThanOrEqual(8);
    expect(pct).toBeLessThanOrEqual(12);
  });

  it('full tier rolls out to all nodes', () => {
    for (let i = 0; i < 1000; i++) {
      const r = computeCanaryRollout({ nodeId: `node-${i}`, version: '2.0.0', targetTier: 'full' });
      expect(r.shouldRollout).toBe(true);
      expect(r.rolloutPercent).toBe(100);
    }
  });

  it('is deterministic per node+version', () => {
    const r1 = computeCanaryRollout({ nodeId: 'node-42', version: '2.0.0', targetTier: 'canary10pct' });
    const r2 = computeCanaryRollout({ nodeId: 'node-42', version: '2.0.0', targetTier: 'canary10pct' });
    expect(r1.bucket).toBe(r2.bucket);
    expect(r1.shouldRollout).toBe(r2.shouldRollout);
  });

  it('different versions give different buckets', () => {
    const r1 = computeCanaryRollout({ nodeId: 'node-42', version: '1.0.0', targetTier: 'canary10pct' });
    const r2 = computeCanaryRollout({ nodeId: 'node-42', version: '2.0.0', targetTier: 'canary10pct' });
    expect(r1.bucket).not.toBe(r2.bucket);
  });

  it('bucket is always 0..99', () => {
    for (let i = 0; i < 500; i++) {
      const r = computeCanaryRollout({ nodeId: `node-${i}`, version: '2.0.0', targetTier: 'full' });
      expect(r.bucket).toBeGreaterThanOrEqual(0);
      expect(r.bucket).toBeLessThan(100);
    }
  });
});
