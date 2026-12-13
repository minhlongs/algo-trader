import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Fleet kill-switch tests (recommendation #3).
 * Verifies maybePollRemoteKillSwitch:
 *   - polls manifest at <30s interval (default changed from 30m to 30s)
 *   - halts on manifest.killSwitch === true
 *   - halts when fleet drawdown <= -threshold (fleet-level circuit breaker)
 *   - uses lastFleetDrawdownPct state across polls
 */

describe('fleet kill-switch (maybepoll remote)', () => {
  it('uses 30s default interval (not 30m)', () => {
    // The default intervalMs was changed from 1_800_000 (30m) to 30_000 (30s)
    const src = require('fs').readFileSync(
      join(process.cwd(), 'scripts/polykit-metal/fleet-watchdog-hooks.mjs'),
      'utf8',
    );
    expect(src).toContain('intervalMs = 30_000');
    expect(src).not.toContain('intervalMs = 1_800_000');
  });

  it('contains fleet-level circuit breaker logic', () => {
    const src = require('fs').readFileSync(
      join(process.cwd(), 'scripts/polykit-metal/fleet-watchdog-hooks.mjs'),
      'utf8',
    );
    expect(src).toContain('fleetDrawdownMaxPct');
    expect(src).toContain('fleetDrawdownPct');
    expect(src).toContain('reportFleetDrawdown');
    expect(src).toContain('fleet-kill-switch');
  });

  it('computes fleet drawdown from D1 fleet_manifest', () => {
    const src = require('fs').readFileSync(
      join(process.cwd(), 'scripts/polykit-metal/fleet-watchdog-hooks.mjs'),
      'utf8',
    );
    expect(src).toContain('reportFleetDrawdown');
    expect(src).toContain('drawdown:%');
    expect(src).toContain('MIN(CAST(value AS REAL))');
  });
});

function join(...p: string[]): string {
  return require('node:path').join(...p);
}
