import {
  evaluateFailClosedGate,
  type FailClosedGateResult,
  type GateRule,
} from '../guard-core';
import type {
  DexScreenerCandidate,
  DexScreenerPair,
  DoorEvaluationInput,
  FetchLike,
  RugCheckHolder,
  RugCheckKnownAccount,
  RugCheckReport,
  SolanaGuardConfig,
} from './solana-guard-types';

const EXCLUDED_ACCOUNT_TYPES = new Set(['AMM', 'LOCKER']);

type RugCheckReportWithNestedToken = RugCheckReport & {
  token?: {
    mintAuthority?: string | null;
    freezeAuthority?: string | null;
  };
};

export function filterNonPoolTopHolders(
  topHolders: readonly RugCheckHolder[],
  knownAccounts: Readonly<Record<string, RugCheckKnownAccount>> = {},
): RugCheckHolder[] {
  return topHolders.filter((holder) => {
    const byAddress = knownAccounts[holder.address]?.type?.toUpperCase();
    const byOwner = holder.owner
      ? knownAccounts[holder.owner]?.type?.toUpperCase()
      : undefined;
    if (byAddress && EXCLUDED_ACCOUNT_TYPES.has(byAddress)) {
      return false;
    }
    if (byOwner && EXCLUDED_ACCOUNT_TYPES.has(byOwner)) {
      return false;
    }
    return true;
  });
}

export function buildDoorInputFromReports(
  report: RugCheckReport,
  pair: DexScreenerPair | null,
  nowMs: number = Date.now(),
): DoorEvaluationInput {
  const filteredTopHolders = filterNonPoolTopHolders(
    report.topHolders ?? [],
    report.knownAccounts ?? {},
  );
  const top10Slice = filteredTopHolders.slice(0, 10);
  const top10HoldPct =
    report.topHolders !== undefined &&
    top10Slice.length > 0 &&
    top10Slice.every((h) => Number.isFinite(h.pct))
      ? top10Slice.reduce((sum, h) => sum + h.pct, 0)
      : null;

  const creator = report.creator?.trim() || null;
  const devHoldPct =
    report.devHoldPct !== undefined
      ? report.devHoldPct
      : creator && report.topHolders !== undefined
        ? filteredTopHolders
            .filter((h) => h.owner === creator || h.address === creator)
            .reduce((sum, h) => sum + (Number.isFinite(h.pct) ? h.pct : 0), 0)
        : null;

  const marketLpLocked = report.markets?.[0]?.lp?.lpLockedPct;
  const lpLockedPct =
    report.lpLockedPct !== undefined
      ? report.lpLockedPct
      : marketLpLocked !== undefined
        ? marketLpLocked
        : null;

  const dangerRiskCount =
    report.risks !== undefined
      ? report.risks.filter((r) => r.level.toLowerCase() === 'danger').length
      : null;

  const priceUsd =
    pair?.priceUsd !== undefined ? Number(pair.priceUsd) : null;
  const liquidityUsd = pair?.liquidity?.usd ?? null;
  const volume24hUsd = pair?.volume?.h24 ?? null;
  const buysH1 = pair?.txns?.h1?.buys;
  const sellsH1 = pair?.txns?.h1?.sells;
  const txnsH1Count =
    buysH1 !== undefined && sellsH1 !== undefined ? buysH1 + sellsH1 : null;
  const buySellRatioH1 =
    buysH1 !== undefined && sellsH1 !== undefined
      ? sellsH1 === 0
        ? 0
        : buysH1 / sellsH1
      : null;
  const fdvToLiquidityRatio =
    pair?.fdv !== undefined &&
    liquidityUsd !== null &&
    liquidityUsd > 0
      ? pair.fdv / liquidityUsd
      : null;

  const ageMinutes =
    pair?.pairCreatedAt !== undefined
      ? Math.max(0, (nowMs - pair.pairCreatedAt) / 60_000)
      : null;
  const ageHours = ageMinutes !== null ? ageMinutes / 60 : null;

  const nestedToken = (report as RugCheckReportWithNestedToken).token;
  const rawMintAuthority =
    nestedToken?.mintAuthority !== undefined
      ? nestedToken.mintAuthority
      : report.mintAuthority;
  const rawFreezeAuthority =
    nestedToken?.freezeAuthority !== undefined
      ? nestedToken.freezeAuthority
      : report.freezeAuthority;

  return {
    mint: report.mint,
    symbol: pair?.baseToken?.symbol ?? report.tokenMeta?.symbol,
    mintAuthorityRevoked:
      rawMintAuthority === undefined ? null : rawMintAuthority === null,
    freezeAuthorityRevoked:
      rawFreezeAuthority === undefined ? null : rawFreezeAuthority === null,
    creator,
    mutableMetadata:
      report.tokenMeta?.mutable !== undefined ? report.tokenMeta.mutable : null,
    rugcheckDangerRiskCount: dangerRiskCount,
    graphInsidersDetected:
      report.graphInsidersDetected !== undefined
        ? report.graphInsidersDetected
        : null,
    lpLockedPct,
    devHoldPct,
    top10HoldPct,
    liquidityUsd,
    ageMinutes,
    ageHours,
    priceUsd,
    volume24hUsd,
    txnsH1Count,
    buySellRatioH1,
    fdvToLiquidityRatio,
  };
}

