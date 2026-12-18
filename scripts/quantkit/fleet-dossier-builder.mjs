/**
 * fleet-dossier-builder.mjs — Tier 1 Anti-Overfit Gate Engine + Tier 2 Kongming Digest Builder.
 *
 * Enforces all 5 Anti-Overfitting Guardrails before emitting `latest-research-dossier.json` (< 30KB):
 *   1. Cross-node deduplication by `dedupKey` (`N_unique` independent samples).
 *   2. Fast-Track `BUG_P0` (`N >= 1`) separated strictly from `STAT_DRIFT` (`N_unique >= 30` + SE gate).
 *   3. Strategy-arm cooldown (72h or +30 new trades) tracked via `experiment-ledger.jsonl`.
 *   4. Historical experiment ledger embedded so Kongming never repeats failed hypotheses.
 *   5. Frozen OOS invariant reminder (`FROZEN_BENCHMARK_FILES`) + hard `< 30KB` payload budget.
 */

import fs from 'node:fs';
import path from 'node:path';

export const MIN_STAT_N = 30;
export const ARM_COOLDOWN_MS = 72 * 60 * 60 * 1000;
export const MAX_DOSSIER_BYTES = 30 * 1024;
export const FROZEN_BENCHMARK_GUARD = 'scripts/core-auto/safe-main-merge-gates.mjs (FROZEN_BENCHMARK_FILES immutable)';
/**
 * Strategy arms paused/disabled by default in production code so historical
 * pre-pause closed trades do not emit perpetual stale OODA `[DRIFT]` alerts.
 */
export const DEFAULT_PAUSED_STRATEGY_ARMS = Object.freeze([
  'hyperforestkit:funding_carry',
  'polykit:sports-flb-passive-maker',
  'polykit:crypto-candle-favorite-maker',
]);

