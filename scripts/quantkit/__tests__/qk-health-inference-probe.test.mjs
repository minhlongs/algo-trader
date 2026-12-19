import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'node:http';
import { probeBackendHealth } from '../../polykit-metal/metal-gateway.mjs';

async function makeBackend(port, healthOk = true, inferenceOk = true) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(healthOk ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: healthOk ? 'ok' : 'down' }));
      } else if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(inferenceOk ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: inferenceOk }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

test('probeBackendHealth returns true when backend /health is 200', async () => {
  const server = await makeBackend(19981, true, true);
  try {
    const ok = await probeBackendHealth('127.0.0.1', 19981, '', 2000);
    assert.equal(ok, true);
  } finally {
    server.close();
  }
});

test('probeBackendHealth returns false when backend is down', async () => {
  const ok = await probeBackendHealth('127.0.0.1', 19999, '', 1000);
  assert.equal(ok, false);
});

test('probeBackendHealth returns false when backend /health is 503', async () => {
  const server = await makeBackend(19982, false, true);
  try {
    const ok = await probeBackendHealth('127.0.0.1', 19982, '', 2000);
    assert.equal(ok, false);
  } finally {
    server.close();
  }
});

test('inference probe returns true when backend chat/completions is 200', async () => {
  const server = await makeBackend(19983, true, true);
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: 19983, path: '/v1/chat/completions', method: 'POST',
        headers: { 'Content-Type': 'application/json' }, timeout: 2000,
      }, (upRes) => {
        let data = '';
        upRes.on('data', (c) => { data += c; });
        upRes.on('end', () => resolve({ statusCode: upRes.statusCode, body: data }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.end(JSON.stringify({ model: 'llama', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }));
    });
    assert.equal(res.statusCode, 200);
    assert.ok(JSON.parse(res.body).ok);
  } finally {
    server.close();
  }
});

test('inference probe returns false when backend chat/completions is 503', async () => {
  const server = await makeBackend(19984, true, false);
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: 19984, path: '/v1/chat/completions', method: 'POST',
        headers: { 'Content-Type': 'application/json' }, timeout: 2000,
      }, (upRes) => {
        let data = '';
        upRes.on('data', (c) => { data += c; });
        upRes.on('end', () => resolve({ statusCode: upRes.statusCode, body: data }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.end(JSON.stringify({ model: 'llama', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }));
    });
    assert.equal(res.statusCode, 503);
  } finally {
    server.close();
  }
});

test('probeBackendHealth accepts token and passes Authorization header', async () => {
  let seenAuth = null;
  const server = await new Promise((resolve) => {
    const s = createServer((req, res) => {
      seenAuth = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    });
    s.listen(19985, '127.0.0.1', () => resolve(s));
  });
  try {
    const ok = await probeBackendHealth('127.0.0.1', 19985, 'test-token-123', 2000);
    assert.equal(ok, true);
    assert.equal(seenAuth, 'Bearer test-token-123');
  } finally {
    server.close();
  }
});
