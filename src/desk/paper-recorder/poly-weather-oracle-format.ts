/**
 * Human-readable report formatting for the Weather / METAR oracle scan.
 * Extracted verbatim from poly-weather-oracle.ts (EVERGREEN-MOD-POLY-WEATHER-ORACLE).
 */

import type { WeatherOracleScanReport } from './poly-weather-oracle-types';

export function formatWeatherOracleReport(report: WeatherOracleScanReport): string {
  const lines = [
    '=== POLYKIT CLEAN-ROOM WEATHER / METAR ORACLE ===',
    `Scanned At         : ${report.timestamp}`,
    `Events / Stations  : ${report.eventsScanned} weather event(s) | ${report.stationsMatched} unique ICAO METAR station(s) matched`,
    `Signals Found      : ${report.signals.length}`,
  ];
  if (report.signals.length === 0) {
    lines.push('  (No mispriced temperature buckets exceeded min-edge and liquidity filters)');
  } else {
    report.signals.forEach((s, i) => {
      const obsStr = s.obsMaxInUnit !== null ? `${s.obsMaxInUnit}°${s.unit}` : 'na';
      lines.push(
        `${i + 1}. [${s.edgeKind}] ${s.city} (${s.icao}) ${s.targetDateIso} | obsMax=${obsStr} | RemEns(${s.modelCount})=${s.ensembleMean}±${s.ensembleSigma}°${s.unit}`,
      );
      lines.push(
        `   "${s.bucketLabel}" -> modelPYes=${s.modelProbYes.toFixed(3)} vs mktYes=${s.marketYesPrice.toFixed(3)} -> BUY ${s.recommendedSide} (edge=+${s.edgeBps}bps, liq=$${s.liquidityUsd}, cid=${s.conditionId.slice(0, 12)})`,
      );
    });
  }
  return `${lines.join('\n')}\n`;
}