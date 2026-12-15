import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { normalizeFleetTelemetry } from '../fleet-telemetry-normalizer.mjs';
import { buildResearchDossier } from '../fleet-dossier-builder.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const SCHEMA_TS_PATH = path.join(REPO_ROOT, 'src', 'desk', 'paper-recorder', 'sqlite-paper-store-schema.ts');
const NORMALIZER_PATH = path.join(REPO_ROOT, 'scripts', 'quantkit', 'fleet-telemetry-normalizer.mjs');

test('fleet-telemetry-normalizer SQL columns match real paper_trades_v3 DDL & migrations', {
  skip: !fs.existsSync(SCHEMA_TS_PATH) ? 'src schema absent in standalone tarball' : false,
}, () => {
  const schemaSrc = fs.readFileSync(SCHEMA_TS_PATH, 'utf8');
  const normSrc = fs.readFileSync(NORMALIZER_PATH, 'utf8');
  const selectMatch = normSrc.match(/SELECT\s+([\s\S]+?)\s+FROM\s+paper_trades_v3/i);
  assert.ok(selectMatch, 'Expected SELECT ... FROM paper_trades_v3 query');
  const queriedCols = selectMatch[1]
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  assert.ok(queriedCols.length >= 10);
  for (const col of queriedCols) {
    assert.match(schemaSrc, new RegExp(`\\b${col}\\b`), `Column '${col}' queried by fleet-telemetry-normalizer must exist in sqlite-paper-store-schema.ts`);
  }
});

test('normalizeFleetTelemetry computes Brier/PnL/CLV on real YES/NO outcomes and emits BUG_P0 on schema drift', () => {
  const lakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-schema-test-'));
  try {
    // 1. Valid real-schema DB with YES/NO text outcomes
    const okNodeDir = path.join(lakeDir, 'nodes', 'node-ok');
    fs.mkdirSync(okNodeDir, { recursive: true });
    fs.writeFileSync(path.join(okNodeDir, 'manifest.json'), JSON.stringify({
      nodeId: 'node-ok', gitHeadSha: 'abc1234', exportedAtMs: Date.now(),
    }));
    const okDb = new DatabaseSync(path.join(okNodeDir, 'paper-trades.db'));
    okDb.exec(`
      CREATE TABLE paper_trades_v3 (
        id TEXT PRIMARY KEY, market_id TEXT, side TEXT, size_usd REAL, entry_price REAL,
        exit_price REAL, pnl REAL, strategy TEXT, source TEXT, confidence REAL,
        status TEXT, created_at INTEGER, closed_at INTEGER, resolution_source TEXT,
        resolved_outcome TEXT, est_prob REAL, mode TEXT, clv_bps REAL
      );
      INSERT INTO paper_trades_v3 VALUES
        ('t1','m1','YES',20,0.4,1.0,12.0,'alpha','live',0.8,'closed',1700000000000,1700000005000,'clob','YES',0.8,'active',120),
        ('t2','m2','NO',25,0.5,0.0,-10.0,'alpha','live',0.7,'closed',1700000001000,1700000006000,'clob','NO',0.2,'active',-40),
        ('t3','m3','YES',15,0.5,0.0,-5.0,'alpha','live',0.6,'closed',1700000002000,1700000007000,'clob',NULL,0.6,'active',10);
    `);
    okDb.close();

    // 2. Broken-schema DB (missing size_usd) MUST emit loud BUG_P0 TELEMETRY_SCHEMA_ERROR
    const badNodeDir = path.join(lakeDir, 'nodes', 'node-broken');
    fs.mkdirSync(badNodeDir, { recursive: true });
    fs.writeFileSync(path.join(badNodeDir, 'manifest.json'), JSON.stringify({
      nodeId: 'node-broken', gitHeadSha: 'def5678', exportedAtMs: Date.now(),
    }));
    const badDb = new DatabaseSync(path.join(badNodeDir, 'paper-trades.db'));
    badDb.exec('CREATE TABLE paper_trades_v3 (id TEXT PRIMARY KEY, status TEXT);');
    badDb.close();

    const norm = normalizeFleetTelemetry({ lakeDir });
    const okSummary = norm.nodeSummaries.find((s) => s.nodeId === 'node-ok');
    assert.ok(okSummary?.poly);
    assert.equal(okSummary.poly.resolvedN, 3);
    assert.equal(okSummary.poly.wins, 1);
    assert.equal(okSummary.poly.realizedPnlUsd, -3);
    // Brier: t1 (0.8-1)^2 = 0.04, t2 (0.2-0)^2 = 0.04 -> mean 0.04; t3 has NULL outcome so excluded
    assert.equal(okSummary.poly.brier, 0.04);
    assert.equal(okSummary.poly.avgClvBps, 30);

    const built = buildResearchDossier({ events: norm.events, nodeSummaries: norm.nodeSummaries, lakeDir });
    const dossier = built.dossier || built;
    const schemaBug = dossier.fastTrackBugsP0.find((b) => b.eventType === 'TELEMETRY_SCHEMA_ERROR');
    assert.ok(schemaBug, 'Broken paper_trades_v3 schema MUST emit BUG_P0 TELEMETRY_SCHEMA_ERROR into fastTrackBugsP0');
    assert.equal(schemaBug.nodeId, 'node-broken');
    assert.equal(schemaBug.rootCauseTag, 'EXECUTION_BUG');
  } finally {
    fs.rmSync(lakeDir, { recursive: true, force: true });
  }
});
