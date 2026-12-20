import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createMetalGatewayServer } from '../../polykit-metal/metal-gateway.mjs';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function startGateway(backendPort, expectedToken = '') {
  const gw = createMetalGatewayServer({
    listenHost: '127.0.0.1',
    backendHost: '127.0.0.1',
    backendPort,
    expectedToken,
  });
  const port = await new Promise((resolve) => {
    gw.server.listen(0, '127.0.0.1', () => resolve(gw.server.address().port));
  });
  return {
    port,
    close: () => new Promise((resolve) => gw.server.close(() => resolve())),
  };
}

async function startMockBackend({ healthStatus = 200, inferenceStatus = 200 } = {}) {
  const state = { healthCalls: 0, inferenceCalls: 0, lastAuth: null, lastApiKey: null };
  const server = http.createServer((req, res) => {
    if (req.url === '/health' && req.method === 'GET') {
      state.healthCalls += 1;
      res.writeHead(healthStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: healthStatus === 200 ? 'ok' : 'loading' }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      state.inferenceCalls += 1;
      state.lastAuth = req.headers.authorization || null;
      state.lastApiKey = req.headers['x-api-key'] || null;
      req.resume();
      req.on('end', () => {
        res.writeHead(inferenceStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: inferenceStatus === 200 }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  return {
    port,
    state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('GET /gateway/health is 100% passive: returns 200 backend=down when backend is down and never calls /v1/chat/completions', async () => {
  const closedPort = await getFreePort();
  const gw = await startGateway(closedPort, 'secret-tok');
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/gateway/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.gateway, 'up');
    assert.equal(body.backend, 'down');
    assert.equal(typeof body.gatewayVersion, 'string');
    assert.equal('inference' in body, false);
  } finally {
    await gw.close();
  }
});

test('GET /gateway/health does not call /v1/chat/completions when backend is up', async () => {
  const backend = await startMockBackend({ healthStatus: 200, inferenceStatus: 200 });
  const gw = await startGateway(backend.port, 'secret-tok');
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/gateway/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.gateway, 'up');
    assert.equal(body.backend, 'up');
    assert.equal(backend.state.healthCalls, 1);
    assert.equal(backend.state.inferenceCalls, 0);
  } finally {
    await gw.close();
    await backend.close();
  }
});

test('GET /health returns 503 when backend is down and 200 when backend /health is 200 (passive)', async () => {
  const closedPort = await getFreePort();
  const gwDown = await startGateway(closedPort, 'secret-tok');
  try {
    const resDown = await fetch(`http://127.0.0.1:${gwDown.port}/health`);
    assert.equal(resDown.status, 503);
    const bodyDown = await resDown.json();
    assert.equal(bodyDown.status, 'loading');
    assert.equal(bodyDown.gateway, 'up');
    assert.equal(bodyDown.backend, 'down');
  } finally {
    await gwDown.close();
  }

  const backend = await startMockBackend({ healthStatus: 200, inferenceStatus: 503 });
  const gwUp = await startGateway(backend.port, 'secret-tok');
  try {
    const resUp = await fetch(`http://127.0.0.1:${gwUp.port}/health`);
    assert.equal(resUp.status, 200);
    const bodyUp = await resUp.json();
    assert.equal(bodyUp.status, 'ok');
    assert.equal(bodyUp.gateway, 'up');
    assert.equal(bodyUp.backend, 'up');
    assert.equal(backend.state.inferenceCalls, 0);
  } finally {
    await gwUp.close();
    await backend.close();
  }
});

test('GET /gateway/health?probe=inference returns 200 inference=ok and forwards token when backend + inference are 200', async () => {
  const token = 'test-gateway-probe-token-999';
  const backend = await startMockBackend({ healthStatus: 200, inferenceStatus: 200 });
  const gw = await startGateway(backend.port, token);
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/gateway/health?probe=inference`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.gateway, 'up');
    assert.equal(body.backend, 'up');
    assert.equal(body.inference, 'ok');
    assert.equal(backend.state.inferenceCalls, 1);
    assert.equal(backend.state.lastAuth, `Bearer ${token}`);
    assert.equal(backend.state.lastApiKey, token);
  } finally {
    await gw.close();
    await backend.close();
  }
});

test('GET /gateway/health?probe=inference returns 503 degraded when /v1/chat/completions returns 503 or backend is down', async () => {
  const backend = await startMockBackend({ healthStatus: 200, inferenceStatus: 503 });
  const gw = await startGateway(backend.port, 'tok');
  try {
    const res = await fetch(`http://127.0.0.1:${gw.port}/gateway/health?probe=inference`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.status, 'degraded');
    assert.equal(body.gateway, 'up');
    assert.equal(body.backend, 'up');
    assert.equal(body.inference, 'down');
    assert.equal(backend.state.inferenceCalls, 1);
  } finally {
    await gw.close();
    await backend.close();
  }

  const closedPort = await getFreePort();
  const gwDown = await startGateway(closedPort, 'tok');
  try {
    const resDown = await fetch(`http://127.0.0.1:${gwDown.port}/gateway/health?probe=inference`);
    assert.equal(resDown.status, 503);
    const bodyDown = await resDown.json();
    assert.equal(bodyDown.status, 'degraded');
    assert.equal(bodyDown.gateway, 'up');
    assert.equal(bodyDown.backend, 'down');
    assert.equal(bodyDown.inference, 'down');
  } finally {
    await gwDown.close();
  }
});