export function buildSolanaDoorRules(
  config: Readonly<SolanaGuardConfig>,
): readonly GateRule<DoorEvaluationInput>[] {
  return [
    {
      id: 'mintAuthorityRevoked',
      description: 'Mint authority must be revoked',
      extractValue: (i) => i.mintAuthorityRevoked,
      evaluate: (i) => i.mintAuthorityRevoked === true,
    },
    {
      id: 'freezeAuthorityRevoked',
      description: 'Freeze authority must be revoked',
      extractValue: (i) => i.freezeAuthorityRevoked,
      evaluate: (i) => i.freezeAuthorityRevoked === true,
    },
    {
      id: 'creatorExists',
      description: 'Creator wallet must be present so DevWatch can monitor dev',
      extractValue: (i) => i.creator?.trim() ?? null,
      evaluate: (i) => typeof i.creator === 'string' && i.creator.trim().length > 0,
    },
    {
      id: 'notMutableMetadata',
      description: 'Token metadata must be immutable',
      extractValue: (i) => i.mutableMetadata,
      evaluate: (i) => i.mutableMetadata === false,
    },
    {
      id: 'noRugcheckDangerRisks',
      description: 'RugCheck danger risk count must be zero',
      extractValue: (i) => i.rugcheckDangerRiskCount,
      evaluate: (i) => (i.rugcheckDangerRiskCount ?? 1) === 0,
    },
    {
      id: 'notGraphInsidersDetected',
      description: 'No RugCheck graph insiders detected',
      extractValue: (i) => i.graphInsidersDetected,
      evaluate: (i) => (i.graphInsidersDetected ?? 1) === 0,
    },
    {
      id: 'lpLockedPct',
      description: `LP locked percentage >= ${config.minLpLockedPct}%`,
      extractValue: (i) => i.lpLockedPct,
      evaluate: (i) => (i.lpLockedPct ?? -1) >= config.minLpLockedPct,
    },
    {
      id: 'devHoldPct',
      description: `Dev holdings <= ${config.maxDevHoldPct}%`,
      extractValue: (i) => i.devHoldPct,
      evaluate: (i) => (i.devHoldPct ?? 101) <= config.maxDevHoldPct,
    },
    {
      id: 'top10HoldPct',
      description: `Non-pool top-10 holdings <= ${config.maxTop10HoldPct}%`,
      extractValue: (i) => i.top10HoldPct,
      evaluate: (i) => (i.top10HoldPct ?? 101) <= config.maxTop10HoldPct,
    },
    {
      id: 'liquidityUsd',
      description: `Liquidity >= $${config.minLiquidityUsd}`,
      extractValue: (i) => i.liquidityUsd,
      evaluate: (i) => (i.liquidityUsd ?? -1) >= config.minLiquidityUsd,
    },
    {
      id: 'ageMinutes',
      description: `Token age >= ${config.minAgeMinutes}m`,
      extractValue: (i) => i.ageMinutes,
      evaluate: (i) => (i.ageMinutes ?? -1) >= config.minAgeMinutes,
    },
    {
      id: 'ageHours',
      description: `Token age <= ${config.maxAgeHours}h`,
      extractValue: (i) => i.ageHours,
      evaluate: (i) => (i.ageHours ?? Number.POSITIVE_INFINITY) <= config.maxAgeHours,
    },
    {
      id: 'priceUsd',
      description: 'Price USD > 0',
      extractValue: (i) => i.priceUsd,
      evaluate: (i) => (i.priceUsd ?? 0) > 0,
    },
    {
      id: 'volume24hUsd',
      description: '24h volume USD > 0',
      extractValue: (i) => i.volume24hUsd,
      evaluate: (i) => (i.volume24hUsd ?? 0) > 0,
    },
    {
      id: 'txnsH1Count',
      description: '1h transaction count >= 10',
      extractValue: (i) => i.txnsH1Count,
      evaluate: (i) => (i.txnsH1Count ?? 0) >= 10,
    },
    {
      id: 'buySellRatioH1',
      description: '1h buy/sell ratio >= 0.4',
      extractValue: (i) => i.buySellRatioH1,
      evaluate: (i) => (i.buySellRatioH1 ?? 0) >= 0.4,
    },
    {
      id: 'fdvToLiquidityRatio',
      description: 'FDV to liquidity ratio <= 25',
      extractValue: (i) => i.fdvToLiquidityRatio,
      evaluate: (i) => (i.fdvToLiquidityRatio ?? Number.POSITIVE_INFINITY) <= 25,
    },
  ];
}

