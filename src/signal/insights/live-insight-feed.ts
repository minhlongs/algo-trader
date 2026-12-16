/**
 * Live Insight Feed
 *
 * Shared in-process InsightManager fed by SignalPublisher so RaaS insight
 * scoring endpoints reflect live published signals.
 */

import type { Signal } from '../signal-types';
import { InsightManager } from './insight-manager';
import { createInsightFromSignal, type InsightType } from './insight-types';

export const liveInsightManager = new InsightManager();

/**
 * Convert a published Signal into an Insight and register it in liveInsightManager.
 */
export function recordPublishedSignalAsInsight(
  signal: Signal,
  referencePrice = 0,
  type: InsightType = 'PRICE',
): void {
  const safeRef = Number.isFinite(referencePrice) ? referencePrice : 0;
  const insight = createInsightFromSignal(signal, safeRef, type);
  liveInsightManager.step(Date.now(), {});
  liveInsightManager.addInsights([insight]);
}
