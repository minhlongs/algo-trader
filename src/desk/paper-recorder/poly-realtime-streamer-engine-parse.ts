/**
 * Brain-verdict parsing for the PolyKit real-time streamer engine
 * (EVERGREEN-MOD-POLY-REALTIME-STREAMER-ENGINE). Extracted verbatim from
 * poly-realtime-streamer-engine.ts: tolerant JSON extraction from raw Qwen 4
 * chat output (thinking-block + markdown-fence stripping) with strict
 * probability/confidence bounds and strategy-arm allow-list fallback.
 */
import { DEFAULT_STRATEGY_ARMS } from './strategy-tournament';
import type { BrainVerdict } from './poly-realtime-streamer-watch-types';

export function parseBrainVerdict(raw: string): BrainVerdict | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(s, e + 1)) as Record<string, unknown>;
    const probability = Number(parsed['probability']);
    const confidence = Number(parsed['confidence']);
    if (!Number.isFinite(probability) || probability <= 0.01 || probability >= 0.99) return null;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
    const validArms = new Set(DEFAULT_STRATEGY_ARMS.map((a) => a.name));
    const rawArm = typeof parsed['strategyArm'] === 'string' ? parsed['strategyArm'].trim().toLowerCase() : '';
    const strategyArm = validArms.has(rawArm) ? rawArm : 'catalyst-news-lag';
    const reasoning =
      typeof parsed['reasoning'] === 'string' && parsed['reasoning'].trim()
        ? parsed['reasoning'].trim().slice(0, 260)
        : 'Real-time Qwen 4 calibration';
    return { probability, confidence, strategyArm, reasoning };
  } catch {
    return null;
  }
}