/**
 * Read-Only IC Evidence Loader (POLY-G7.5 Phase 5).
 *
 * Aggregates verified L2 archive days and prospective Market-Blind OOS ledger
 * state into an `ICScorecardInput` for `evaluateICKpiScorecard`.
 *
 * Fail-closed invariants:
 * - Missing directories, tampered L2 manifests, or corrupted Market-Blind
 *   hash chains collapse empirical sample counts to 0 and record explicit
 *   integrity errors.
 * - Never fabricates maker fills, NegRisk trades, or hindcast forecasts.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ICScorecardInput, ICEmpiricalSamples } from './ic-kpi-scorecard';
import { inspectL2ArchiveCoverage } from './l2/l2-archive-coverage';
import type { L2CoveragePolicy } from './l2/l2-coverage-policy';
import type { ConnectedReplayPipelineSummary } from './l2/l2-wal-replay-pipeline';
import { createNodeJsonlAppendStore } from './market-blind/node-market-blind-ledger-adapter';
import {
  evaluateProspectiveOosReport,
  ProspectivePipelineLedger,
  type ApprovedRepeatedForecastPolicy,
  type ProspectiveOosReport,
  type TrustedSettlementVerifierRegistry,
} from './market-blind/market-blind-prospective-pipeline';

export interface ICEvidenceLoaderOptions {
  readonly l2ArchiveDir?: string;
  readonly marketBlindLedgerPath?: string;
  readonly marketBlindCheckpointPath?: string;
  readonly marketBlindPolicy?: ApprovedRepeatedForecastPolicy;
  readonly marketBlindModelVersion?: string;
  readonly settlementVerifierRegistry?: TrustedSettlementVerifierRegistry;
  readonly manifestFilename?: string;
  readonly l2CoveragePolicy?: L2CoveragePolicy;
  readonly replaySummary?: ConnectedReplayPipelineSummary;
  readonly mode?: 'sim' | 'pilot';
  readonly strategyClass?: 'mm' | 'event';
  readonly generatedAtIso?: string;
}

export interface ICEvidenceIntegritySummary {
  readonly l2DirPresent: boolean;
  readonly l2ManifestChecked: boolean;
  readonly l2ManifestOk: boolean;
  readonly marketBlindLedgerPresent: boolean;
  readonly marketBlindChainOk: boolean;
  readonly errors: readonly string[];
}

export interface ICEvidenceLoadResult {
  readonly samples: ICEmpiricalSamples;
  readonly integrity: ICEvidenceIntegritySummary;
  readonly marketBlindReport: ProspectiveOosReport | null;
  readonly scorecardInput: ICScorecardInput;
}

function inspectMarketBlindLedger(
  options: Pick<ICEvidenceLoaderOptions, 'marketBlindLedgerPath' | 'marketBlindCheckpointPath' | 'marketBlindPolicy' | 'marketBlindModelVersion' | 'settlementVerifierRegistry'>,
  errors: string[],
): { present: boolean; chainOk: boolean; report: ProspectiveOosReport | null; resolvedCount: number } {
  const ledgerPath = options.marketBlindLedgerPath;
  if (!ledgerPath) {
    return { present: false, chainOk: true, report: null, resolvedCount: 0 };
  }
  const absPath = resolve(ledgerPath);
  if (!existsSync(absPath)) {
    return { present: false, chainOk: true, report: null, resolvedCount: 0 };
  }
  try {
    const store = createNodeJsonlAppendStore(absPath, options.marketBlindCheckpointPath);
    const ledger = ProspectivePipelineLedger.hydrateFromStore(store);
    const report = evaluateProspectiveOosReport(ledger, {
      mode: 'empirical',
      modelVersion: options.marketBlindModelVersion,
      policy: options.marketBlindPolicy,
      settlementVerifierRegistry: options.settlementVerifierRegistry,
    });
    if (!report.chainVerified || report.hindcastDetected) {
      errors.push(
        `Market-Blind integrity violation: chainVerified=${report.chainVerified} hindcastDetected=${report.hindcastDetected}`,
      );
      return { present: true, chainOk: false, report, resolvedCount: 0 };
    }
    if (!report.integrityVerified) errors.push('Market-Blind independent checkpoint missing or integrity verification failed');
    if (!report.empiricalEligible) errors.push(`Market-Blind empirical eligibility failed: ${report.eligibilityReasons.join(',')}`);
    const eligible = report.integrityVerified && report.empiricalEligible;
    return { present: true, chainOk: eligible, report, resolvedCount: eligible ? report.resolvedEligibleCount : 0 };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`Market-Blind ledger tamper/error: ${msg}`);
    return { present: true, chainOk: false, report: null, resolvedCount: 0 };
  }
}

export function loadICEvidenceForScorecard(options: ICEvidenceLoaderOptions = {}): ICEvidenceLoadResult {
  const errors: string[] = [];
  const manifestFilename = options.manifestFilename ?? 'l2-archive-manifest.json';
  const l2 = inspectL2ArchiveCoverage({
    rootDir: options.l2ArchiveDir,
    manifestFilename,
    policy: options.l2CoveragePolicy,
    generatedAtIso: options.generatedAtIso,
  }, errors);
  const mb = inspectMarketBlindLedger(options, errors);

  const isSyntheticReplay = options.replaySummary?.provenance === 'SYNTHETIC_ONLY';
  const empiricalReplayEligible =
    options.replaySummary !== undefined &&
    options.replaySummary.provenance === 'EMPIRICAL_VERIFIED' &&
    options.replaySummary.continuity.corruptFrames === 0 &&
    options.replaySummary.continuity.bookMismatches === 0 &&
    l2.present &&
    l2.manifestChecked &&
    l2.manifestOk &&
    l2.recordedL2Days > 0 &&
    errors.length === 0;

  const samples: ICEmpiricalSamples = {
    recordedL2Days: isSyntheticReplay ? 0 : l2.recordedL2Days,
    qualifyingMakerFills: empiricalReplayEligible ? options.replaySummary!.qualifyingMakerFills : 0,
    resolvedOosForecasts: isSyntheticReplay ? 0 : mb.resolvedCount,
  };

  const scorecardInput: ICScorecardInput = {
    generatedAtIso: options.generatedAtIso,
    mode: options.mode ?? 'sim',
    strategyClass: options.strategyClass ?? 'mm',
    samples,
    ...(empiricalReplayEligible && options.replaySummary
      ? {
          netPnlBootstrapCiLowerPusd: options.replaySummary.walkForward.bootstrapCiLowerPusd,
          deflatedSharpe: options.replaySummary.walkForward.deflatedSharpe,
        }
      : {}),
    ...(!isSyntheticReplay && mb.report && mb.chainOk && mb.report.bssOos !== null && mb.report.ece !== null
      ? {
          bssOos: mb.report.bssOos,
          ece: mb.report.ece,
        }
      : {}),
  };

  return {
    samples,
    integrity: {
      l2DirPresent: l2.present,
      l2ManifestChecked: l2.manifestChecked,
      l2ManifestOk: l2.manifestOk,
      marketBlindLedgerPresent: mb.present,
      marketBlindChainOk: mb.chainOk,
      errors,
    },
    marketBlindReport: mb.report,
    scorecardInput,
  };
}
