/**
 * metal-gateway-qos.mjs — Unified Multi-Kit Priority Queue & Admission Control for :8091.
 *
 * Protects realtime trading SLA (`p0`/`p1`, e.g. `poly-quant-daemon`) from background/batch
 * workloads (`p2`/`p3`, e.g. `cashclaw-metal` cron or `--deep` workers) across BOTH
 * `/v1/chat/completions` and `/v1/messages` on a single shared Apple Metal `llama-server :8090`.
 * Zero external dependencies, zero hardcoded user paths.
 */

const PRIORITY_RANK = Object.assign(Object.create(null), { p0: 0, p1: 1, p2: 2, p3: 3 });
const KIT_ID_RE = /^[a-z0-9_-]{1,32}$/i;
const FORBIDDEN_KIT_IDS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseKitQosHeaders(headers = {}) {
  const rawKit = String(headers['x-kit-id'] || '').trim().toLowerCase();
  const kitId = KIT_ID_RE.test(rawKit) && !FORBIDDEN_KIT_IDS.has(rawKit) ? rawKit : 'default';
  const rawPrio = String(headers['x-kit-priority'] || '').trim().toLowerCase();
  const priority = Object.hasOwn(PRIORITY_RANK, rawPrio) ? rawPrio : 'p2';
  const rank = PRIORITY_RANK[priority];
  return { kitId, priority, rank, isRealtime: rank <= 1 };
}

function finitePosInt(v, fallback, min = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? Math.trunc(n) : fallback;
}

export function createQosScheduler({
  maxConcurrentTotal = 2,
  maxConcurrentBackground = 1,
  queueTimeoutMs = 30_000,
  maxQueueDepth = 32,
} = {}) {
  const capTotal = finitePosInt(maxConcurrentTotal, 2, 1);
  const capBg = Math.min(capTotal, finitePosInt(maxConcurrentBackground, Math.max(1, capTotal - 1), 1));
  const timeoutMs = finitePosInt(queueTimeoutMs, 30_000, 0);
  const maxDepth = finitePosInt(maxQueueDepth, 32, 0);

  let inflightTotal = 0;
  let inflightRealtime = 0;
  let inflightBackground = 0;
  let seq = 0;
  const queue = [];
  const byKit = new Map();

  const touchKit = (kitId) => {
    let rec = byKit.get(kitId);
    if (!rec) {
      if (byKit.size >= 64) {
        const oldestKey = byKit.keys().next().value;
        if (oldestKey !== undefined) byKit.delete(oldestKey);
      }
      rec = { requests: 0, queued: 0, totalQueueWaitMs: 0, rejected429: 0 };
      byKit.set(kitId, rec);
    }
    return rec;
  };

  const canAdmit = (isRealtime) => {
    if (inflightTotal >= capTotal) return false;
    if (!isRealtime && inflightBackground >= capBg) return false;
    return true;
  };

  const grant = (entry) => {
    inflightTotal += 1;
    if (entry.isRealtime) inflightRealtime += 1;
    else inflightBackground += 1;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      inflightTotal = Math.max(0, inflightTotal - 1);
      if (entry.isRealtime) inflightRealtime = Math.max(0, inflightRealtime - 1);
      else inflightBackground = Math.max(0, inflightBackground - 1);
      drain();
    };
  };

  const drain = () => {
    if (queue.length === 0) return;
    // Scan in priority order (lowest rank, earliest seq) for the first admissible waiter
    for (let i = 0; i < queue.length; i += 1) {
      const waiter = queue[i];
      if (!canAdmit(waiter.isRealtime)) continue;
      queue.splice(i, 1);
      waiter.clear();
      const waitMs = Math.max(0, Date.now() - waiter.enqueuedAt);
      waiter.kitRec.totalQueueWaitMs += waitMs;
      waiter.resolve({ ok: true, waitMs, release: grant(waiter) });
      // Continue draining if another slot is still available
      i -= 1;
    }
  };

  const acquire = ({ kitId = 'default', isRealtime = false, rank = 2, signal } = {}) => {
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, reason: 'client_aborted' });
    }
    const kitRec = touchKit(kitId);
    kitRec.requests += 1;

    if (canAdmit(isRealtime)) {
      return Promise.resolve({ ok: true, waitMs: 0, release: grant({ isRealtime }) });
    }
    if (timeoutMs === 0 || maxDepth === 0 || queue.length >= maxDepth) {
      kitRec.rejected429 += 1;
      return Promise.resolve({ ok: false, reason: 'queue_full' });
    }

    kitRec.queued += 1;
    return new Promise((resolve) => {
      const enqueuedAt = Date.now();
      const id = ++seq;
      let settled = false;
      let timer = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clear();
        const idx = queue.findIndex((q) => q.id === id);
        if (idx >= 0) queue.splice(idx, 1);
        resolve({ ok: false, reason: 'client_aborted' });
      };

      const clear = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        signal?.removeEventListener?.('abort', onAbort);
      };

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clear();
        const idx = queue.findIndex((q) => q.id === id);
        if (idx >= 0) queue.splice(idx, 1);
        kitRec.rejected429 += 1;
        resolve({ ok: false, reason: 'queue_timeout' });
      }, timeoutMs);

      signal?.addEventListener?.('abort', onAbort, { once: true });

      const waiter = {
        id,
        rank,
        isRealtime,
        enqueuedAt,
        kitRec,
        clear,
        resolve: (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        },
      };

      // Insert sorted by (rank ASC, id ASC) so P0/P1 always preempt P2/P3
      let insertAt = queue.length;
      for (let i = 0; i < queue.length; i += 1) {
        if (rank < queue[i].rank) {
          insertAt = i;
          break;
        }
      }
      queue.splice(insertAt, 0, waiter);
    });
  };

  const getMetrics = () => {
    const kits = Object.create(null);
    for (const [k, v] of byKit.entries()) {
      kits[k] = { ...v };
    }
    return {
      inflightTotal,
      inflightRealtime,
      inflightBackground,
      queuedCount: queue.length,
      maxConcurrentTotal: capTotal,
      maxConcurrentBackground: capBg,
      byKit: kits,
    };
  };

  return { acquire, getMetrics };
}
