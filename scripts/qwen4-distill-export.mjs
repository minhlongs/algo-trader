#!/usr/bin/env node
/**
 * qwen4-distill-export.mjs — Gated MLX LoRA Dataset Exporter (hard-blocked below N >= 300 unique settled events).
 *
 * Reads settled trades from SQLite paper-trades.db, deduplicates NegRisk sister markets via canonical event_id,
 * checks MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS (300), and exports chat JSONL only when readiness gate passes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEventDedupeKey } from '../src/desk/paper-recorder/poly-rea-fast-fail.ts';
import { MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS } from '../src/desk/paper-recorder/poly-qwen-distill-gate.ts';

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function main() {
  const defaultDb = process.env.POLY_PAPER_DB || process.env.PAPER_TRADES_DB || path.join(process.cwd(), 'data', 'paper-trades.db');
  const dbPath = getArg('--db', defaultDb);
  const outPath = getArg('--out', '');

  if (!fs.existsSync(dbPath)) {
    console.log(JSON.stringify({ ok: false, reason: 'db_not_found', dbPath }));
    process.exit(0);
  }

  const db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 3000 });
  try {
    const rows = db.prepare(`
      SELECT id, market_id, side, entry_price, est_prob, strategy, resolution_source, resolved_outcome, clv_bps, pnl, thesis
      FROM paper_trades_v3
      WHERE resolved_outcome IN ('YES', 'NO')
      ORDER BY created_at ASC
    `).all();

    const byEvent = new Map();
    for (const r of rows) {
      const key = normalizeEventDedupeKey(r);
      if (!byEvent.has(key)) byEvent.set(key, r);
    }

    const uniqueCount = byEvent.size;
    const ready = uniqueCount >= MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS;
    const needed = Math.max(0, MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS - uniqueCount);

    if (!ready) {
      console.log(JSON.stringify({
        ok: true,
        exported: false,
        readyForMlxLora: false,
        uniqueSettledEvents: uniqueCount,
        required: MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS,
        needed,
        reason: `Blocked MLX LoRA export to prevent overfitting: ${uniqueCount}/${MLX_LORA_MIN_UNIQUE_SETTLED_EVENTS} unique settled events`,
      }));
      return;
    }

    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const lines = [...byEvent.values()].map((r) => JSON.stringify({
        messages: [
          { role: 'system', content: 'Calibrated Polymarket outcome & CLV estimator. Output compact JSON.' },
          { role: 'user', content: `Strategy: ${r.strategy} | Side: ${r.side} | Entry: ${r.entry_price} | Thesis: ${String(r.thesis || '').slice(0, 300)}` },
          { role: 'assistant', content: JSON.stringify({ resolved_outcome: r.resolved_outcome, clv_bps: r.clv_bps ?? null, profitable: Number(r.pnl ?? 0) > 0 }) },
        ],
      }));
      fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
    }

    console.log(JSON.stringify({
      ok: true,
      exported: Boolean(outPath),
      readyForMlxLora: true,
      uniqueSettledEvents: uniqueCount,
      outPath: outPath || null,
    }));
  } finally {
    db.close();
  }
}

main();