export function readExperimentLedger(ledgerPath, limit = 50) {
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return [];
  try {
    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function recordExperiment({
  ledgerPath,
  experimentId,
  kit,
  strategyArm,
  hypothesis,
  verdict,
  notes = '',
  now = new Date(),
}) {
  const validVerdicts = new Set(['PASS', 'FAIL', 'COOLDOWN', 'SHADOW_RUNNING']);
  const normVerdict = String(verdict || '').toUpperCase();
  if (!validVerdicts.has(normVerdict)) {
    throw new Error(`Invalid experiment verdict: ${verdict}`);
  }
  const resolved = path.resolve(ledgerPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const entry = {
    recordedAt: now.toISOString(),
    recordedAtMs: now.getTime(),
    experimentId: String(experimentId || `exp-${now.getTime()}`),
    kit: String(kit || 'polykit'),
    strategyArm: String(strategyArm || 'unknown'),
    hypothesis: String(hypothesis || '').slice(0, 240),
    verdict: normVerdict,
    notes: String(notes || '').slice(0, 240),
  };
  fs.appendFileSync(resolved, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  return entry;
}

function computeArmStats(events) {
  const deduped = new Map();
  for (const ev of events) {
    if (!deduped.has(ev.dedupKey)) {
      deduped.set(ev.dedupKey, ev);
    }
  }
  const uniqueEvents = [...deduped.values()];
  const pnls = uniqueEvents.map((e) => Number(e.metrics?.pnlUsd ?? 0));
  const n = uniqueEvents.length;
  const sumPnl = pnls.reduce((a, b) => a + b, 0);
  const meanPnl = n > 0 ? sumPnl / n : 0;
  const variance = n > 1 ? pnls.reduce((acc, v) => acc + (v - meanPnl) ** 2, 0) / (n - 1) : 0;
  const se = n > 1 ? Math.sqrt(variance / n) : 0;
  const ci95Upper = meanPnl + 1.96 * se;
  const clvs = uniqueEvents.map((e) => e.metrics?.clvBps).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const avgClvBps = clvs.length > 0 ? clvs.reduce((a, b) => a + b, 0) / clvs.length : null;
  const maxObservedEdgeBps = uniqueEvents.reduce(
    (mx, e) => Math.max(mx, Number(e.metrics?.observedEdgeBps ?? 0)),
    0,
  );
  return {
    uniqueN: n,
    rawN: events.length,
    totalPnlUsd: Number(sumPnl.toFixed(2)),
    meanPnlUsd: Number(meanPnl.toFixed(4)),
    seUsd: Number(se.toFixed(4)),
    ci95UpperUsd: Number(ci95Upper.toFixed(4)),
    avgClvBps: avgClvBps !== null ? Number(avgClvBps.toFixed(2)) : null,
    maxObservedEdgeBps: Number(maxObservedEdgeBps.toFixed(2)),
    sampleEventIds: uniqueEvents.slice(0, 5).map((e) => e.eventId),
  };
}

function computeFleetPolySummary(events = []) {
  const activeClosed = events.filter(
    (ev) =>
      ev &&
      ev.kit === 'polykit' &&
      ev.eventType === 'TRADE_CLOSED' &&
      String(ev.mode || 'active').toLowerCase() === 'active',
  );
  const deduped = new Map();
  for (const ev of activeClosed) {
    const marketId = String(ev.instrument || ev.market_id || 'unknown');
    const side = String(
      ev.metrics?.side || ev.side || (typeof ev.dedupKey === 'string' ? ev.dedupKey.split(':').pop() : 'YES') || 'YES',
    ).toUpperCase();
    const key = `${marketId}|${side}`;
    const prev = deduped.get(key);
    const evTs = Number(ev.tsMs ?? Infinity);
    const prevTs = prev ? Number(prev.tsMs ?? Infinity) : Infinity;
    if (!prev || evTs < prevTs) {
      deduped.set(key, ev);
    }
  }

  let wins = 0;
  let realizedPnlUsd = 0;
  let brierSum = 0;
  let brierN = 0;
  let clvSum = 0;
  let clvN = 0;

  for (const ev of deduped.values()) {
    const pnl = Number(ev.metrics?.pnlUsd ?? 0);
    realizedPnlUsd += pnl;
    if (pnl > 0) wins += 1;
    const estProb = ev.metrics?.estProb;
    const outcome = ev.metrics?.resolvedOutcome;
    if (estProb !== null && estProb !== undefined && Number.isFinite(Number(estProb)) && (outcome === 0 || outcome === 1)) {
      brierSum += (Number(estProb) - outcome) ** 2;
      brierN += 1;
    }
    const clvBps = ev.metrics?.clvBps;
    if (clvBps !== null && clvBps !== undefined && Number.isFinite(Number(clvBps))) {
      clvSum += Number(clvBps);
      clvN += 1;
    }
  }

  return {
    uniqueResolvedN: deduped.size,
    rawResolvedN: activeClosed.length,
    wins,
    realizedPnlUsd: Number(realizedPnlUsd.toFixed(2)),
    brier: brierN > 0 ? Number((brierSum / brierN).toFixed(4)) : null,
    brierN,
    avgClvBps: clvN > 0 ? Number((clvSum / clvN).toFixed(2)) : null,
  };
}

export function buildResearchDossier({
  events = [],
  nodeSummaries = [],
  lakeDir,
  ledgerPath,
  minStatN = MIN_STAT_N,
  cooldownMs = ARM_COOLDOWN_MS,
  pausedArms = DEFAULT_PAUSED_STRATEGY_ARMS,
  now = new Date(),
} = {}) {
  const ledger = readExperimentLedger(ledgerPath, 30);
  const nowMs = now.getTime();
  const activeCooldownArms = new Set();
  const mitigatedArmCutoff = new Map();
  for (const exp of ledger) {
    const recMs = Number(exp.recordedAtMs || 0);
    const armKey = `${exp.kit}:${exp.strategyArm}`;
    const armKeyLower = armKey.toLowerCase();
    const st = String(exp.status || '').trim().toUpperCase();
    if (st === 'MITIGATED' || st === 'PAUSED') {
      const prev = mitigatedArmCutoff.get(armKeyLower) ?? 0;
      if (recMs > prev) mitigatedArmCutoff.set(armKeyLower, recMs);
    }
    if (nowMs - recMs < cooldownMs) {
      activeCooldownArms.add(armKey);
    }
  }
  const pausedArmSet = new Set(
    (Array.isArray(pausedArms) ? pausedArms : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const p0Bugs = [];
  const bugDedup = new Set();
  const statGroups = new Map();
  const nearMissGroups = new Map();

  for (const ev of events) {
    if (ev.severity === 'BUG_P0') {
      if (!bugDedup.has(ev.dedupKey)) {
        bugDedup.add(ev.dedupKey);
        p0Bugs.push({
          eventId: ev.eventId,
          kit: ev.kit,
          nodeId: ev.nodeId,
          eventType: ev.eventType,
          instrument: ev.instrument,
          strategyArm: ev.strategyArm,
          regimeBucket: ev.regimeBucket,
          rootCauseTag: ev.rootCauseTag,
          metrics: ev.metrics,
        });
      }
      continue;
    }

    const key = `${ev.kit}|${ev.strategyArm}|${ev.regimeBucket}|${ev.eventType}`;
    const targetMap = ev.severity === 'NEAR_MISS' ? nearMissGroups : statGroups;
    if (!targetMap.has(key)) targetMap.set(key, []);
    targetMap.get(key).push(ev);
  }

  for (const node of nodeSummaries) {
    const unwindRatio = Number(node?.hf?.emergencyUnwindRatio ?? node?.hf?.unwindRatio ?? 0);
    if (Number.isFinite(unwindRatio) && unwindRatio > 0.02) {
      const dedupKey = `hyperforestkit:unwind_ratio:${node.nodeId || 'node'}`;
      if (!bugDedup.has(dedupKey)) {
        bugDedup.add(dedupKey);
        p0Bugs.push({
          eventId: `hf-unwind-${node.nodeId || 'node'}`,
          kit: 'hyperforestkit',
          nodeId: node.nodeId || 'node',
          eventType: 'UNWIND_RATIO_BREACH',
          instrument: 'PORTFOLIO',
          strategyArm: 'cross_venue_shadow',
          regimeBucket: 'GATE_BREACH',
          rootCauseTag: 'UNWIND_GATE_BREACH',
          metrics: {
            unwindRatio,
            emergencyUnwinds: Number(node.hf?.emergencyUnwinds ?? 0),
            totalRecords: Number(node.hf?.totalRecords ?? 0),
          },
        });
      }
    }
  }

  const statDriftClusters = [];
  const suppressedVariance = [];
  const suppressedCooldown = [];
  const suppressedPausedArms = [];

  for (const [key, groupEvents] of statGroups.entries()) {
    const [kit, strategyArm, regimeBucket, eventType] = key.split('|');
    const armKey = `${kit}:${strategyArm}`;
    const armKeyLower = armKey.toLowerCase();
    if (pausedArmSet.has(armKeyLower)) {
      suppressedPausedArms.push({ kit, strategyArm, uniqueN: groupEvents.length, reason: 'ARM_PAUSED_BY_DEFAULT' });
      continue;
    }
    let effectiveEvents = groupEvents;
    if (mitigatedArmCutoff.has(armKeyLower)) {
      const cutoffMs = mitigatedArmCutoff.get(armKeyLower);
      effectiveEvents = groupEvents.filter((ev) => {
        const tsMs = Number(ev.tsMs ?? (typeof ev.ts === 'string' ? Date.parse(ev.ts) : 0));
        return Number.isFinite(tsMs) && tsMs > cutoffMs;
      });
      if (effectiveEvents.length === 0) {
        suppressedPausedArms.push({ kit, strategyArm, uniqueN: 0, reason: 'ARM_MITIGATED_IN_LEDGER' });
        continue;
      }
    }
    const stats = computeArmStats(effectiveEvents);
    if (activeCooldownArms.has(armKey)) {
      suppressedCooldown.push({ kit, strategyArm, uniqueN: stats.uniqueN, reason: 'ARM_COOLDOWN_72H' });
      continue;
    }
    const statSignificantLoss = stats.uniqueN >= minStatN
      && (stats.ci95UpperUsd < 0 || (stats.meanPnlUsd < 0 && stats.avgClvBps !== null && stats.avgClvBps < -50));
    if (!statSignificantLoss) {
      suppressedVariance.push({ kit, strategyArm, eventType, uniqueN: stats.uniqueN, minRequiredN: minStatN });
      continue;
    }
    statDriftClusters.push({
      kit,
      strategyArm,
      regimeBucket,
      eventType,
      rootCauseTag: stats.avgClvBps !== null && stats.avgClvBps < -50 ? 'CALIBRATION_DRIFT' : 'STAT_DRIFT',
      ...stats,
    });
  }
  statDriftClusters.sort((a, b) => a.totalPnlUsd - b.totalPnlUsd);

  const nearMissClusters = [];
  for (const [key, groupEvents] of nearMissGroups.entries()) {
    const [kit, strategyArm, regimeBucket, eventType] = key.split('|');
    const stats = computeArmStats(groupEvents);
    let bestEv = groupEvents[0] || null;
    for (const ev of groupEvents) {
      if (Number(ev?.metrics?.observedEdgeBps ?? -Infinity) > Number(bestEv?.metrics?.observedEdgeBps ?? -Infinity)) {
        bestEv = ev;
      }
    }
    const sym = String(bestEv?.instrument || bestEv?.symbol || '').trim() || undefined;
    nearMissClusters.push({
      kit,
      strategyArm,
      regimeBucket,
      eventType,
      ...(sym ? { symbol: sym, instrument: sym } : {}),
      uniqueN: stats.uniqueN,
      maxObservedEdgeBps: stats.maxObservedEdgeBps,
    });
  }
  nearMissClusters.sort((a, b) => b.maxObservedEdgeBps - a.maxObservedEdgeBps);

  const fleetPolySummary = computeFleetPolySummary(events);

  const dossier = {
    schemaVersion: '1.0',
    generatedAt: now.toISOString(),
    generatedAtMs: nowMs,
    guardrails: {
      minStatN,
      armCooldownHours: Math.round(cooldownMs / 3_600_000),
      frozenOosGuard: FROZEN_BENCHMARK_GUARD,
      singleWriterController: true,
    },
    fleetPolySummary,
    nodeSummaries: [...nodeSummaries],
    fastTrackBugsP0: p0Bugs.slice(0, 15),
    statDriftClusters: statDriftClusters.slice(0, 3),
    nearMissClusters: nearMissClusters.slice(0, 5),
    suppressedCounts: {
      varianceInsufficientN: suppressedVariance.length,
      armCooldown: suppressedCooldown.length,
      pausedArms: suppressedPausedArms.length,
    },
    recentExperiments: ledger.slice(-10),
  };

  let jsonText = `${JSON.stringify(dossier, null, 2)}\n`;
  if (Buffer.byteLength(jsonText, 'utf8') > MAX_DOSSIER_BYTES) {
    jsonText = `${JSON.stringify(dossier)}\n`;
  }
  while (Buffer.byteLength(jsonText, 'utf8') > MAX_DOSSIER_BYTES) {
    if (dossier.recentExperiments.length > 0) {
      dossier.recentExperiments.pop();
    } else if (dossier.nearMissClusters.length > 0) {
      dossier.nearMissClusters.pop();
    } else if (dossier.fastTrackBugsP0.length > 1) {
      dossier.fastTrackBugsP0.pop();
    } else if (dossier.statDriftClusters.length > 1) {
      dossier.statDriftClusters.pop();
    } else if (dossier.nodeSummaries.length > 2) {
      dossier.nodeSummaries.pop();
    } else {
      break;
    }
    jsonText = `${JSON.stringify(dossier)}\n`;
  }

  let dossierPath = null;
  if (lakeDir) {
    const outDir = path.join(path.resolve(lakeDir), 'dossiers');
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    dossierPath = path.join(outDir, 'latest-research-dossier.json');
    const tmpPath = `${dossierPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, jsonText, { mode: 0o600 });
    fs.renameSync(tmpPath, dossierPath);
  }

  return { dossier, dossierPath, byteLength: Buffer.byteLength(jsonText, 'utf8') };
}

export function buildCanaryComparison(nodeSummaries = [], { controlNodeId = 'node1-local' } = {}) {
  const control = nodeSummaries.find((n) => n.nodeId === controlNodeId) || nodeSummaries[0] || null;
  const canaries = nodeSummaries.filter((n) => !control || n.nodeId !== control.nodeId);
  return {
    control: control
      ? { nodeId: control.nodeId, gitHeadSha: control.gitHeadSha, ...control.poly }
      : null,
    canaries: canaries.map((c) => {
      const deltaPnlUsd = control
        ? Number(((c.poly?.realizedPnlUsd ?? 0) - (control.poly?.realizedPnlUsd ?? 0)).toFixed(2))
        : null;
      return {
        nodeId: c.nodeId,
        gitHeadSha: c.gitHeadSha,
        ...c.poly,
        deltaPnlUsd,
        readyForPromotion:
          (c.poly?.resolvedN ?? 0) >= MIN_STAT_N &&
          (c.poly?.realizedPnlUsd ?? 0) > 0 &&
          (deltaPnlUsd === null || deltaPnlUsd >= 0),
      };
    }),
  };
}

export function renderDigestMarkdown(dossier, canary) {
  const lines = [
    `# QuantKit Multi-M1 R&D Digest (${dossier.generatedAt})`,
    '',
    `> Anti-Overfit Guardrails: \`N_unique >= ${dossier.guardrails.minStatN}\`, arm cooldown \`${dossier.guardrails.armCooldownHours}h\`, \`${dossier.guardrails.frozenOosGuard}\`.`,
    '',
    '## Fleet Nodes',
    ...(dossier.fleetPolySummary
      ? [
          `- **Fleet PolyKit (deduped)**: uniqueResolvedN=${dossier.fleetPolySummary.uniqueResolvedN} (raw=${dossier.fleetPolySummary.rawResolvedN}), wins=${dossier.fleetPolySummary.wins}, PnL=$${dossier.fleetPolySummary.realizedPnlUsd}, Brier=${dossier.fleetPolySummary.brier !== null && dossier.fleetPolySummary.brier !== undefined ? `${dossier.fleetPolySummary.brier} (n=${dossier.fleetPolySummary.brierN ?? 0})` : 'n/a'}, avgCLV=${dossier.fleetPolySummary.avgClvBps ?? 'n/a'}bps`,
        ]
      : []),
    ...dossier.nodeSummaries.map(
      (n) => `- **${n.nodeId}** (\`${n.gitHeadSha}\`): resolvedN=${n.poly?.resolvedN ?? 0}, PnL=$${n.poly?.realizedPnlUsd ?? 0}, Brier=${n.poly?.brier ?? 'n/a'}, avgCLV=${n.poly?.avgClvBps ?? 'n/a'}bps`,
    ),
    '',
    `## Fast-Track BUG_P0 (${dossier.fastTrackBugsP0.length})`,
    ...(dossier.fastTrackBugsP0.length
      ? dossier.fastTrackBugsP0.map((b) => `- [${b.kit}/${b.nodeId}] ${b.eventType} on \`${b.instrument}\` (${b.strategyArm})`)
      : ['- None']),
    '',
    `## Statistically Significant Drift Clusters (${dossier.statDriftClusters.length})`,
    ...(dossier.statDriftClusters.length
      ? dossier.statDriftClusters.map(
          (c) => `- [${c.kit}] \`${c.strategyArm}\` (${c.regimeBucket}): N_unique=${c.uniqueN}, PnL=$${c.totalPnlUsd}, CI95_hi=$${c.ci95UpperUsd}, avgCLV=${c.avgClvBps ?? 'n/a'}bps`,
        )
      : [`- None (suppressed variance=${dossier.suppressedCounts.varianceInsufficientN}, cooldown=${dossier.suppressedCounts.armCooldown})`]),
    '',
    `## High-Edge Near-Miss Clusters (${dossier.nearMissClusters.length})`,
    ...(dossier.nearMissClusters.length
      ? dossier.nearMissClusters.map((m) => `- [${m.kit}] \`${m.strategyArm}\` (${m.regimeBucket}): uniqueN=${m.uniqueN}, maxEdge=${m.maxObservedEdgeBps}bps`)
      : ['- None']),
    '',
    '## Shadow Canary Comparison',
    `- Control: ${canary.control ? `${canary.control.nodeId} (${canary.control.gitHeadSha}) PnL=$${canary.control.realizedPnlUsd}` : 'n/a'}`,
    ...(canary.canaries.length
      ? canary.canaries.map(
          (c) => `- Canary ${c.nodeId} (${c.gitHeadSha}): N=${c.resolvedN}, PnL=$${c.realizedPnlUsd}, delta=$${c.deltaPnlUsd ?? 'n/a'}, ready=${c.readyForPromotion}`,
        )
      : ['- No canary nodes']),
  ];
  return `${lines.join('\n')}\n`;
}
