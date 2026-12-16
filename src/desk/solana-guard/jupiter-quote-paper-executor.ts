import type {
  FetchLike,
  JupiterPaperFill,
  SolanaGuardConfig,
} from './solana-guard-types';

export const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_DECIMALS = 6;
const JUPITER_QUOTE_URL = 'https://quote-api.jup.ag/v6/quote';
const DEFAULT_SOL_PRICE_USD = 150;
const REACTION_DELAY_SLIPPAGE_PCT_PER_SEC = 0.15;
const MAX_REACTION_DELAY_SLIPPAGE_PCT = 25;

interface JupiterQuoteResponse {
  inAmount?: string;
  outAmount?: string;
  priceImpactPct?: string | number;
}

export interface JupiterQuotePaperExecutorOptions {
  fetchFn?: FetchLike;
  solPriceUsd?: number;
  slippageBps?: number;
  timeoutMs?: number;
}

export class JupiterQuotePaperExecutor {
  private readonly fetchFn: FetchLike;
  private readonly solPriceUsd: number;
  private readonly slippageBps: number;
  private readonly timeoutMs: number;

  constructor(options: JupiterQuotePaperExecutorOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.solPriceUsd = options.solPriceUsd ?? DEFAULT_SOL_PRICE_USD;
    this.slippageBps = options.slippageBps ?? 100;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async simulateBuy(params: {
    mint: string;
    ticketUsd: number;
    screenPriceUsd: number;
    tokenDecimals?: number;
    config: Readonly<SolanaGuardConfig>;
  }): Promise<JupiterPaperFill> {
    const decimals = params.tokenDecimals ?? 6;
    const usdcAtomic = Math.max(1, Math.round(params.ticketUsd * 10 ** USDC_DECIMALS));
    const quote = await this.fetchQuote(SOLANA_USDC_MINT, params.mint, usdcAtomic);

    const outRaw = Number(quote.outAmount ?? '0');
    if (!Number.isFinite(outRaw) || outRaw <= 0) {
      throw new Error(`Invalid Jupiter BUY quote outAmount for ${params.mint}`);
    }

    const tokenAmount = outRaw / 10 ** decimals;
    const priceImpactPct = Math.abs(Number(quote.priceImpactPct ?? 0)) * 100;
    const priorityFeeSol = params.config.priorityFeeSol;
    const priorityFeeUsd = priorityFeeSol * this.solPriceUsd;
    const effectivePriceUsd = (params.ticketUsd + priorityFeeUsd) / tokenAmount;

    return {
      side: 'BUY',
      mint: params.mint,
      notionalUsd: params.ticketUsd,
      screenPriceUsd: params.screenPriceUsd,
      effectivePriceUsd,
      tokenAmount,
      priceImpactPct,
      reactionDelaySlippagePct: 0,
      priorityFeeSol,
      priorityFeeUsd,
      quotedAt: new Date().toISOString(),
    };
  }

  async simulateSell(params: {
    mint: string;
    tokenAmount: number;
    screenPriceUsd: number;
    tokenDecimals?: number;
    config: Readonly<SolanaGuardConfig>;
  }): Promise<JupiterPaperFill> {
    const decimals = params.tokenDecimals ?? 6;
    const tokenAtomic = Math.max(1, Math.round(params.tokenAmount * 10 ** decimals));
    const quote = await this.fetchQuote(params.mint, SOLANA_USDC_MINT, tokenAtomic);

    const outUsdcRaw = Number(quote.outAmount ?? '0');
    if (!Number.isFinite(outUsdcRaw) || outUsdcRaw <= 0) {
      throw new Error(`Invalid Jupiter SELL quote outAmount for ${params.mint}`);
    }

    const quotedUsdc = outUsdcRaw / 10 ** USDC_DECIMALS;
    const priceImpactPct = Math.abs(Number(quote.priceImpactPct ?? 0)) * 100;
    const reactionDelaySlippagePct = Math.min(
      MAX_REACTION_DELAY_SLIPPAGE_PCT,
      Math.max(0, params.config.reactionDelaySec * REACTION_DELAY_SLIPPAGE_PCT_PER_SEC),
    );
    const priorityFeeSol = params.config.priorityFeeSol;
    const priorityFeeUsd = priorityFeeSol * this.solPriceUsd;

    const delayedUsdc = quotedUsdc * (1 - reactionDelaySlippagePct / 100);
    const netProceedsUsd = Math.max(0, delayedUsdc - priorityFeeUsd);
    const effectivePriceUsd = netProceedsUsd / params.tokenAmount;

    return {
      side: 'SELL',
      mint: params.mint,
      notionalUsd: netProceedsUsd,
      screenPriceUsd: params.screenPriceUsd,
      effectivePriceUsd,
      tokenAmount: params.tokenAmount,
      priceImpactPct,
      reactionDelaySlippagePct,
      priorityFeeSol,
      priorityFeeUsd,
      quotedAt: new Date().toISOString(),
    };
  }

  private async fetchQuote(
    inputMint: string,
    outputMint: string,
    amountAtomic: number,
  ): Promise<JupiterQuoteResponse> {
    const url = new URL(JUPITER_QUOTE_URL);
    url.searchParams.set('inputMint', inputMint);
    url.searchParams.set('outputMint', outputMint);
    url.searchParams.set('amount', String(amountAtomic));
    url.searchParams.set('slippageBps', String(this.slippageBps));

    const resp = await this.fetchFn(url.toString(), {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!resp.ok) {
      throw new Error(`Jupiter Quote API error: HTTP ${resp.status}`);
    }
    return (await resp.json()) as JupiterQuoteResponse;
  }
}
