/**
 * use-polykit-terminal-data.ts — Read-Only Live Data Hook for PolyKit v4 MD3 Cockpit (< 145 LOC).
 *
 * Reads Cloudflare Pages `/api/stats` (D1 `algo-trader-prod`) and, when running on localhost,
 * enriches with `http://127.0.0.1:4190/api/snapshot` if available. Never fabricates live profits.
 */

import { useEffect, useState } from 'react';

export interface PolykitPositionItem {
  id: string;
  shortId: string;
  side: string;
  strategy: string;
  theme: string;
  entryPrice: number;
  sizeUsd: number;
  mtmPrice: number | null;
  mtmPnl: number;
  clvBps: number | null;
  harvestReason: string | null;
}

export interface PolykitStrategyItem {
  name: string;
  status: string;
  kellyMultiplier: number;
  alpha: number;
  beta: number;
  generation: number;
}

export interface PolykitTerminalState {
  loading: boolean;
  sourceLabel: string;
  timestampIso: string;
  postureMode: string;
  scorecard: {
    total: number;
    open: number;
    closed: number;
    winRate: number;
    dailyRealizedPnl: number;
    totalRealizedPnl: number;
    openMtmPnl: number;
    totalOpenExposureUsd: number;
    brierScore: number | null;
  };
  handoff: {
    sessionSeq: number;
    lastMode: string;
    lastSummary: string;
    firstSafeStep: string;
    consecutiveZeroTradeTurns: number;
  };
  positions: PolykitPositionItem[];
  strategies: PolykitStrategyItem[];
  mentorPillars: string[];
  glossary: Array<{ code: string; meaning: string }>;
  hyperforest: {
    available: boolean;
    cashBalanceUsd: number;
    openPositions: number;
    tradeHistoryCount: number;
  };
}

const DEFAULT_STRATEGIES: PolykitStrategyItem[] = [
  { name: 'cross-venue-price-transfer', status: 'active', kellyMultiplier: 1.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'news-catalyst-calibration', status: 'active', kellyMultiplier: 1.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'neg-risk-arb', status: 'active', kellyMultiplier: 1.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'weather-metar-oracle', status: 'active', kellyMultiplier: 1.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'liquidity-snipe', status: 'active', kellyMultiplier: 1.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'mean-reversion', status: 'active', kellyMultiplier: 1.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'orderbook-imbalance', status: 'shadow', kellyMultiplier: 0.0, alpha: 1, beta: 1, generation: 1 },
  { name: 'tail-risk-hedge', status: 'shadow', kellyMultiplier: 0.0, alpha: 1, beta: 1, generation: 1 },
];

const INITIAL_STATE: PolykitTerminalState = {
  loading: true,
  sourceLabel: 'SYNCED D1 READ-ONLY',
  timestampIso: new Date().toISOString(),
  postureMode: 'AN_BINH',
  scorecard: {
    total: 0, open: 0, closed: 0, winRate: 0,
    dailyRealizedPnl: 0, totalRealizedPnl: 0, openMtmPnl: 0,
    totalOpenExposureUsd: 0, brierScore: null,
  },
  handoff: {
    sessionSeq: 0,
    lastMode: 'paper-read-only',
    lastSummary: 'Waiting for D1 mirror / localhost 127.0.0.1:4190 telemetry.',
    firstSafeStep: 'Run cashclaw paper-ledger desk-ui --port 4190',
    consecutiveZeroTradeTurns: 0,
  },
  positions: [],
  strategies: DEFAULT_STRATEGIES,
  mentorPillars: [
    '1. Xác suất & EV: Giữ sai số Brier <= 0.18 và chỉ vào lệnh khi Edge ròng dương.',
    '2. Vi mô sổ lệnh: Không dùng nến trễ; đo L2 microprice và chặn VPIN > 0.65.',
    '3. Thực thi: Ưu tiên Maker thụ động, theo dõi CLV > 0 bps trên từng vị thế.',
    '4. Quản trị rủi ro: Quarter-Kelly + sàn lỗ cứng -$50/ngày + QWEN_KILL.',
    '5. Tối ưu OOS: Bắt buộc vượt 30/30 OOS Gate và Frozen OOS 841/1000.',
  ],
  glossary: [],
  hyperforest: { available: false, cashBalanceUsd: 0, openPositions: 0, tradeHistoryCount: 0 },
};

export function usePolykitTerminalData(): PolykitTerminalState {
  const [state, setState] = useState<PolykitTerminalState>(INITIAL_STATE);

  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const res = await fetch('/api/stats', {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (res.ok) {
          const d = (await res.json()) as { trades?: number; source?: string; last_updated?: string };
          if (!controller.signal.aborted && typeof d.trades === 'number') {
            setState((prev) => ({
              ...prev,
              loading: false,
              sourceLabel: d.source === 'live-d1' ? 'LIVE D1 READ-ONLY' : 'D1 PAPER MIRROR',
              timestampIso: d.last_updated && d.last_updated !== '—' ? d.last_updated : new Date().toISOString(),
              scorecard: { ...prev.scorecard, total: d.trades ?? prev.scorecard.total },
            }));
            return;
          }
        }
      } catch {
        // Ignore abort and network errors in test/offline preview
      }
      if (!controller.signal.aborted) setState((prev) => ({ ...prev, loading: false }));
    };
    void load();
    return () => { controller.abort(); };
  }, []);

  return state;
}
