/**
 * poly-ky-chinh-subgraph.ts — NegRisk & Cross-Venue KY_CHINH_BASKET Subgraph Proposal Generator (<150 LOC).
 *
 * Automatically pairs a CHINH anchor leg with a KY asymmetric/hedge leg from NegRisk multi-leg
 * event subgraphs or Kalshi cross-venue L2 confirmations, sized strictly via dynamic Quarter-Kelly
 * (`resolveEffectiveBankrollUsd`) and bounded by `WarPosture.maxStakeUsd`.
 */

import { resolveEffectiveBankrollUsd } from './poly-binh-phap-engine';
import type { WarPostureState } from './poly-binh-phap-types';
import { toKalshiVenueL2Quote, type KalshiMarketLite } from './poly-intel-kalshi';

export interface SubgraphCandidate {
  readonly conditionId: string;
  readonly question: string;
  readonly theme: string;
  readonly eventGroupKey: string;
  readonly side: 'YES' | 'NO';
  readonly entryPrice: number;
  readonly estProbYes: number;
  readonly netEdge: number;
  readonly isNegRisk: boolean;
  readonly kalshiMatch?: KalshiMarketLite | null;
}

export interface KyChinhLegProposal {
  readonly role: 'CHINH' | 'KY';
  readonly marketId: string;
  readonly side: 'YES' | 'NO';
  readonly entryPrice: number;
  readonly estProbYes: number;
  readonly sizeUsd: number;
  readonly netEdge: number;
}

export interface KyChinhProposal {
  readonly kind: 'NEGRISK_PAIR' | 'CROSS_VENUE_PAIR';
  readonly eventGroupKey: string;
  readonly theme: string;
  readonly totalStakeUsd: number;
  readonly weightedEdge: number;
  readonly kalshiTicker: string | null;
  readonly legs: readonly [KyChinhLegProposal, KyChinhLegProposal];
  readonly summary: string;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function validCandidate(c: SubgraphCandidate): boolean {
  return (
    Boolean(c.conditionId) &&
    Number.isFinite(c.entryPrice) &&
    c.entryPrice > 0.02 &&
    c.entryPrice < 0.98 &&
    Number.isFinite(c.estProbYes) &&
    c.estProbYes > 0.02 &&
    c.estProbYes < 0.98 &&
    Number.isFinite(c.netEdge) &&
    c.netEdge >= 0.02 &&
    c.netEdge <= 0.35
  );
}

function sizePair(
  chinh: SubgraphCandidate,
  ky: SubgraphCandidate,
  posture: WarPostureState,
  bankrollUsd: number,
): { chinhUsd: number; kyUsd: number; totalUsd: number; weightedEdge: number } | null {
  const kellyChinh = bankrollUsd * 0.25 * (chinh.netEdge / Math.max(0.05, 1 - chinh.entryPrice));
  const kellyKy = bankrollUsd * 0.25 * (ky.netEdge / Math.max(0.05, 1 - ky.entryPrice));
  const kellySum = r2(kellyChinh + kellyKy);
  if (kellySum < 10) return null;
  const rawTotal = Math.min(posture.maxStakeUsd, kellySum);
  if (rawTotal < 10) return null;

  const kyUsd = Math.max(5, r2(rawTotal * 0.35));
  const chinhUsd = r2(rawTotal - kyUsd);
  if (chinhUsd < 5) return null;
  const totalUsd = r2(chinhUsd + kyUsd);
  if (totalUsd > posture.maxStakeUsd + 1e-6) return null;

  const weightedEdge = (chinhUsd / totalUsd) * chinh.netEdge + (kyUsd / totalUsd) * ky.netEdge;
  if (weightedEdge < posture.minNetEdge - 1e-6) return null;
  return { chinhUsd, kyUsd, totalUsd, weightedEdge: r4(weightedEdge) };
}

export function generateKyChinhProposals(input: {
  readonly candidates: readonly SubgraphCandidate[];
  readonly posture: WarPostureState;
  readonly bankrollUsd?: number;
  readonly maxProposals?: number;
  readonly nowMs?: number;
}): KyChinhProposal[] {
  const { posture } = input;
  // Fail-closed posture gate: NaN/Infinity maxStakeUsd previously slipped past `< 10`
  // (NaN comparisons are always false) and propagated NaN leg sizes into proposals;
  // non-finite minNetEdge would silently disable the weightedEdge gate. (BUG-1 fix)
  if (
    posture.mode === 'AN_BINH' ||
    !posture.allowTakerCrossing ||
    !Number.isFinite(posture.maxStakeUsd) ||
    posture.maxStakeUsd < 10 ||
    !Number.isFinite(posture.minNetEdge)
  ) {
    return [];
  }
  const bankrollUsd = resolveEffectiveBankrollUsd(input.bankrollUsd);
  const maxProposals = Math.max(1, input.maxProposals ?? 3);
  const nowMs = input.nowMs ?? Date.now();
  const valid = input.candidates.filter(validCandidate);

  const byGroup = new Map<string, SubgraphCandidate[]>();
  for (const c of valid) {
    const key = c.eventGroupKey.trim().toLowerCase();
    if (!key) continue;
    const arr = byGroup.get(key) ?? [];
    arr.push(c);
    byGroup.set(key, arr);
  }

  const proposals: KyChinhProposal[] = [];
  for (const [groupKey, group] of byGroup) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => b.netEdge - a.netEdge);
    const chinh = sorted[0]!;
    const ky = sorted.find((c) => c.conditionId !== chinh.conditionId);
    if (!ky) continue;

