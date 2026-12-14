#!/usr/bin/env node
'use strict';
process.removeAllListeners('warning');

/**
 * poly-session-brief.cjs — Clean-Room SessionStart Brief Hook (<=220 LOC).
 *
 * Injects compact live WarPosture (Chiến Thế), top Bandit arms, pruned arms,
 * resting Maker Ambush count, last handoff state, and on-demand Skill hints
 * without bloating Turn-1 KV prefill. Never prints secrets or exits non-zero.
 */

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { resolvePaths, formatCompactPoly } = require('./poly-metal-relay.cjs');
const { computeDynamicPostureLimits, queryActiveBrierAndAmbushes } = require('./poly-risk-guard.cjs');
const { writeHudSnapshot, emitTerminalTabTitle } = require('../hud/poly-hud-writer.cjs');

const MAX_BRIEF_CHARS = 1200;

function readJsonQuiet(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function buildSessionBriefText(opts = {}) {
  const nowMs = opts.now ?? Date.now();
  const paths = resolvePaths(opts);
  const handoff = readJsonQuiet(paths.handoffPath);

  let dailyPnl = 0;
  let totalClosedPnl = 0;
  let openMtm = 0;
  let openExposure = 0;
  let openCount = 0;
  let topPositions = [];
  let brierScore = null;
  let restingCount = 0;
  let topArmsText = 'none';
  let prunedText = 'none';

  if (fs.existsSync(paths.dbPath)) {
    let db;
    try {
      db = new DatabaseSync(paths.dbPath, { open: true, readOnly: true });
      db.exec('PRAGMA busy_timeout = 3000;');
      const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name));
      if (cols.size > 0) {
        const activeSql = cols.has('mode') ? " AND COALESCE(mode, 'active') = 'active'" : '';
        const d = new Date(nowMs);
        const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        const pnlRow = db
          .prepare(
            `SELECT COALESCE(SUM(pnl), 0) AS daily FROM paper_trades_v3 WHERE status = 'closed' AND closed_at >= ?${activeSql}`,
          )
          .get(utcDayStart);
        dailyPnl = Number(pnlRow?.daily ?? 0);
        const closedRow = db
          .prepare(`SELECT COALESCE(SUM(pnl), 0) AS total FROM paper_trades_v3 WHERE status = 'closed'${activeSql}`)
          .get();
        totalClosedPnl = Number(closedRow?.total ?? 0);

        if (cols.has('mtm_pnl')) {
          const expCol = cols.has('size_usd') ? 'COALESCE(SUM(size_usd), 0)' : '0';
          const mtmRow = db
            .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(mtm_pnl), 0) AS mtm, ${expCol} AS exp FROM paper_trades_v3 WHERE status = 'open'${activeSql}`)
            .get();
          openMtm = Number(mtmRow?.mtm ?? 0);
          openExposure = Number(mtmRow?.exp ?? 0);
          openCount = Number(mtmRow?.cnt ?? 0);
          const posRows = db
            .prepare(
              `SELECT id, market_id, theme, side, size_usd, entry_price, mtm_price, mtm_pnl, strategy
               FROM paper_trades_v3
               WHERE status = 'open'${activeSql}
               ORDER BY ABS(COALESCE(mtm_pnl, 0)) DESC, created_at DESC
               LIMIT 3`,
            )
            .all();
          topPositions = posRows.map((r) => ({
            label: String(r.theme || r.strategy || r.market_id || r.id || 'pos'),
            side: String(r.side || 'YES').toUpperCase(),
            sizeUsd: Number(r.size_usd || 0),
            entryPrice: Number(r.entry_price || 0),
            markPrice: Number(r.mtm_price ?? r.entry_price ?? 0),
            mtmPnl: Number(r.mtm_pnl || 0),
          }));
        }

        const extra = queryActiveBrierAndAmbushes(db, cols, activeSql, nowMs);
        brierScore = extra.brierScore;
        restingCount = extra.restingAmbushes.length;
      }

      const hasStrat = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'poly_strategies'").get(),
      );
      if (hasStrat) {
        const rows = db
          .prepare('SELECT name, status, kelly_multiplier FROM poly_strategies ORDER BY kelly_multiplier DESC, name ASC')
          .all();
        const active = rows.filter((r) => r.status === 'active').slice(0, 3);
        const pruned = rows.filter((r) => r.status === 'pruned');
        if (active.length > 0) {
          topArmsText = active.map((r) => `${r.name}(${Number(r.kelly_multiplier || 1).toFixed(2)}x)`).join(', ');
        }
        if (pruned.length > 0) {
          prunedText = pruned.map((r) => r.name).join(', ');
        }
      }
    } catch {
      // Corrupt/locked DB degrades safely to default CHINH_CHIEN brief + handoff
    } finally {
      try {
        if (db) db.close();
      } catch {
        // Ignore close error
      }
    }
  }

  const posture = computeDynamicPostureLimits(dailyPnl, openMtm, 50, 0.05, 50, brierScore);
  const hudRes = writeHudSnapshot(paths.stateDir, {
    posture: posture.mode,
    equity: 1000 + totalClosedPnl + openMtm,
    dailyPnl,
    openMtm,
    openExposure,
    openPositions: openCount,
    maxPositions: 8,
    topPositions,
    ambushCount: restingCount,
    brierScore,
    seq: handoff?.sessionSeq ?? 0,
    relayCount: 0,
    maxRelays: Number(process.env.POLYKIT_MAX_RELAYS_PER_SESSION) || 5,
    lastMode: handoff?.lastMode || 'watch',
    nextMode: handoff?.recommendedNextMode || handoff?.lastMode || 'watch',
    status: 'ACTIVE',
  });
  if (hudRes?.state) emitTerminalTabTitle(hudRes.state);
  const brierText = brierScore !== null && Number.isFinite(brierScore) ? brierScore.toFixed(3) : 'n/a';
  const compactHandoff = formatCompactPoly(handoff);
  const playbookLine =
    "Playbooks: Skill('poly-binh-phap'|'poly-uma-lawyer'|'poly-microstructure'|'poly-autoresearch'|'poly-postmortem') — load on demand only.";

  const headerLines = [
    `[POLYKIT BRIEF] Chiến Thế=${posture.mode} daily=$${dailyPnl.toFixed(2)} buffer=$${posture.buffer.toFixed(2)} minEdge>=${(posture.minEdge * 100).toFixed(1)}% maxStake<=$${posture.maxStake} Brier=${brierText}`,
    `Arms: ${topArmsText}`,
    `Pruned: ${prunedText}`,
    `Ambush resting=${restingCount}`,
  ];

  const baseHead = `${headerLines.join('\n')}\n`;
  const tail = `\n${playbookLine}`;
  // Avoid duplicating ~250-350 handoff tokens on Turn 1 when polykit-metal ui already injects handoff into the user prompt
  if (process.env.POLYKIT_PROMPT_INCLUDES_HANDOFF === '1') {
    return `${baseHead}${playbookLine}`.slice(0, MAX_BRIEF_CHARS);
  }
  const roomForHandoff = Math.max(40, MAX_BRIEF_CHARS - baseHead.length - tail.length);
  const clippedHandoff =
    compactHandoff.length > roomForHandoff ? `${compactHandoff.slice(0, roomForHandoff - 3)}...` : compactHandoff;
  return `${baseHead}${clippedHandoff}${tail}`.slice(0, MAX_BRIEF_CHARS);
}

function main() {
  try {
    fs.readFileSync(0, 'utf8');
  } catch {
    // Stdin optional
  }
  const text = buildSessionBriefText();
  process.stdout.write(
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } })}\n`,
  );
}

if (require.main === module) {
  try {
    main();
  } catch {
    process.stdout.write('{}\n');
  }
  process.exit(0);
} else {
  module.exports = { buildSessionBriefText };
}
