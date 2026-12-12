/**
 * poly-exposure-graph.ts — Lightweight Undirected Domain Exposure / Contagion Graph (<160 LOC).
 *
 * Prevents hidden correlation across differently-named themes (e.g. `fed-cuts`, `cpi-inflation`,
 * `us-recession` all sitting in `us-macro`). Pure TypeScript, zero external graph DB, 0 LLM tokens.
 */

export interface ExposureNode {
  readonly id: string;
  readonly theme: string;
  readonly sizeUsd: number;
  readonly eventId?: string | null;
  readonly macroCluster?: string | null;
}

export interface ClusterExposureInput {
  readonly openPositions: readonly ExposureNode[];
  readonly candidate: ExposureNode;
  readonly candidateWeight?: number;
  readonly maxEffectiveCount?: number;
  readonly maxClusterExposureUsd?: number;
  readonly pairCorrelations?: Readonly<Record<string, number>>;
}

export interface ClusterExposureVerdict {
  readonly allowed: boolean;
  readonly cluster: string | null;
  readonly effectiveCount: number;
  readonly effectiveExposureUsd: number;
  readonly maxEffectiveCount: number;
  readonly maxClusterExposureUsd: number;
  readonly connectedIds: readonly string[];
  readonly reason: string;
}

const MACRO_CLUSTER_RULES: ReadonlyArray<{ readonly cluster: string; readonly re: RegExp }> = [
  {
    cluster: 'us-macro',
    re: /(?:^|[-_\s])(fed|fomc|cpi|pce|gdp|inflation|recession|rates?|treasury|yield|payroll|unemployment|macro|central[-_]?banks?|us[-_]?fiscal|shutdown|debt[-_]?ceiling)(?:$|[-_\s])/i,
  },
  {
    cluster: 'us-politics',
    re: /(?:^|[-_\s])(trump|biden|harris|vance|election|senate|house|congress|gop|democrat|tariff|white[-_]?house|scotus|us[-_]?pol|politics)(?:$|[-_\s])/i,
  },
  {
    cluster: 'crypto-beta',
    re: /(?:^|[-_\s])(btc|bitcoin|eth|ethereum|sol|solana|xrp|doge|crypto|altcoin|defi|stablecoin|memecoin|perp)(?:$|[-_\s])/i,
  },
  {
    cluster: 'geopolitics',
    re: /(?:^|[-_\s])(iran|israel|gaza|ukraine|russia|china|taiwan|nato|war|ceasefire|strike|sanction|oil|opec|geopolit|middle[-_]?east)(?:$|[-_\s])/i,
  },
  {
    cluster: 'ai-tech',
    re: /(?:^|[-_\s])(openai|anthropic|claude|gpt|gemini|nvidia|nvda|ai|agi|llm|gpu|semiconductor|tsmc|tech)(?:$|[-_\s])/i,
  },
];

const r2 = (n: number): number => Math.round(n * 100) / 100;

export function resolveMacroCluster(themeOrText: string): string | null {
  const norm = String(themeOrText ?? '').trim().toLowerCase();
  if (!norm) return null;
  for (const rule of MACRO_CLUSTER_RULES) {
    if (rule.re.test(norm)) return rule.cluster;
  }
  return null;
}

function edgeWeight(
  a: ExposureNode,
  b: ExposureNode,
  pairCorrelations?: Readonly<Record<string, number>>,
): number {
  const evA = (a.eventId ?? '').trim().toLowerCase();
  const evB = (b.eventId ?? '').trim().toLowerCase();
  if (evA && evB && evA === evB) return 1.0;

  const thA = a.theme.trim().toLowerCase();
  const thB = b.theme.trim().toLowerCase();
  if (thA && thB && thA === thB) return 1.0;

  if (pairCorrelations) {
    const key1 = `${a.id}|${b.id}`;
    const key2 = `${b.id}|${a.id}`;
    const corr = pairCorrelations[key1] ?? pairCorrelations[key2];
    if (typeof corr === 'number' && Number.isFinite(corr) && corr >= 0.65) {
      return Math.min(1.0, Math.max(0.5, r2(corr)));
    }
  }

  const clA = a.macroCluster ?? resolveMacroCluster(thA);
  const clB = b.macroCluster ?? resolveMacroCluster(thB);
  if (clA && clB && clA === clB) return 0.75;

  return 0;
}

export function evaluateClusterExposure(input: ClusterExposureInput): ClusterExposureVerdict {
  const maxEffectiveCount = input.maxEffectiveCount ?? 3.0;
  const maxClusterExposureUsd = input.maxClusterExposureUsd ?? 90;
  const cand = input.candidate;
  const candCluster = cand.macroCluster ?? resolveMacroCluster(cand.theme);

  let effectiveCount =
    typeof input.candidateWeight === 'number' && Number.isFinite(input.candidateWeight) && input.candidateWeight > 0
      ? input.candidateWeight
      : 1.0;
  let effectiveExposureUsd = Math.max(0, Number.isFinite(cand.sizeUsd) ? cand.sizeUsd : 0);
  const connectedIds: string[] = [];

  for (const pos of input.openPositions) {
    if (!pos || pos.id === cand.id) continue;
    const w = edgeWeight(cand, pos, input.pairCorrelations);
    if (w <= 0) continue;
    effectiveCount += w;
    effectiveExposureUsd += Math.max(0, Number.isFinite(pos.sizeUsd) ? pos.sizeUsd : 0) * w;
    connectedIds.push(pos.id);
  }

  const roundedCount = r2(effectiveCount);
  const roundedUsd = r2(effectiveExposureUsd);

  if (roundedCount > maxEffectiveCount + 1e-6) {
    return {
      allowed: false,
      cluster: candCluster,
      effectiveCount: roundedCount,
      effectiveExposureUsd: roundedUsd,
      maxEffectiveCount,
      maxClusterExposureUsd,
      connectedIds,
      reason: `Cluster exposure count ${roundedCount.toFixed(2)} > ${maxEffectiveCount.toFixed(2)} (cluster=${candCluster ?? cand.theme}, connected=${connectedIds.length})`,
    };
  }

  if (roundedUsd > maxClusterExposureUsd + 1e-6) {
    return {
      allowed: false,
      cluster: candCluster,
      effectiveCount: roundedCount,
      effectiveExposureUsd: roundedUsd,
      maxEffectiveCount,
      maxClusterExposureUsd,
      connectedIds,
      reason: `Cluster effective exposure $${roundedUsd.toFixed(2)} > $${maxClusterExposureUsd.toFixed(2)} (cluster=${candCluster ?? cand.theme})`,
    };
  }

  return {
    allowed: true,
    cluster: candCluster,
    effectiveCount: roundedCount,
    effectiveExposureUsd: roundedUsd,
    maxEffectiveCount,
    maxClusterExposureUsd,
    connectedIds,
    reason: `Cluster OK (${candCluster ?? cand.theme}: count=${roundedCount.toFixed(2)}/${maxEffectiveCount}, usd=$${roundedUsd.toFixed(2)}/$${maxClusterExposureUsd})`,
  };
}