    const sizing = sizePair(chinh, ky, posture, bankrollUsd);
    if (!sizing) continue;

    // CHINH-priority Kalshi quote with fallback: if CHINH's match exists but fails
    // conversion (e.g. NaN/0/1 mid with no bid/ask), fall back to KY's match instead
    // of treating the pair as unquoted. (BUG-2 fix)
    const kalshiQuote =
      (chinh.kalshiMatch ? toKalshiVenueL2Quote(chinh.kalshiMatch, nowMs) : null) ??
      (ky.kalshiMatch ? toKalshiVenueL2Quote(ky.kalshiMatch, nowMs) : null);
    const isNegRiskPair = chinh.isNegRisk || ky.isNegRisk;
    const normTheme = chinh.theme.trim().toLowerCase();
    if (!isNegRiskPair && !kalshiQuote) continue;
    if (!isNegRiskPair && (!normTheme || normTheme === 'general' || normTheme === 'untagged')) continue;
    const kind: KyChinhProposal['kind'] = isNegRiskPair ? 'NEGRISK_PAIR' : 'CROSS_VENUE_PAIR';

    proposals.push({
      kind,
      eventGroupKey: groupKey,
      theme: chinh.theme,
      totalStakeUsd: sizing.totalUsd,
      weightedEdge: sizing.weightedEdge,
      kalshiTicker: kalshiQuote?.contractId ?? null,
      legs: [
        {
          role: 'CHINH',
          marketId: chinh.conditionId,
          side: chinh.side,
          entryPrice: chinh.entryPrice,
          estProbYes: chinh.estProbYes,
          sizeUsd: sizing.chinhUsd,
          netEdge: chinh.netEdge,
        },
        {
          role: 'KY',
          marketId: ky.conditionId,
          side: ky.side,
          entryPrice: ky.entryPrice,
          estProbYes: ky.estProbYes,
          sizeUsd: sizing.kyUsd,
          netEdge: ky.netEdge,
        },
      ],
      summary: `${kind} [${groupKey}] CHINH=${chinh.conditionId.slice(0, 10)}(${chinh.side}@${chinh.entryPrice.toFixed(2)} $${sizing.chinhUsd}) + KY=${ky.conditionId.slice(0, 10)}(${ky.side}@${ky.entryPrice.toFixed(2)} $${sizing.kyUsd}) | wEdge=${(sizing.weightedEdge * 100).toFixed(1)}%${kalshiQuote ? ` | Kalshi=${kalshiQuote.contractId}` : ''}`,
    });
  }

  return proposals.sort((a, b) => b.weightedEdge - a.weightedEdge).slice(0, maxProposals);
}

export function formatKyChinhProposalLines(proposals: readonly KyChinhProposal[]): string[] {
  if (proposals.length === 0) return [];
  return [
    'KY_CHINH SUBGRAPH PROPOSALS (NegRisk / Cross-Venue):',
    ...proposals.map((p, idx) => `  ${idx + 1}. ${p.summary}`),
  ];
}