export function evaluateSolanaDoor(
  input: DoorEvaluationInput,
  config: Readonly<SolanaGuardConfig>,
): FailClosedGateResult {
  return evaluateFailClosedGate(input, buildSolanaDoorRules(config));
}

export async function fetchRugCheckReport(
  mint: string,
  fetchFn: FetchLike = fetch,
): Promise<RugCheckReport> {
  const resp = await fetchFn(
    `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`,
    { signal: AbortSignal.timeout(10_000) },
  );
  if (!resp.ok) {
    throw new Error(`RugCheck API error for ${mint}: HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as RugCheckReport;
  return { ...data, mint: data.mint || mint };
}

export async function fetchDexScreenerPair(
  mint: string,
  fetchFn: FetchLike = fetch,
): Promise<DexScreenerPair | null> {
  const resp = await fetchFn(
    `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`,
    { signal: AbortSignal.timeout(10_000) },
  );
  if (!resp.ok) {
    throw new Error(`DexScreener API error for ${mint}: HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { pairs?: DexScreenerPair[] };
  const solPairs = (data.pairs ?? []).filter((p) => p.chainId === 'solana');
  if (solPairs.length === 0) {
    return null;
  }
  solPairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  return solPairs[0] ?? null;
}

interface RawDexProfile {
  chainId?: string;
  tokenAddress?: string;
  description?: string;
}

export async function discoverDexScreenerCandidates(
  fetchFn: FetchLike = fetch,
): Promise<DexScreenerCandidate[]> {
  const endpoints: Array<{ url: string; source: DexScreenerCandidate['source'] }> = [
    {
      url: 'https://api.dexscreener.com/token-profiles/latest/v1',
      source: 'token-profiles',
    },
    {
      url: 'https://api.dexscreener.com/token-boosts/latest/v1',
      source: 'token-boosts',
    },
  ];

  const seen = new Set<string>();
  const candidates: DexScreenerCandidate[] = [];

  for (const endpoint of endpoints) {
    const resp = await fetchFn(endpoint.url, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      continue;
    }
    const items = (await resp.json()) as RawDexProfile[];
    if (!Array.isArray(items)) {
      continue;
    }
    for (const item of items) {
      if (item.chainId !== 'solana' || !item.tokenAddress) {
        continue;
      }
      if (seen.has(item.tokenAddress)) {
        continue;
      }
      seen.add(item.tokenAddress);
      candidates.push({
        mint: item.tokenAddress,
        description: item.description,
        source: endpoint.source,
      });
    }
  }

  return candidates;
}
