/**
 * qk-poly-tearsheet.mjs — 1-Command Institutional Proof-of-Edge Tearsheet CLI (`<= 140 LOC`).
 *
 * Reads `paper_trades_v3` read-only via Node 22+ `node:sqlite` (zero write locks),
 * invokes `buildPolyTearsheetBundle` from standalone `poly-daemon-bundle.mjs` (OTA)
 * or dev TS sources, and writes `tearsheet-latest.{json,md,html}`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function resolveDefaultPaperDbPath(env = process.env) {
  if (env.PAPER_TRADES_DB && fs.existsSync(env.PAPER_TRADES_DB)) return env.PAPER_TRADES_DB;
  const home = env.HOME || os.homedir();
  const candidates = [
    path.join(home, 'algo-trader', 'data', 'paper-trades.db'),
    path.join(home, 'projects', 'quantkit-algo-trader', 'data', 'paper-trades.db'),
    path.join(REPO_ROOT, 'data', 'paper-trades.db'),
    path.join(home, '.local', 'share', 'polykit-metal', 'paper-trades.db'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

export function readPaperTradeRowsReadOnly(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='paper_trades_v3'").get();
    if (!hasTable) return [];
    const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => String(c.name)));
    const sel = (name, fallback = 'NULL') => (cols.has(name) ? name : `${fallback} AS ${name}`);
    const sql = `SELECT ${[
      sel('id'), sel('market_id'), sel('side', "'YES'"), sel('size_usd', '0'),
      sel('entry_price', '0'), sel('exit_price'), sel('pnl'),
      sel('strategy', "'unknown'"), sel('source', "'paper'"), sel('confidence', '0'),
      sel('status', "'open'"), sel('created_at', '0'), sel('closed_at'),
      sel('resolution_source'), sel('resolved_outcome'), sel('est_prob'),
      sel('thesis'), sel('theme'), sel('taker_fee', '0'), sel('slippage_bps', '0'),
      sel('venue', "'polymarket'"), sel('mode', "'active'"),
      sel('mtm_price'), sel('mtm_pnl'), sel('clv_bps'), sel('mtm_updated_at'), sel('exit_reason'),
    ].join(', ')} FROM paper_trades_v3 ORDER BY created_at ASC`;
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

async function loadTearsheetBuilder() {
  const bundled = path.join(REPO_ROOT, 'scripts', 'polykit-metal', 'poly-daemon-bundle.mjs');
  if (fs.existsSync(bundled)) {
    const mod = await import(pathToFileURL(bundled).href);
    if (typeof mod.buildPolyTearsheetBundle === 'function') return mod.buildPolyTearsheetBundle;
  }
  const tsPath = path.join(REPO_ROOT, 'src', 'desk', 'paper-recorder', 'poly-tearsheet-exporter.ts');
  if (fs.existsSync(tsPath)) {
    const mod = await import(pathToFileURL(tsPath).href);
    if (typeof mod.buildPolyTearsheetBundle === 'function') return mod.buildPolyTearsheetBundle;
  }
  throw new Error('poly_tearsheet_builder_unavailable');
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export async function runPolyTearsheetCli({
  dbPath,
  outDir,
  mode = 'all',
  initialBankrollUsd = 1000,
  env = process.env,
  nowMs = Date.now(),
  builderFn,
} = {}) {
  const resolvedDb = dbPath || resolveDefaultPaperDbPath(env);
  const home = env.HOME || os.homedir();
  const targetDir = outDir || path.join(env.POLYKIT_STATE_DIR || path.join(home, '.local', 'share', 'polykit-metal'), 'reports');
  const rows = readPaperTradeRowsReadOnly(resolvedDb);
  const buildFn = builderFn || (await loadTearsheetBuilder());
  const bundle = buildFn(rows, { mode, initialBankrollUsd, nowMs });

  const jsonPath = path.join(targetDir, 'tearsheet-latest.json');
  const mdPath = path.join(targetDir, 'tearsheet-latest.md');
  const htmlPath = path.join(targetDir, 'tearsheet-latest.html');
  writeAtomic(jsonPath, `${JSON.stringify(bundle.report.json, null, 2)}\n`);
  writeAtomic(mdPath, `${bundle.report.markdown}\n`);
  writeAtomic(htmlPath, `${bundle.report.html}\n`);

  const summary = bundle.report.json.sections?.['summary-metrics'] || bundle.report.json.sections?.summaryMetrics || {};
  const tradeForensics = bundle.report.json.sections?.['trade-forensics'] || bundle.report.json.sections?.tradeForensics || {};
  const dd = bundle.report.json.sections?.drawdown || {};

  return {
    ok: true,
    dbPath: resolvedDb,
    mode,
    counts: bundle.counts,
    metrics: {
      sharpeRatio: Number(summary.sharpeRatio ?? 0),
      sortinoRatio: Number(summary.sortinoRatio ?? 0),
      maxDrawdownPct: Number(dd.maxDrawdown ?? 0) * 100,
      profitFactor: Number(tradeForensics.profitFactor ?? 0),
      winRatePct: Number(tradeForensics.winRate ?? 0) * 100,
      deflatedSharpePValue: summary.deflatedSharpePValue ?? null,
    },
    armInsights: bundle.armInsights,
    files: { jsonPath, mdPath, htmlPath },
  };
}

export function formatPolyTearsheetLines(res) {
  const c = res.counts;
  const m = res.metrics;
  const lines = [
    `[POLYKIT TEARSHEET] mode=${res.mode} · ActiveClosed=${c.activeClosed} · ShadowClosed=${c.shadowClosed} (${c.wins}W/${c.losses}L) · Open=${c.openRows}`,
    `  Sharpe=${m.sharpeRatio.toFixed(2)} · Sortino=${m.sortinoRatio.toFixed(2)} · MaxDD=${m.maxDrawdownPct.toFixed(2)}% · WinRate=${m.winRatePct.toFixed(1)}% · PF=${m.profitFactor.toFixed(2)}`,
  ];
  if (Array.isArray(res.armInsights) && res.armInsights.length > 0) {
    lines.push('  Per-Arm Insights (BinaryMarketBrierClvScorer):');
    for (const a of res.armInsights.slice(0, 6)) {
      const b = a.avgBrierScore !== null && a.avgBrierScore !== undefined ? a.avgBrierScore.toFixed(4) : 'n/a';
      const clv = a.avgClvBps !== null && a.avgClvBps !== undefined ? `${a.avgClvBps >= 0 ? '+' : ''}${a.avgClvBps.toFixed(1)}bp` : 'n/a';
      lines.push(`    - ${a.sourceModel}: scored=${a.scoredInsights} active=${a.activeInsights} Brier=${b} CLV=${clv} Hit=${(a.hitRate * 100).toFixed(1)}%`);
    }
  }
  lines.push(`  Saved: ${res.files.jsonPath} (+ .md, .html)`);
  return lines;
}
