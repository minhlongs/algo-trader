#!/usr/bin/env node
/**
 * colab-speed-bench.mjs — Read-Only Cold vs Warm Latency & Prefix-Cache Benchmark (< 115 LOC).
 *
 * Measures end-to-end latency, effective output tok/s, and Anthropic prefix-cache hit rate against
 * the active `qwen-code` endpoint (`http://127.0.0.1:20129/api` -> Colab GPU).
 * Strictly never prints API tokens or secrets.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function loadEndpointConfig() {
  const settingsPath = path.join(os.homedir(), '.local', 'share', 'qwen-code', 'claude-settings.json');
  if (!fs.existsSync(settingsPath)) {
    throw new Error(`Missing qwen-code settings at ${settingsPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const envMap = parsed.env || {};
  const baseUrl = String(process.env.QWEN_CODE_BASE_URL || envMap.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '');
  const token = String(process.env.QWEN_CODE_AUTH_TOKEN || envMap.ANTHROPIC_AUTH_TOKEN || '').trim();
  const model = String(process.env.QWEN_CODE_MODEL || parsed.model || 'qwen4-code');
  if (!baseUrl || !token) throw new Error('Missing baseUrl or auth token in qwen-code config');
  return { baseUrl, token, model };
}

async function runSample({ baseUrl, token, model, systemBlock, userText, maxTokens = 96 }) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'x-api-key': token,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: 0,
      system: [{ type: 'text', text: systemBlock, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: userText }],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const elapsedMs = performance.now() - t0;
  if (!res.ok) {
    return { ok: false, status: res.status, elapsedMs: Math.round(elapsedMs) };
  }
  const data = await res.json();
  const usage = data.usage || {};
  const outTokens = Number(usage.output_tokens || 0);
  const inTokens = Number(usage.input_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const cacheCreate = Number(usage.cache_creation_input_tokens || 0);
  const tokPerSec = elapsedMs > 0 ? Number(((outTokens / elapsedMs) * 1000).toFixed(1)) : 0;
  return {
    ok: true,
    status: res.status,
    elapsedMs: Math.round(elapsedMs),
    inTokens,
    outTokens,
    cacheRead,
    cacheCreate,
    tokPerSec,
  };
}

async function main() {
  const cfg = loadEndpointConfig();
  const cIdx = process.argv.indexOf('--concurrency');
  const concurrency = cIdx >= 0 ? Math.max(1, Math.min(4, Number(process.argv[cIdx + 1]) || 1)) : 1;

  const makePrefix = (lane) =>
    Array.from(
      { length: 48 },
      (_, i) => `Lane ${lane} Rule ${i + 1}: Keep PolyKit v4 modules strictly under 200 LOC, zero any, deterministic OOS gates.`,
    ).join('\n');

  if (concurrency >= 2) {
    const lanes = Array.from({ length: concurrency }, (_, i) => i + 1);
    const tAll = performance.now();
    const coldRuns = await Promise.all(
      lanes.map((lane) =>
        runSample({
          ...cfg,
          systemBlock: makePrefix(lane),
          userText: `Lane ${lane} turn 1: reply with a 30-word deterministic test checklist.`,
        }),
      ),
    );
    const warmRuns = await Promise.all(
      lanes.map((lane) =>
        runSample({
          ...cfg,
          systemBlock: makePrefix(lane),
          userText: `Lane ${lane} turn 2: reply with a 30-word TypeScript strictness checklist.`,
        }),
      ),
    );
    const totalWallMs = Math.round(performance.now() - tAll);
    const warmHitPcts = warmRuns.map((r) => {
      const denom = (r.inTokens || 0) + (r.cacheRead || 0);
      return denom > 0 ? Number(((r.cacheRead / denom) * 100).toFixed(1)) : null;
    });
    console.log(
      JSON.stringify(
        { endpoint: cfg.baseUrl, model: cfg.model, concurrency, totalWallMs, coldRuns, warmRuns, warmHitPcts },
        null,
        2,
      ),
    );
    return;
  }

  const sharedPrefix = makePrefix(1);
  const cold = await runSample({
    ...cfg,
    systemBlock: sharedPrefix,
    userText: 'Reply with a concise 40-word checklist for validating deterministic unit tests.',
  });
  const warm = await runSample({
    ...cfg,
    systemBlock: sharedPrefix,
    userText: 'Reply with a concise 40-word checklist for validating TypeScript strictness.',
  });

  const summary = {
    endpoint: cfg.baseUrl,
    model: cfg.model,
    cold,
    warm,
    speedupWarmVsCold:
      cold.ok && warm.ok && warm.elapsedMs > 0
        ? Number((cold.elapsedMs / warm.elapsedMs).toFixed(2))
        : null,
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(`[colab-speed-bench] ERROR: ${err?.message || err}`);
  process.exit(1);
});
