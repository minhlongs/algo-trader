import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDeskCockpitSnapshot } from '../poly-desk-cockpit-data';
import { renderDeskCockpitHtml } from '../poly-desk-cockpit-html';
import { startDeskCockpitServer, type DeskCockpitServerHandle } from '../poly-desk-cockpit-server';
import { SqlitePaperStore } from '../sqlite-paper-store';

describe('poly-desk-cockpit (Bloomberg Web Cockpit)', () => {
  let tmpDir: string | null = null;
  let server: DeskCockpitServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  function setupFixture(): { dbPath: string; hfPath: string } {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-'));
    const dbPath = path.join(tmpDir, 'paper-trades.db');
    const handoffPath = path.join(tmpDir, 'poly-next-input.json');
    const hfPath = path.join(tmpDir, 'paper_portfolio.json');

    const store = new SqlitePaperStore(dbPath);
    const id = 'paper-1700000000-test01';
    store.record({
      id,
      timestamp: Date.now(),
      marketId: 'mkt-1',
      question: 'Will <script>alert(1)</script> resolve YES?',
      side: 'YES',
      entryPrice: 0.42,
      sizeUsd: 25,
      confidence: 0.72,
      source: 'test-fixture',
      strategy: 'cross-venue-price-transfer',
      theme: 'macro',
      mode: 'active',
    });
    store.seedStrategies([
      { name: 'cross-venue-price-transfer', ruleDirective: 'Non-candle L2 transfer' },
      { name: 'news-catalyst-calibration', ruleDirective: 'Primary oracle catalyst' },
    ]);
    store.updateTradeMtm(id, { mtmPrice: 0.56, mtmPnl: 4.1, clvBps: 210, updatedAt: Date.now() });
    store.close();

    fs.writeFileSync(
      handoffPath,
      JSON.stringify({
        sessionSeq: 530,
        lastMode: 'deep-tournament',
        lastSummary: 'AN_BINH VETO TUYET_DIA <img src=x onerror=alert(1)>',
        firstSafeStep: 'Run paper-ledger watch --top 2',
        consecutiveZeroTradeTurns: 12,
        updatedAt: '2026-12-11T16:30:00.000Z',
      }),
    );

    fs.writeFileSync(
      hfPath,
      JSON.stringify({ cash_balance: 50000, positions: { 'BTC/USDT': { qty: 0.1 } }, trade_history: [{ id: 1 }] }),
    );
    return { dbPath, hfPath };
  }

  it('builds read-only snapshot aggregating PolyKit ledger, 8-arm strategies, mentor pillars, and HyperForest sleeve', () => {
    const { dbPath, hfPath } = setupFixture();
    const snap = buildDeskCockpitSnapshot({ dbPath, hyperforestPath: hfPath });

    expect(snap.liveTradingEnabled).toBe(false);
    expect(snap.scorecard.open).toBe(1);
    expect(snap.scorecard.openMtmPnl).toBe(4.1);
    expect(snap.handoff.sessionSeq).toBe(530);
    expect(snap.positions).toHaveLength(1);
    expect(snap.positions[0].clvBps).toBe(210);
    expect(snap.strategies).toHaveLength(2);
    expect(snap.strategies.map((s) => s.name)).toContain('cross-venue-price-transfer');
    expect(snap.mentorPillars).toHaveLength(5);
    expect(snap.glossary.map((g) => g.code)).toContain('TUYET_DIA');
    expect(snap.hyperforest).toEqual({
      available: true,
      cashBalanceUsd: 50000,
      openPositions: 1,
      tradeHistoryCount: 1,
    });
  });

  it('serves HTML, /api/snapshot JSON, and /api/stream SSE strictly on 127.0.0.1 with security headers and XSS escaper', async () => {
    const { dbPath, hfPath } = setupFixture();
    server = await startDeskCockpitServer({ port: 0, intervalMs: 1500, dbPath, hyperforestPath: hfPath });
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const htmlRes = await fetch(`${server.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');
    const html = await htmlRes.text();
    expect(html).toContain('POLYKIT &lt;GO&gt;');
    expect(html).toContain('EventSource(\'/api/stream\')');
    expect(html).toContain('const esc = s =>');
    expect(renderDeskCockpitHtml()).toBe(html);

    const snapRes = await fetch(`${server.url}/api/snapshot`);
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as { handoff: { sessionSeq: number }; liveTradingEnabled: boolean };
    expect(snapJson.handoff.sessionSeq).toBe(530);
    expect(snapJson.liveTradingEnabled).toBe(false);

    // Inline <script> in rendered HTML must parse cleanly as valid JS (regression for unescaped newline SyntaxError)
    const cockpitHtmlRes = await fetch(`${server.url}/`);
    const cockpitHtmlText = await cockpitHtmlRes.text();
    const scriptMatch = cockpitHtmlText.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    expect(() => new vm.Script(scriptMatch![1]!)).not.toThrow();

    // Non-GET rejected (100% read-only)
    const postRes = await fetch(`${server.url}/api/snapshot`, { method: 'POST' });
    expect(postRes.status).toBe(405);

    // SSE stream pushes initial snapshot chunk cleanly
    const ctrl = new AbortController();
    const sseRes = await fetch(`${server.url}/api/stream`, { signal: ctrl.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    expect(text).toContain('data: {');
    expect(text).toContain('"sessionSeq":530');

    // Server must close promptly (< 500ms) even while an SSE client is still connected
    const t0 = Date.now();
    await server.close();
    server = null;
    expect(Date.now() - t0).toBeLessThan(500);
    ctrl.abort();
  });

  it('never creates missing DB files on disk and rejects invalid ports with RangeError', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-ro-'));
    const missingDb = path.join(tmpDir, 'nested', 'does-not-exist.db');
    const snap = buildDeskCockpitSnapshot({ dbPath: missingDb, hyperforestPath: path.join(tmpDir, 'missing.json') });
    expect(fs.existsSync(missingDb)).toBe(false);
    expect(fs.existsSync(path.dirname(missingDb))).toBe(false);
    expect(snap.scorecard.open).toBe(0);
    expect(snap.positions).toEqual([]);

    await expect(startDeskCockpitServer({ port: Number.NaN })).rejects.toThrow(RangeError);
    await expect(startDeskCockpitServer({ port: -1 })).rejects.toThrow(RangeError);
    await expect(startDeskCockpitServer({ port: 70000 })).rejects.toThrow(RangeError);
  });
});
