import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMetalGatewayServer } from '../../scripts/polykit-metal/metal-gateway.mjs';
import { createQosScheduler, parseKitQosHeaders } from '../../scripts/polykit-metal/metal-gateway-qos.mjs';

test('parseKitQosHeaders normalizes kit id and priority lane safely', () => {
  assert.deepEqual(parseKitQosHeaders({ 'x-kit-id': 'PolyKit', 'x-kit-priority': 'P0' }), {
    kitId: 'polykit',
    priority: 'p0',
    rank: 0,
    isRealtime: true,
  });
  assert.deepEqual(parseKitQosHeaders({ 'x-kit-id': '../evil', 'x-kit-priority': 'invalid' }), {
    kitId: 'default',
    priority: 'p2',
    rank: 2,
    isRealtime: false,
  });
});

test('QoS scheduler caps background P2/P3 to 1 inflight and lets P0 preempt queued P3', async () => {
  const sched = createQosScheduler({ maxConcurrentTotal: 2, maxConcurrentBackground: 1, queueTimeoutMs: 5000 });
  const order = [];

  // Slot 1 taken by background P3 (cashclaw)
  const bg1 = await sched.acquire({ kitId: 'cashclaw', isRealtime: false, rank: 3 });
  assert.equal(bg1.ok, true);

  // Second background P3 MUST queue (because maxConcurrentBackground=1) even though total=1 < 2
  const bg2Promise = sched.acquire({ kitId: 'cashclaw', isRealtime: false, rank: 3 }).then((r) => {
    order.push('bg2');
    return r;
  });

  // Realtime P0 (polykit) MUST enter immediately into the reserved Slot 0!
  const rt1 = await sched.acquire({ kitId: 'polykit', isRealtime: true, rank: 0 });
  assert.equal(rt1.ok, true);
  order.push('rt1');

  // Now both slots full (2/2): enqueue a second P0 realtime — must preempt queued bg2 when bg1 finishes
  const rt2Promise = sched.acquire({ kitId: 'polykit', isRealtime: true, rank: 0 }).then((r) => {
    order.push('rt2');
    return r;
  });

  bg1.release();
  const rt2 = await rt2Promise;
  assert.equal(rt2.ok, true);
  rt1.release();
  const bg2 = await bg2Promise;
  assert.equal(bg2.ok, true);
  rt2.release();
  bg2.release();

  assert.deepEqual(order, ['rt1', 'rt2', 'bg2']);
  const m = sched.getMetrics();
  assert.equal(m.inflightTotal, 0);
  assert.equal(m.byKit.polykit.requests, 2);
  assert.equal(m.byKit.cashclaw.requests, 2);
  assert.equal(m.byKit.cashclaw.queued, 1);

  // Pre-aborted AbortSignal returns client_aborted immediately without occupying a slot
  const preAborted = new AbortController();
  preAborted.abort();
  const abRes = await sched.acquire({ kitId: 'polykit', isRealtime: true, rank: 0, signal: preAborted.signal });
  assert.equal(abRes.ok, false);
  assert.equal(abRes.reason, 'client_aborted');
  assert.equal(sched.getMetrics().inflightTotal, 0);
});

test('Unified metal-gateway enforces QoS across /v1/chat/completions & /v1/messages and never leaks slots on queued abort', async () => {
  const backend = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, kit: req.headers['x-kit-id'] || 'none' }));
    }, 120);
  });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = backend.address().port;

  const gw = createMetalGatewayServer({
    listenHost: '127.0.0.1',
    listenPort: 0,
    backendHost: '127.0.0.1',
    backendPort,
    authRequired: false,
    maxConcurrentMessages: 1,
    maxConcurrentBackground: 1,
    queueTimeoutMs: 5000,
  });
  await new Promise((r) => gw.server.listen(0, '127.0.0.1', r));
  const gwPort = gw.server.address().port;

  try {
    const post = (route, kit, prio, signal) =>
      fetch(`http://127.0.0.1:${gwPort}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kit-Id': kit, 'X-Kit-Priority': prio },
        body: JSON.stringify({ model: 'qwen4', messages: [] }),
        signal,
      }).then((r) => r.json());

    // 1. Occupy slot 0 with slow request, queue a 2nd request and abort it while queued
    const abortCtrl = new AbortController();
    const first = post('/v1/chat/completions', 'cashclaw', 'p3');
    const abortedQueued = post('/v1/messages?beta=true', 'polykit', 'p0', abortCtrl.signal).catch(() => null);
    setTimeout(() => abortCtrl.abort(), 25);

    const [r1] = await Promise.all([first, abortedQueued]);
    assert.equal(r1.ok, true);

    // Verify ZERO slot leak after queued client aborted
    const mAfterAbort = await fetch(`http://127.0.0.1:${gwPort}/gateway/metrics`).then((r) => r.json());
    assert.equal(mAfterAbort.activeMessageRequests, 0);
    assert.equal(mAfterAbort.qos.inflightTotal, 0);
    assert.equal(mAfterAbort.qos.queuedCount, 0);

    // 2. Subsequent request still succeeds cleanly
    const r2 = await post('/v1/messages?beta=true', 'polykit', 'p0');
    assert.equal(r2.ok, true);
    const metrics = await fetch(`http://127.0.0.1:${gwPort}/gateway/metrics`).then((r) => r.json());
    assert.equal(metrics.qos.inflightTotal, 0);
    assert.equal(metrics.qos.byKit.polykit.requests, 2);
    assert.equal(metrics.qos.byKit.cashclaw.requests, 1);
  } finally {
    await gw.closeAll();
    backend.closeAllConnections?.();
    backend.close();
  }
});
