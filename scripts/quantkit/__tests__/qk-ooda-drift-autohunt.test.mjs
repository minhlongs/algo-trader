import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildResearchDossier, DEFAULT_PAUSED_STRATEGY_ARMS } from '../fleet-dossier-builder.mjs';
import { measureCore } from '../../core-opt-metrics.mjs';

function makeLosingEvents(kit, strategyArm, count, baseTsMs) {
  return Array.from({ length: count }, (_, i) => ({
    eventId: `${kit}-${strategyArm}-${i}`,
    dedupKey: `${kit}:${strategyArm}:mkt-${i}`,
    kit,
    nodeId: 'node1-local',
    eventType: 'TRADE_CLOSED',
    severity: 'STAT_DRIFT',
    instrument: `SYM-${i}`,
    strategyArm,
    regimeBucket: 'CROSS_VENUE',
    tsMs: baseTsMs + i * 1000,
    metrics: { pnlUsd: -0.15, clvBps: -110 },
  }));
}

test('buildResearchDossier suppresses default-paused arms while preserving active drift clusters', () => {
  const baseTs = Date.UTC(2026, 11, 17, 0, 0, 0);
  const events = [
    ...makeLosingEvents('hyperforestkit', 'funding_carry', 35, baseTs),
    ...makeLosingEvents('polykit', 'sports-flb-passive-maker', 40, baseTs),
    ...makeLosingEvents('polykit', 'active-drifting-arm', 32, baseTs),
  ];
  const { dossier } = buildResearchDossier({ events, nodeSummaries: [], now: new Date(baseTs + 3600_000) });
  assert.ok(DEFAULT_PAUSED_STRATEGY_ARMS.includes('hyperforestkit:funding_carry'));
  assert.ok(DEFAULT_PAUSED_STRATEGY_ARMS.includes('polykit:sports-flb-passive-maker'));
  assert.equal(dossier.suppressedCounts.pausedArms, 2);
  assert.equal(dossier.statDriftClusters.length, 1);
  assert.equal(dossier.statDriftClusters[0].strategyArm, 'active-drifting-arm');
});

test('buildResearchDossier honors MITIGATED ledger cutoff and re-alerts only on post-mitigation regressions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-ooda-mitigated-'));
  try {
    const ledgerPath = path.join(tmp, 'experiment-ledger.jsonl');
    const mitigatedAt = Date.UTC(2026, 11, 15, 0, 0, 0);
    const now = new Date(mitigatedAt + 100 * 3600_000); // > 72h past cooldown
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({ kit: 'polykit', strategyArm: 'custom-arm', status: 'MITIGATED', recordedAtMs: mitigatedAt })}\n`,
      'utf8',
    );

    const oldOnly = makeLosingEvents('polykit', 'custom-arm', 35, mitigatedAt - 500_000);
    const resOld = buildResearchDossier({ events: oldOnly, nodeSummaries: [], ledgerPath, pausedArms: [], now });
    assert.equal(resOld.dossier.statDriftClusters.length, 0);
    assert.equal(resOld.dossier.suppressedCounts.pausedArms, 1);

    const postMitigation = makeLosingEvents('polykit', 'custom-arm', 32, mitigatedAt + 60_000);
    const resNew = buildResearchDossier({
      events: [...oldOnly, ...postMitigation],
      nodeSummaries: [],
      ledgerPath,
      pausedArms: [],
      now,
    });
    assert.equal(resNew.dossier.statDriftClusters.length, 1);
    assert.equal(resNew.dossier.statDriftClusters[0].uniqueN, 32);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('core-opt-metrics escalates active OODA statDriftClusters into PM-LIVE-OODA-DRIFT findings', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-ooda-metrics-'));
  try {
    const dossierPath = path.join(tmp, 'latest-research-dossier.json');
    fs.writeFileSync(
      dossierPath,
      JSON.stringify({
        generatedAt: '2026-12-18T04:00:00.000Z',
        nodeSummaries: [{ nodeId: 'node1-local' }],
        fastTrackBugsP0: [],
        statDriftClusters: [
          {
            kit: 'polykit',
            strategyArm: 'active-drifting-arm',
            eventType: 'TRADE_CLOSED',
            rootCauseTag: 'CALIBRATION_DRIFT',
            uniqueN: 34,
            totalPnlUsd: -12.5,
            ci95UpperUsd: -0.15,
            avgClvBps: -140,
          },
        ],
        nearMissClusters: [],
      }),
      'utf8',
    );
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
    const mWithDrift = await measureCore(repoRoot, { fleetDossierPath: dossierPath, dbPath: path.join(tmp, 'none.db') });
    assert.equal(mWithDrift.fleetDriftScore, 60);
    assert.ok(mWithDrift.postmortemScore >= 60);
    const driftFinding = mWithDrift.postmortem.findings.find((f) => String(f.id).startsWith('PM-LIVE-OODA-DRIFT-'));
    assert.ok(driftFinding, 'expected PM-LIVE-OODA-DRIFT-* finding in postmortem.findings');
    assert.equal(driftFinding.strategyArm, 'active-drifting-arm');

    fs.writeFileSync(
      dossierPath,
      JSON.stringify({
        generatedAt: '2026-12-18T04:05:00.000Z',
        nodeSummaries: [{ nodeId: 'node1-local' }],
        fastTrackBugsP0: [],
        statDriftClusters: [],
        nearMissClusters: [],
      }),
      'utf8',
    );
    const mClean = await measureCore(repoRoot, { fleetDossierPath: dossierPath, dbPath: path.join(tmp, 'none.db') });
    assert.equal(mClean.fleetDriftScore, 0);
    assert.equal(mClean.postmortem.findings.some((f) => String(f.id).startsWith('PM-LIVE-OODA-DRIFT-')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
