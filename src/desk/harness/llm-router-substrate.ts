/**
 * LlmRouter Substrate Adapter — bridges algo-trader's LlmRouter into the
 * HarnessSubstrate interface without spawning external CLI subprocesses.
 */

import type { ChatMessage, RouterRequest, RouterResponse } from '../../lib/llm-router-types';

export interface HarnessSubstrateRequest {
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  route?: 'chat' | 'qwenChat' | 'fastChat';
}

export interface HarnessSubstrateResponse {
  content: string;
  model: string;
  tokensUsed: number;
  latencyMs: number;
  costUsd: number;
}

export interface HarnessSubstrate {
  complete(request: HarnessSubstrateRequest): Promise<HarnessSubstrateResponse>;
}

export interface LlmRouterLike {
  chat(request: RouterRequest): Promise<RouterResponse>;
  qwenChat(request: RouterRequest): Promise<RouterResponse>;
  fastChat(request: RouterRequest): Promise<RouterResponse>;
}

/**
 * Wraps LlmRouter with conservative USD cost estimation per 1k tokens
 * (local MLX/Ollama defaults to $0; cloud fallback uses configured rate).
 */
export class LlmRouterSubstrate implements HarnessSubstrate {
  private readonly router: LlmRouterLike;
  private readonly cloudUsdPer1kTokens: number;

  constructor(router: LlmRouterLike, cloudUsdPer1kTokens = 0.003) {
    if (!Number.isFinite(cloudUsdPer1kTokens) || cloudUsdPer1kTokens < 0) {
      throw new RangeError(`Invalid cloudUsdPer1kTokens: ${String(cloudUsdPer1kTokens)}`);
    }
    this.router = router;
    this.cloudUsdPer1kTokens = cloudUsdPer1kTokens;
  }

  async complete(request: HarnessSubstrateRequest): Promise<HarnessSubstrateResponse> {
    const messages: ChatMessage[] = [
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: request.userPrompt },
    ];
    const routerReq: RouterRequest = {
      messages,
      maxTokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0.2,
    };

    const route = request.route ?? 'chat';
    const res =
      route === 'qwenChat'
        ? await this.router.qwenChat(routerReq)
        : route === 'fastChat'
          ? await this.router.fastChat(routerReq)
          : await this.router.chat(routerReq);

    const safeTokens =
      Number.isFinite(res.tokensUsed) && res.tokensUsed >= 0 ? res.tokensUsed : 0;
    const costUsd =
      res.provider === 'cloud' ? (safeTokens / 1000) * this.cloudUsdPer1kTokens : 0;

    return {
      content: res.content,
      model: res.model,
      tokensUsed: safeTokens,
      latencyMs: res.latencyMs,
      costUsd,
    };
  }
}
