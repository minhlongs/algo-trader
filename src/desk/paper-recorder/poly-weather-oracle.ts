/**
 * Clean-Room MIT Physical Weather / METAR + Multi-Model Ensemble Oracle.
 *
 * Uses zero third-party GPL/AGPL code. Queries only free, keyless public data:
 *   1. Gamma API daily temperature events (extracts exact 4-letter ICAO station code)
 *   2. aviationweather.gov METAR JSON API (routine METAR observations only; SPECI excluded)
 *   3. Open-Meteo multi-model hourly/daily ensemble (`gfs_seamless`, `ecmwf_ifs025`, `icon_seamless`)
 *
 * Physical invariant:
 *   Daily maximum temperature Y = max(obsMax, T_remaining), where obsMax is the highest
 *   routine METAR hourly temperature on the station's local calendar date and T_remaining
 *   is modeled from the remaining local-day hours of the multi-model ensemble.
 *   If round(obsMax) > bucket.upper, P(YES) = 0.0000 (`DETERMINISTIC_METAR_FLOOR`).
 *
 * Modularized (EVERGREEN-MOD-POLY-WEATHER-ORACLE): this file is the public barrel;
 * implementations live in cohesive companions:
 *   - poly-weather-oracle-types.ts    shared interfaces & type vocabulary
 *   - poly-weather-oracle-math.ts     strict parsing, unit conversion, local-time parts, normal CDF
 *   - poly-weather-oracle-parse.ts    Gamma event/bucket/YES-price parsing
 *   - poly-weather-oracle-metar.ts    local-day observed max + deterministic METAR floor probability
 *   - poly-weather-oracle-fetchers.ts Gamma search, chunked METAR batches, raw Open-Meteo series
 *   - poly-weather-oracle-ensemble.ts multi-model mean/sigma construction
 *   - poly-weather-oracle-scan.ts     alpha scan orchestrator
 *   - poly-weather-oracle-format.ts   report formatting
 */

export type {
  MetarStationReading,
  ParsedTempBucket,
  ParsedWeatherEventMeta,
  TempUnit,
  WeatherEdgeKind,
  WeatherEnsembleForecast,
  WeatherGammaEvent,
  WeatherHourlyForecastSeries,
  WeatherOracleOptions,
  WeatherOracleScanReport,
  WeatherOracleSignal,
} from './poly-weather-oracle-types';

export {
  celsiusToFahrenheit,
  diffCalendarDays,
  normalCdf,
  parseStrictFiniteNumber,
  round2,
  round4,
  toStationLocalParts,
} from './poly-weather-oracle-math';

export { parseTemperatureBucket, parseWeatherEventMeta, parseYesPrice } from './poly-weather-oracle-parse';

export { computeLocalDayObservedMax, computeWeatherBucketProbability } from './poly-weather-oracle-metar';

export {
  defaultWeatherEventsFetcher,
  fetchMetarBatchChunked,
  fetchRawOpenMeteoSeries,
} from './poly-weather-oracle-fetchers';

export { buildEnsembleFromSeries } from './poly-weather-oracle-ensemble';

export { runWeatherMetarAlphaScan } from './poly-weather-oracle-scan';

export { formatWeatherOracleReport } from './poly-weather-oracle-format';
