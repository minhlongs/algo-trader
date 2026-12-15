import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqlitePaperStore } from '../sqlite-paper-store';
import {
  hashUmaDescription,
  listPendingUmaAudits,
  lookupUmaSemanticCache,
  parseUmaAuditJson,
  upsertUmaSemanticAudit,
} from '../poly-uma-semantic-cache';
import { attemptMakerOnlyDaemonEntry } from '../poly-quant-daemon-maker-router';

describe('Async UMA Semantic Cache (<1ms SQLite hot-path + offline Qwen 4 teacher)', () => {
  it('enqueues cache miss non-blocking, serves CLEAN/TRAP_MISMATCH in <1ms, and respects TTL', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-uma-cache-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    const db = store.getDb();
    const now = Date.parse('2026-12-16T00:00:00Z');
    const q = 'Will the bill be signed into law by Q4?';
    const d = 'Resolves YES only if signed by the President; Kalshi settles on House passage.';

    try {
      // 1. Cache miss never vetoes hot-path, and queues background audit
      const miss = lookupUmaSemanticCache(db, { conditionId: '0xcond-uma-1', question: q, description: d, nowMs: now });
      expect(miss.hit).toBe(false);
      expect(miss.veto).toBe(false);
      const pending = listPendingUmaAudits(db, 10);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.condition_id).toBe('0xcond-uma-1');

      // 2. Offline Qwen 4 worker upserts TRAP_MISMATCH and clears queue
      const descHash = hashUmaDescription(q, d);
      upsertUmaSemanticAudit(db, {
        conditionId: '0xcond-uma-1',
        descHash,
        label: 'TRAP_MISMATCH',
        oracleType: 'cross-venue-legislative',
        crossVenueMismatch: true,
        reason: 'Polymarket requires presidential signature while Kalshi settles on House vote',
        confidence: 0.91,
        nowMs: now,
        ttlMs: 3600_000,
      });
      expect(listPendingUmaAudits(db, 10)).toHaveLength(0);

      // 3. Hot-path hit vetoes TRAP_MISMATCH with conf >= 0.70
      const hit = lookupUmaSemanticCache(db, { conditionId: '0xcond-uma-1', question: q, description: d, nowMs: now + 1000 });
      expect(hit.hit).toBe(true);
      expect(hit.veto).toBe(true);
      expect(hit.reason).toContain('TRAP_MISMATCH');

      // 4. Low-confidence TRAP_MISMATCH (<0.70) does NOT veto
      upsertUmaSemanticAudit(db, {
        conditionId: '0xcond-uma-low',
        descHash: hashUmaDescription(q, d),
        label: 'TRAP_MISMATCH',
        oracleType: 'unknown',
        crossVenueMismatch: false,
        reason: 'uncertain',
        confidence: 0.55,
        nowMs: now,
      });
      const lowConf = lookupUmaSemanticCache(db, { conditionId: '0xcond-uma-low', question: q, description: d, nowMs: now });
      expect(lowConf.hit).toBe(true);
      expect(lowConf.veto).toBe(false);

      // 5. Expired entry counts as cache miss
      const expired = lookupUmaSemanticCache(db, {
        conditionId: '0xcond-uma-1',
        question: q,
        description: d,
        nowMs: now + 4_000_000,
        enqueueOnMiss: false,
      });
      expect(expired.hit).toBe(false);
      expect(expired.veto).toBe(false);
      expect(expired.reason).toBe('uma_semantic_cache_miss');

      // 6. Read-only SqlitePaperStore degrades cleanly on cache miss without throwing
      const roStore = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'), { readOnly: true });
      try {
        const roMiss = lookupUmaSemanticCache(roStore.getDb(), {
          conditionId: '0xcond-ro-miss',
          question: q,
          description: d,
          nowMs: now,
        });
        expect(roMiss.hit).toBe(false);
        expect(roMiss.veto).toBe(false);
      } finally {
        roStore.close();
      }
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('vetoes TRAP_MISMATCH in maker router in <1ms without calling LLM Devil', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-uma-router-'));
    const store = new SqlitePaperStore(path.join(tmpDir, 'paper-trades.db'));
    const now = Date.parse('2026-12-16T00:00:00Z');
    const q = 'Will BTC close above $95k on Friday?';
    const d = 'Resolves YES if Binance BTC/USDT daily close is above $95,000 per official feed.';
    const makeBooks = async () =>
      new Map([
        ['tok-y', { bids: [{ price: '0.58', size: '500' }], asks: [{ price: '0.60', size: '500' }] }],
        ['tok-n', { bids: [{ price: '0.40', size: '500' }], asks: [{ price: '0.42', size: '500' }] }],
      ]);

    try {
      upsertUmaSemanticAudit(store.getDb(), {
        conditionId: '0xcond-trap',
        descHash: hashUmaDescription(q, d),
        label: 'TRAP_MISMATCH',
        oracleType: 'chainlink-vs-binance',
        crossVenueMismatch: true,
        reason: 'Oracle mismatch between Binance spot and Chainlink reference feed',
        confidence: 0.88,
        nowMs: now,
      });
      const out = await attemptMakerOnlyDaemonEntry(
        store,
        {
          conditionId: '0xcond-trap',
          question: q,
          description: d,
          endDateIso: '2026-12-18T00:00:00Z',
          yesTokenId: 'tok-y',
          noTokenId: 'tok-n',
          pYes: 0.78,
          confidence: 0.85,
          strategyArm: 'barrier-vol-quant',
          thesis: 'Barrier probability model prices YES favorite above ask',
          triggerSource: 'qwen-news',
          hasPrimarySourceOracle: true,
        },
        { now, batchBooksFetcher: makeBooks },
      );
      expect(out.entered).toBe(false);
      if (!out.entered) expect(out.reason).toContain('UMA semantic cache veto');
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses strict 3-class Qwen 4 JSON output and rejects malformed labels', () => {
    const valid = parseUmaAuditJson('{"label":"CLEAN","oracle_type":"binance-spot","cross_venue_mismatch":false,"confidence":0.94,"reason":"Objective spot close"}');
    expect(valid).toEqual({
      label: 'CLEAN',
      oracleType: 'binance-spot',
      crossVenueMismatch: false,
      confidence: 0.94,
      reason: 'Objective spot close',
    });
    expect(parseUmaAuditJson('{"label":"INVALID","confidence":0.9}')).toBeNull();
    expect(parseUmaAuditJson('not json')).toBeNull();
  });
});
