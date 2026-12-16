/**
 * Drawdown Metrics — Pure TypeScript Underwater & Recovery Analytics
 *
 * Computes underwater series, peak/trough indices, recovery duration,
 * average drawdown, longest drawdown duration, and RoMaD.
 */

export interface EquityPoint {
  timestamp: string | number;
  equity: number;
}

export interface UnderwaterPoint {
  timestamp: string | number;
  equity: number;
  /** Drawdown fraction in [0, 1] (0 = at peak, 0.25 = 25% below peak). */
  drawdown: number;
}

export interface DrawdownMetrics {
  underwater: UnderwaterPoint[];
  /** Maximum drawdown fraction in [0, 1]. */
  maxDrawdown: number;
  maxDrawdownPeakIndex: number;
  maxDrawdownTroughIndex: number;
  /** Days from peak to full recovery for the max drawdown, or null if unrecovered. */
  maxDrawdownRecoveryDays: number | null;
  averageDrawdown: number;
  longestDrawdownDays: number;
  returnOverMaxDrawdown: number;
}

const DAY_MS = 86_400_000;

export function toTimestampMs(ts: string | number): number {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function computeDrawdownMetrics(equityCurve: EquityPoint[]): DrawdownMetrics {
  if (equityCurve.length === 0) {
    return {
      underwater: [],
      maxDrawdown: 0,
      maxDrawdownPeakIndex: 0,
      maxDrawdownTroughIndex: 0,
      maxDrawdownRecoveryDays: null,
      averageDrawdown: 0,
      longestDrawdownDays: 0,
      returnOverMaxDrawdown: 0,
    };
  }

  const underwater: UnderwaterPoint[] = [];
  let runningPeak = equityCurve[0].equity;
  let runningPeakIndex = 0;

  let maxDrawdown = 0;
  let maxDrawdownPeakIndex = 0;
  let maxDrawdownTroughIndex = 0;
  let drawdownSum = 0;

  let currentDdStartMs: number | null = null;
  let longestDrawdownDays = 0;

  for (let i = 0; i < equityCurve.length; i++) {
    const point = equityCurve[i];
    const tsMs = toTimestampMs(point.timestamp);

    if (point.equity >= runningPeak) {
      if (currentDdStartMs !== null) {
        const durationDays = Math.max(0, (tsMs - currentDdStartMs) / DAY_MS);
        if (durationDays > longestDrawdownDays) longestDrawdownDays = durationDays;
        currentDdStartMs = null;
      }
      runningPeak = point.equity;
      runningPeakIndex = i;
    }

    const drawdown =
      runningPeak > 0 && point.equity < runningPeak
        ? Math.min(1, Math.max(0, (runningPeak - point.equity) / runningPeak))
        : 0;

    if (drawdown > 0 && currentDdStartMs === null) {
      currentDdStartMs = toTimestampMs(equityCurve[runningPeakIndex].timestamp);
    }

    if (drawdown > maxDrawdown) {
      maxDrawdown = drawdown;
      maxDrawdownPeakIndex = runningPeakIndex;
      maxDrawdownTroughIndex = i;
    }

    drawdownSum += drawdown;
    underwater.push({
      timestamp: point.timestamp,
      equity: point.equity,
      drawdown,
    });
  }

  // Account for an ongoing (unrecovered) drawdown at the end of the curve.
  if (currentDdStartMs !== null) {
    const lastMs = toTimestampMs(equityCurve[equityCurve.length - 1].timestamp);
    const openDays = Math.max(0, (lastMs - currentDdStartMs) / DAY_MS);
    if (openDays > longestDrawdownDays) longestDrawdownDays = openDays;
  }

  let maxDrawdownRecoveryDays: number | null = null;
  if (maxDrawdown > 0) {
    const peakEquity = equityCurve[maxDrawdownPeakIndex].equity;
    const peakMs = toTimestampMs(equityCurve[maxDrawdownPeakIndex].timestamp);
    for (let i = maxDrawdownTroughIndex + 1; i < equityCurve.length; i++) {
      if (equityCurve[i].equity >= peakEquity) {
        const recoveryMs = toTimestampMs(equityCurve[i].timestamp);
        maxDrawdownRecoveryDays = Math.max(0, (recoveryMs - peakMs) / DAY_MS);
        break;
      }
    }
  } else {
    maxDrawdownRecoveryDays = 0;
  }

  const firstEquity = equityCurve[0].equity;
  const lastEquity = equityCurve[equityCurve.length - 1].equity;
  const totalReturn = firstEquity > 0 ? (lastEquity - firstEquity) / firstEquity : 0;
  const returnOverMaxDrawdown = maxDrawdown > 0 ? totalReturn / maxDrawdown : 0;

  return {
    underwater,
    maxDrawdown,
    maxDrawdownPeakIndex,
    maxDrawdownTroughIndex,
    maxDrawdownRecoveryDays,
    averageDrawdown: drawdownSum / equityCurve.length,
    longestDrawdownDays,
    returnOverMaxDrawdown,
  };
}
