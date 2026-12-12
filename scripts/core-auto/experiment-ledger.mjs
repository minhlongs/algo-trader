#!/usr/bin/env node
/**
 * experiment-ledger.mjs — Read-only SQLite + handoff KPI snapshotter (< 95 LOC).
 *
 * Appends one JSONL row to `data/experiment-ledger.jsonl` on every merged `qwen-code`
 * commit SHA, linking commit -> before/after 24h zero-trade streak, avg CLV bps,
 * settled Brier score, and modern closed PnL USD (10MB log rotation, read-only DB).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MAX_LEDGER_BYTES = 10 * 1024 * 1024;
const DAY_MS = 24 * 3_600_000;

export function snapshotLiveKpis(mainRoot, nowMs = Date.now()) {
  const out = {
    zeroTradeStreak: null,
    closedCount24h: 0,
    avgClvBps24h: null,
    closedBrier24h: null,
    modernClosedPnlUsd24h: 0,
  };
  try {
    const handoffPath = path.join(mainRoot, 'data', 'poly-next-input.json');
    if (fs.existsSync(handoffPath)) {
      const h = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
      if (Number.isFinite(Number(h?.consecutiveZeroTradeTurns))) {
        out.zeroTradeStreak = Number(h.consecutiveZeroTradeTurns);
      }
    }
  } catch {
    // Non-fatal handoff read
  }

  const dbPath = process.env.PAPER_TRADES_DB || path.join(mainRoot, 'data', 'paper-trades.db');
  if (!fs.existsSync(dbPath)) return out;
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const since = nowMs - DAY_MS;
    const rows = db
      .prepare(
        `SELECT pnl, clv_bps, est_prob, resolved_outcome
         FROM paper_trades_v3
         WHERE LOWER(status) = 'closed' AND COALESCE(mode, 'active') = 'active' AND closed_at >= ?`,
      )
      .all(since);
    out.closedCount24h = rows.length;
    let pnlSum = 0;
    let clvSum = 0;
    let clvN = 0;
    let brierSum = 0;
    let brierN = 0;
    for (const r of rows) {
      pnlSum += Number(r.pnl || 0);
      if (r.clv_bps != null && Number.isFinite(Number(r.clv_bps))) {
        clvSum += Number(r.clv_bps);
        clvN += 1;
      }
      const outcome = String(r.resolved_outcome || '').toUpperCase();
      const p = r.est_prob != null ? Number(r.est_prob) : NaN;
      if ((outcome === 'YES' || outcome === 'NO') && Number.isFinite(p) && p > 0 && p < 1) {
        const y = outcome === 'YES' ? 1 : 0;
        brierSum += (p - y) ** 2;
        brierN += 1;
      }
    }
    out.modernClosedPnlUsd24h = Number(pnlSum.toFixed(2));
    out.avgClvBps24h = clvN > 0 ? Math.round(clvSum / clvN) : null;
    out.closedBrier24h = brierN > 0 ? Number((brierSum / brierN).toFixed(4)) : null;
  } catch {
    // Non-fatal read-only telemetry
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return out;
}

export function appendExperimentLedger(mainRoot, entry, nowMs = Date.now()) {
  try {
    const dir = path.join(mainRoot, 'data');
    fs.mkdirSync(dir, { recursive: true });
    const ledgerPath = path.join(dir, 'experiment-ledger.jsonl');
    try {
      if (fs.existsSync(ledgerPath) && fs.statSync(ledgerPath).size >= MAX_LEDGER_BYTES) {
        fs.renameSync(ledgerPath, `${ledgerPath}.1`);
      }
    } catch { /* ignore rotation race */ }
    const liveKpis = snapshotLiveKpis(mainRoot, nowMs);
    const record = { ts: new Date(nowMs).toISOString(), ...entry, liveKpis24h: liveKpis };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    return ledgerPath;
  } catch {
    return null;
  }
}
