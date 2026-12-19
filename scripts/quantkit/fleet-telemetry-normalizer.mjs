/**
 * fleet-telemetry-normalizer.mjs — Tier 1 Deterministic 3-Kit Telemetry Normalizer.
 *
 * Reads read-only snapshots from `~/.local/share/quantkit/fleet-telemetry/nodes/<nodeId>/`
 * and normalizes PolyKit, HyperForestKit, and CashClawKit failure & near-miss telemetry into
 * the Unified Event Schema with cross-node `dedupKey` support.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function hashEventId(parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonlSafe(filePath, maxLines = 2000) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    const tail = lines.slice(-maxLines);
    const rows = [];
    for (const line of tail) {
      try {
        rows.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function parseBinaryOutcome(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim().toUpperCase();
  if (s === 'YES' || s === '1') return 1;
  if (s === 'NO' || s === '0') return 0;
  return null;
}

function normalizePolyKit(nodeDir, meta, events) {
  const dbPath = path.join(nodeDir, 'paper-trades.db');
  const summary = { resolvedN: 0, wins: 0, realizedPnlUsd: 0, brierSum: 0, brierN: 0, clvSum: 0, clvN: 0 };

  if (fs.existsSync(dbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT id, market_id, strategy, side, mode, entry_price, est_prob, size_usd,
                  pnl, resolved_outcome, clv_bps, closed_at, created_at
             FROM paper_trades_v3
            WHERE status = 'closed'
            ORDER BY COALESCE(closed_at, created_at) DESC
            LIMIT 500`,
        )
        .all();

      for (const r of rows) {
        const pnl = Number(r.pnl ?? 0);
        const mode = String(r.mode || 'active').toLowerCase();
        const strategyArm = String(r.strategy || 'unknown');
        const marketId = String(r.market_id || r.id || 'unknown');
        const side = String(r.side || 'YES').toUpperCase();
        const tsMs = Number(r.closed_at || r.created_at || meta.exportedAtMs || Date.now());
        const clvBps = r.clv_bps !== null && r.clv_bps !== undefined ? Number(r.clv_bps) : null;
        const estProb = r.est_prob !== null && r.est_prob !== undefined ? Number(r.est_prob) : null;
        const outcome = parseBinaryOutcome(r.resolved_outcome);

        if (mode === 'active') {
          summary.resolvedN += 1;
          summary.realizedPnlUsd += pnl;
          if (pnl > 0) summary.wins += 1;
          if (estProb !== null && Number.isFinite(estProb) && (outcome === 0 || outcome === 1)) {
            summary.brierSum += (estProb - outcome) ** 2;
            summary.brierN += 1;
          }
          if (clvBps !== null && Number.isFinite(clvBps)) {
            summary.clvSum += clvBps;
            summary.clvN += 1;
          }
        }

        // Emit ALL closed trades (wins AND losses) so STAT_DRIFT CI95 tests true expectancy without selection bias
        const eventType = 'TRADE_CLOSED';
        events.push({
          schemaVersion: '1.0',
          eventId: hashEventId([meta.nodeId, 'polykit', String(r.id), eventType]),
          tsMs,
          nodeId: meta.nodeId,
          gitHeadSha: meta.gitHeadSha,
          kit: 'polykit',
          mode,
          eventType,
          severity: 'STAT_DRIFT',
          instrument: marketId,
          strategyArm,
          regimeBucket: 'POLY_MARKET',
          metrics: {
            pnlUsd: Number(pnl.toFixed(4)),
            notionalUsd: Number(r.size_usd ?? 0),
            clvBps,
            estProb,
            entryPrice: r.entry_price !== null ? Number(r.entry_price) : null,
            resolvedOutcome: outcome,
            side,
          },
          rootCauseTag: clvBps !== null && clvBps < -50 ? 'CALIBRATION_DRIFT' : pnl < 0 ? 'UNCLASSIFIED' : 'WIN',
          dedupKey: `polykit:${marketId}:${strategyArm}:${side}`,
          rawRef: { table: 'paper_trades_v3', id: String(r.id) },
        });
      }
    } catch (err) {
      // Fail loudly into BUG_P0 so qk-triage-dispatch + core-opt-metrics wake debugger/qwen-code on schema drift
      const msg = String(err?.message || err || 'sqlite_query_failed').replace(/[\r\n]+/g, ' ').slice(0, 180);
      const tsMs = Number(meta.exportedAtMs || Date.now());
      events.push({
        schemaVersion: '1.0',
        eventId: hashEventId([meta.nodeId, 'polykit', 'TELEMETRY_SCHEMA_ERROR', 'paper_trades_v3']),
        tsMs,
        nodeId: meta.nodeId,
        gitHeadSha: meta.gitHeadSha,
        kit: 'polykit',
        mode: 'active',
        eventType: 'TELEMETRY_SCHEMA_ERROR',
        severity: 'BUG_P0',
        instrument: 'paper_trades_v3',
        strategyArm: 'fleet-telemetry-normalizer',
        regimeBucket: 'SYSTEM',
        metrics: { error: msg },
        rootCauseTag: 'EXECUTION_BUG',
        dedupKey: 'polykit:TELEMETRY_SCHEMA_ERROR:paper_trades_v3',
        rawRef: { file: 'paper-trades.db' },
      });
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  const isP0LintCode = (code, sev) => {
    const c = String(code || '').trim().toUpperCase();
    const s = String(sev || '').trim().toUpperCase();
    if (s === 'ADVISORY' || s === 'INFO' || s === 'WARN' || s === 'WARNING') return false;
    return /^L[12](?:_|$)/.test(c) || s === 'ERROR' || s === 'CRITICAL';
  };
  for (const row of readJsonlSafe(path.join(nodeDir, 'poly-quant-linter.jsonl'), 200)) {
    if (!row || typeof row !== 'object') continue;
    const parsedTs = Number(row.tsMs) || (row.ts ? Date.parse(String(row.ts)) : NaN);
    const tsMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Number(meta.exportedAtMs || Date.now());
    const items = Array.isArray(row.findings)
      ? row.findings.filter((f) => f && typeof f === 'object').map((f) => ({
          level: String(f.code || f.level || '').trim(),
          severity: String(f.severity || '').trim(),
          marketId: String(f.marketId || row.marketId || 'unknown'),
          strategy: String(f.strategy || row.strategy || 'poly-linter'),
        }))
      : [{
          level: String(row.level || row.code || '').trim(),
          severity: String(row.severity || '').trim(),
          marketId: String(row.marketId || 'unknown'),
          strategy: String(row.strategy || 'poly-linter'),
        }];
    for (const item of items) {
      if (!isP0LintCode(item.level, item.severity)) continue;
      const level = item.level || item.severity.toUpperCase() || 'L1';
      events.push({
        schemaVersion: '1.0',
        eventId: hashEventId([meta.nodeId, 'polykit', 'linter', String(tsMs), level, item.marketId]),
        tsMs,
        nodeId: meta.nodeId,
        gitHeadSha: meta.gitHeadSha,
        kit: 'polykit',
        mode: 'active',
        eventType: 'LINTER_VIOLATION',
        severity: 'BUG_P0',
        instrument: item.marketId,
        strategyArm: item.strategy,
        regimeBucket: level,
        metrics: { pnlUsd: 0 },
        rootCauseTag: 'EXECUTION_BUG',
        dedupKey: `polykit:linter:${level}:${item.marketId || 'global'}`,
        rawRef: { file: 'poly-quant-linter.jsonl', level },
      });
    }
  }

  return {
    resolvedN: summary.resolvedN,
    wins: summary.wins,
    realizedPnlUsd: Number(summary.realizedPnlUsd.toFixed(2)),
    brier: summary.brierN > 0 ? Number((summary.brierSum / summary.brierN).toFixed(4)) : null,
    brierN: summary.brierN,
    avgClvBps: summary.clvN > 0 ? Number((summary.clvSum / summary.clvN).toFixed(2)) : null,
  };
}

function normalizeHyperForest(nodeDir, meta, events) {
  let totalRecords = 0;
  let emergencyUnwinds = 0;
  for (const r of readJsonlSafe(path.join(nodeDir, 'hf-shadow-records.jsonl'), 500)) {
    totalRecords += 1;
    const pnl = Number(r.net_pnl_usd ?? r.pnl_usd ?? 0);
    const residual = Number(r.double_entry_residual ?? 0);
    const residualDelta = Number(r.residual_delta ?? 0);
    const isEmergencyUnwind = Boolean(r.emergency_unwind);
    if (isEmergencyUnwind) emergencyUnwinds += 1;
    const isDeltaAlert = Boolean(r.delta_alert);
    const isBug = isDeltaAlert || Math.abs(residual) > 1e-6 || (isEmergencyUnwind && Math.abs(residualDelta) > 1e-6);
    const isCleanUnwind = isEmergencyUnwind && !isBug;
    const status = String(r.status || '').toUpperCase();
    const isRejectedStatus = status === 'REJECTED' || status === 'NO_FILL' || status === 'LICENSE_CLOSE_ONLY';
    const isClosedTrade = !isRejectedStatus && (r.action === 'CLOSE' || r.is_round_trip === true);
    if (!isBug && !isCleanUnwind && !isClosedTrade) continue;

    const sym = String(r.symbol || 'UNKNOWN');
    const arm = String(r.signal_type || r.strategy || 'lead_lag_maker');
    const eventType = isBug ? 'EXECUTION_FAULT' : isCleanUnwind ? 'UNWIND_RECOVERED' : 'TRADE_CLOSED';
    const severity = isBug ? 'BUG_P0' : isCleanUnwind ? 'NEAR_MISS' : 'STAT_DRIFT';
    const rootCauseTag = isBug
      ? 'EXECUTION_BUG'
      : isCleanUnwind
        ? 'CLEAN_UNWIND'
        : pnl < 0
          ? 'UNCLASSIFIED'
          : 'WIN';
    events.push({
      schemaVersion: '1.0',
      eventId: hashEventId([meta.nodeId, 'hyperforestkit', String(r.seq || r.ts_ms || ''), sym, eventType]),
      tsMs: Number(r.ts_ms || meta.exportedAtMs || Date.now()),
      nodeId: meta.nodeId,
      gitHeadSha: meta.gitHeadSha,
      kit: 'hyperforestkit',
      mode: 'shadow',
      eventType,
      severity,
      instrument: sym,
      strategyArm: arm,
      regimeBucket: String(r.regime || 'CROSS_VENUE'),
      metrics: { pnlUsd: Number(pnl.toFixed(4)), residual, residualDelta },
      rootCauseTag,
      dedupKey: `hyperforestkit:${meta.nodeId}:${sym}:${arm}:${String(r.ts_ms || r.seq || '')}`,
      rawRef: { file: 'hf-shadow-records.jsonl', seq: r.seq ?? null },
    });
  }

  const state = readJsonSafe(path.join(nodeDir, 'hf-shadow-state.json'));
  if (state && typeof state.max_observed_edge_bps_by_symbol === 'object') {
    for (const [sym, edgeBps] of Object.entries(state.max_observed_edge_bps_by_symbol)) {
      const edge = Number(edgeBps);
      const veto = state.last_veto_reason_by_symbol?.[sym] || '';
      if (Number.isFinite(edge) && edge >= 8 && veto) {
        events.push({
          schemaVersion: '1.0',
          eventId: hashEventId([meta.nodeId, 'hyperforestkit', 'veto', sym, String(state.heartbeat_ts_ms || '')]),
          tsMs: Number(state.heartbeat_ts_ms || meta.exportedAtMs || Date.now()),
          nodeId: meta.nodeId,
          gitHeadSha: meta.gitHeadSha,
          kit: 'hyperforestkit',
          mode: 'shadow',
          eventType: 'HIGH_EDGE_VETO',
          severity: 'NEAR_MISS',
          instrument: sym,
          strategyArm: 'lead_lag_maker',
          regimeBucket: String(veto),
          metrics: { pnlUsd: 0, observedEdgeBps: edge },
          rootCauseTag: 'LIQUIDITY_VETO',
          dedupKey: `hyperforestkit:veto:${sym}:${veto}`,
          rawRef: { file: 'hf-shadow-state.json', veto },
        });
      }
    }
  }

  const rawRatio = totalRecords > 0 ? emergencyUnwinds / totalRecords : 0;
  return {
    totalRecords,
    emergencyUnwinds,
    emergencyUnwindRatio: rawRatio, // RAW ratio for threshold comparison (not rounded)
    emergencyUnwindRatioRounded: totalRecords > 0 ? Number(rawRatio.toFixed(4)) : 0, // rounded for display only
  };
}

function normalizeCashClaw(nodeDir, meta, events) {
  const tel = readJsonSafe(path.join(nodeDir, 'cc-binh-phap-telemetry.json'));
  const terrain = String(tel?.terrain || 'UNKNOWN');
  const posture = String(tel?.posture || 'PAPER_LAB');

  if (tel && Number(tel.mtmDdPct ?? 0) >= 3) {
    events.push({
      schemaVersion: '1.0',
      eventId: hashEventId([meta.nodeId, 'cashclawkit', 'dd', String(tel.updatedAtMs || meta.exportedAtMs || '')]),
      tsMs: Number(tel.updatedAtMs || meta.exportedAtMs || Date.now()),
      nodeId: meta.nodeId,
      gitHeadSha: meta.gitHeadSha,
      kit: 'cashclawkit',
      mode: 'shadow',
      eventType: 'SL_WHIPSAW',
      severity: 'STAT_DRIFT',
      instrument: 'CEX_PORTFOLIO',
      strategyArm: String(tel.posture || 'cashclaw-binh-phap'),
      regimeBucket: terrain,
      metrics: { pnlUsd: 0, mtmDdPct: Number(tel.mtmDdPct) },
      rootCauseTag: 'REGIME_SHIFT',
      dedupKey: `cashclawkit:dd:${meta.nodeId}:${terrain}`,
      rawRef: { file: 'cc-binh-phap-telemetry.json' },
    });
  }

  if (Array.isArray(tel?.recentClosed)) {
    for (const trade of tel.recentClosed) {
      if (!trade || typeof trade !== 'object') continue;
      const pnl = Number(trade.pnlUsd ?? trade.pnl ?? 0);
      const sym = String(trade.symbol || trade.instrument || 'UNKNOWN');
      const arm = String(trade.strategy || posture || 'cashclaw-binh-phap');
      const tsMs = Number(trade.closedAtMs || trade.tsMs || tel.updatedAtMs || meta.exportedAtMs || Date.now());
      const tradeId = String(trade.id ?? `${sym}:${tsMs}`);
      events.push({
        schemaVersion: '1.0',
        eventId: hashEventId([meta.nodeId, 'cashclawkit', 'closed', tradeId]),
        tsMs,
        nodeId: meta.nodeId,
        gitHeadSha: meta.gitHeadSha,
        kit: 'cashclawkit',
        mode: 'shadow',
        eventType: 'TRADE_CLOSED',
        severity: 'STAT_DRIFT',
        instrument: sym,
        strategyArm: arm,
        regimeBucket: String(trade.terrain || terrain),
        metrics: { pnlUsd: Number(pnl.toFixed(4)), posture },
        rootCauseTag: pnl < 0 ? 'UNCLASSIFIED' : 'WIN',
        dedupKey: `cashclawkit:closed:${meta.nodeId}:${sym}:${arm}:${tradeId}`,
        rawRef: { file: 'cc-binh-phap-telemetry.json', id: trade.id ?? null },
      });
    }
  }

  const runEventsFile = fs.existsSync(path.join(nodeDir, 'cc-nautilus-run-events.jsonl'))
    ? 'cc-nautilus-run-events.jsonl'
    : 'nautilus-run-events.jsonl';
  for (const ev of readJsonlSafe(path.join(nodeDir, runEventsFile), 200)) {
    if (!ev || typeof ev !== 'object') continue;
    const evType = String(ev.event || ev.type || ev.eventType || '').trim();
    const sev = String(ev.severity || ev.level || '').trim().toUpperCase();
    const isFault = sev === 'ERROR' || sev === 'CRITICAL' || /ERROR|FAIL|FAULT|CRASH/i.test(evType);
    if (!isFault) continue;
    const parsedTs = Number(ev.tsMs) || (ev.ts || ev.timestamp ? Date.parse(String(ev.ts || ev.timestamp)) : NaN);
    const tsMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Number(meta.exportedAtMs || Date.now());
    const sym = String(ev.symbol || ev.instrument || 'CEX_PORTFOLIO');
    events.push({
      schemaVersion: '1.0',
      eventId: hashEventId([meta.nodeId, 'cashclawkit', 'run-event', String(tsMs), evType, sym]),
      tsMs,
      nodeId: meta.nodeId,
      gitHeadSha: meta.gitHeadSha,
      kit: 'cashclawkit',
      mode: 'shadow',
      eventType: 'RUN_EVENT_HEALTH',
      severity: 'NEAR_MISS',
      instrument: sym,
      strategyArm: String(ev.strategy || posture || 'cashclaw-binh-phap'),
      regimeBucket: evType || sev || 'RUN_EVENT',
      metrics: { pnlUsd: 0, posture },
      rootCauseTag: 'EXECUTION_BUG',
      dedupKey: `cashclawkit:run-event:${meta.nodeId}:${evType || sev}:${sym}`,
      rawRef: { file: runEventsFile, event: evType || null },
    });
  }
}

export function normalizeFleetTelemetry({ lakeDir, now = new Date() } = {}) {
  const resolvedLake = path.resolve(lakeDir);
  const nodesRoot = path.join(resolvedLake, 'nodes');
  const events = [];
  const nodeSummaries = [];

  if (fs.existsSync(nodesRoot)) {
    for (const entry of fs.readdirSync(nodesRoot).sort()) {
      const nodeDir = path.join(nodesRoot, entry);
      if (!fs.statSync(nodeDir).isDirectory()) continue;
      const manifest = readJsonSafe(path.join(nodeDir, 'manifest.json')) || {};
      const meta = {
        nodeId: manifest.nodeId || entry,
        gitHeadSha: manifest.gitHeadSha || 'unknown',
        exportedAtMs: manifest.exportedAtMs || now.getTime(),
      };
      const poly = normalizePolyKit(nodeDir, meta, events);
      const hf = normalizeHyperForest(nodeDir, meta, events);
      normalizeCashClaw(nodeDir, meta, events);
      nodeSummaries.push({ ...meta, poly, hf });
    }
  }

  const normDir = path.join(resolvedLake, 'normalized');
  fs.mkdirSync(normDir, { recursive: true, mode: 0o700 });
  const day = now.toISOString().slice(0, 10);
  const outPath = path.join(normDir, `events-${day}.jsonl`);
  const tmpPath = `${outPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), { mode: 0o600 });
  fs.renameSync(tmpPath, outPath);

  return { events, nodeSummaries, normalizedPath: outPath };
}
