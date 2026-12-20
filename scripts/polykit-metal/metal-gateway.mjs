#!/usr/bin/env node
/**
 * metal-gateway.mjs — Always-On Zero-Drop Local Keep-Alive Proxy for Apple Metal llama-server.
 *
 * Why this exists:
 *   Calling `llama serve` (:8090) directly from Claude Code CLI exposes every 1-second model
 *   reload, transient socket reset, or accidental shell proxy override as:
 *     "Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"
 *
 *   `metal-gateway.mjs` (:8091 -> :8090) stays listening 24/7 on 127.0.0.1 with HTTP Keep-Alive,
 *   constant-time Bearer/x-api-key verification, automatic backend wake-up, and transparent
 *   request holding/retrying (up to 45s) while streaming native Anthropic `/v1/messages` SSE
 *   byte-for-byte (preserving 100% of `cache_read_input_tokens`, `thinking`, and `tool_use`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createQosScheduler, parseKitQosHeaders } from './metal-gateway-qos.mjs';

const __filename = fileURLToPath(import.meta.url);
const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB safety cap

const RETRYABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function readExpectedToken(apiKeyFile, explicitToken = '') {
  if (explicitToken) return explicitToken;
  if (!apiKeyFile) return '';
  try {
    return fs.readFileSync(apiKeyFile, 'utf8').trim();
  } catch {
    return '';
  }
}

function verifyRequestToken(req, expectedToken, authRequired = true) {
  if (!authRequired) return true;
  if (!expectedToken) return false; // Fail CLOSED when auth is configured but key file is missing/empty
  const authHeader = String(req.headers['authorization'] || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const candidate = bearer || String(req.headers['x-api-key'] || '').trim();
  if (!candidate) return false;
  const aHash = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const bHash = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

function isStartLockActive(startLockPath) {
  if (!startLockPath || !fs.existsSync(startLockPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(startLockPath, 'utf8'));
    const pid = Number(data?.pid);
    const ts = Number(data?.ts);
    if (!Number.isInteger(pid) || pid <= 1) return false;
    if (Number.isFinite(ts) && Date.now() - ts > 120_000) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isRetryableUpstreamError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    RETRYABLE_CODES.has(code) ||
    /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|other side closed|connect timeout/i.test(msg)
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function probeBackendHealth(backendHost, backendPort, token, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const headers = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      headers['x-api-key'] = token;
    }
    const req = http.request(
      { host: backendHost, port: backendPort, path: '/health', method: 'GET', headers, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

export function createMetalGatewayServer(opts = {}) {
  const listenHost = opts.listenHost || '127.0.0.1';
  const backendHost = opts.backendHost || '127.0.0.1';
  if (!isLoopbackHost(listenHost) || !isLoopbackHost(backendHost)) {
    throw new Error(
      `Security policy violation: metal-gateway must bind and forward strictly on loopback (got listen=${listenHost}, backend=${backendHost}).`,
    );
  }

  const backendPort = Number(opts.backendPort) || 8090;
  const holdTimeoutMs = Number(opts.holdTimeoutMs) || 95_000;
  const retryIntervalMs = Number(opts.retryIntervalMs) || 450;
  const upstreamTtfbTimeoutMs = Number(opts.upstreamTtfbTimeoutMs) || 180_000;
  const sseIdleTimeoutMs = Number(opts.sseIdleTimeoutMs) || 45_000;
  const maxConcurrentMessages = Math.max(1, Number(opts.maxConcurrentMessages) || 3);
  const maxConcurrentBackground = Math.max(1, Number(opts.maxConcurrentBackground) || 1);
  const queueTimeoutMs = opts.queueTimeoutMs !== undefined ? Math.max(0, Number(opts.queueTimeoutMs) || 0) : 30_000;
  const maxQueueDepth = opts.maxQueueDepth !== undefined ? Math.max(0, Number(opts.maxQueueDepth) || 0) : 32;
  const apiKeyFile = opts.apiKeyFile || '';
  const explicitToken = opts.expectedToken || '';
  const authRequired = Boolean(apiKeyFile || explicitToken);
  const pauseAllPath = opts.pauseAllPath || '';
  const startLockPath = opts.startLockPath || '';
  const stateDir = opts.stateDir || (pauseAllPath ? path.dirname(pauseAllPath) : '');
  const wakeCommand = opts.wakeCommand || null; // optional { bin, args, env }
  const gatewayVersion = (() => {
    try { return String(Math.trunc(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs)); } catch { return 'unknown'; }
  })();
  let lastGwHudFlushMs = 0;

  const flushGwHudThrottled = (force = false) => {
    if (!stateDir) return;
    const now = Date.now();
    if (!force && now - lastGwHudFlushMs < 10_000) return;
    lastGwHudFlushMs = now;
    try {
      const denom = gwMetrics.inputTokens + gwMetrics.cacheReadTokens;
      const kvStr = denom > 0 ? `${((gwMetrics.cacheReadTokens / denom) * 100).toFixed(1)}%` : '--';
      const errs = gwMetrics.status429 + gwMetrics.status503 + gwMetrics.status504 + gwMetrics.idleKills;
      const line = `KV ${kvStr} | req ${gwMetrics.messagesTotal}${errs > 0 ? ` | err ${errs}` : ''}\n`;
      const target = path.join(stateDir, 'gw-hud.txt');
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, line, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch {
      // Non-fatal HUD flush
    }
  };

  const agent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 8,
    maxFreeSockets: 4,
    scheduling: 'lifo',
  });

  let activeMessageRequests = 0;
  const qosScheduler = createQosScheduler({
    maxConcurrentTotal: maxConcurrentMessages,
    maxConcurrentBackground,
    queueTimeoutMs,
    maxQueueDepth,
  });
  const startedAtMs = Date.now();
  const gwMetrics = {
    requestsTotal: 0,
    messagesTotal: 0,
    status429: 0,
    status503: 0,
    status504: 0,
    idleKills: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    maxTokensTruncated: 0,
  };

  const tapUsageChunk = (chunk) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str.includes('input_tokens')) {
      const mIn = str.match(/"input_tokens"\s*:\s*(\d+)/);
      if (mIn) gwMetrics.inputTokens += Number(mIn[1]);
    }
    if (str.includes('cache_read_input_tokens')) {
      const mCache = str.match(/"cache_read_input_tokens"\s*:\s*(\d+)/);
      if (mCache) gwMetrics.cacheReadTokens += Number(mCache[1]);
    }
    if (str.includes('output_tokens')) {
      const mOut = str.match(/"output_tokens"\s*:\s*(\d+)/);
      if (mOut) gwMetrics.outputTokens += Number(mOut[1]);
    }
    if (str.includes('"stop_reason":"max_tokens"') || str.includes('"stop_reason": "max_tokens"')) {
      gwMetrics.maxTokensTruncated += 1;
    }
  };

  let wakeInFlight = false;
  let lastWakeTs = 0;

  const triggerBackendWake = () => {
    if (!wakeCommand || wakeInFlight) return;
    if (pauseAllPath && fs.existsSync(pauseAllPath)) return;
    if (isStartLockActive(startLockPath)) return;
    const now = Date.now();
    if (now - lastWakeTs < 5000) return;
    wakeInFlight = true;
    lastWakeTs = now;
    try {
      const child = spawn(wakeCommand.bin, wakeCommand.args || [], {
        detached: true,
        stdio: 'ignore',
        env: wakeCommand.env || process.env,
      });
      child.on('exit', () => {
        wakeInFlight = false;
      });
      child.on('error', () => {
        wakeInFlight = false;
      });
      child.unref();
    } catch {
      wakeInFlight = false;
    }
  };

  const server = http.createServer(async (clientReq, clientRes) => {
    clientReq.socket?.setNoDelay?.(true);
    const reqUrl = clientReq.url || '/';

    // Unauthenticated lightweight gateway metrics endpoint (passive, loopback-only)
    if (clientReq.method === 'GET' && reqUrl === '/gateway/metrics') {
      const denom = gwMetrics.inputTokens + gwMetrics.cacheReadTokens;
      const kvCacheHitPct = denom > 0 ? Number(((gwMetrics.cacheReadTokens / denom) * 100).toFixed(1)) : null;
      const body = JSON.stringify({
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        activeMessageRequests,
        maxConcurrentMessages,
        kvCacheHitPct,
        qos: qosScheduler.getMetrics(),
        ...gwMetrics,
      });
      clientRes.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      clientRes.end(body);
      return;
    }

    // Unauthenticated lightweight gateway + backend status probe.
    // Passive by default on `/gateway/health` (always 200) and `/health` (200 if backend up, 503 if down).
    // Opt-in active inference probe only on `/gateway/health?probe=inference`.
    if (clientReq.method === 'GET' && (reqUrl === '/health' || reqUrl === '/gateway/health' || reqUrl.startsWith('/gateway/health?'))) {
      let pathname = reqUrl;
      let probeMode = null;
      try {
        const parsed = new URL(reqUrl, 'http://127.0.0.1');
        pathname = parsed.pathname;
        probeMode = parsed.searchParams.get('probe');
      } catch {
        pathname = reqUrl;
      }

      if (pathname === '/health' || pathname === '/gateway/health') {
        const tok = readExpectedToken(apiKeyFile, explicitToken);
        const backendUp = await probeBackendHealth(backendHost, backendPort, tok);

        if (pathname === '/gateway/health' && probeMode === 'inference') {
          let inferenceOk = false;
          if (backendUp) {
            try {
              const infRes = await new Promise((resolve, reject) => {
                const req = http.request({
                  host: backendHost,
                  port: backendPort,
                  path: '/v1/chat/completions',
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    ...(tok ? { Authorization: `Bearer ${tok}`, 'x-api-key': tok } : {}),
                  },
                  timeout: 5000,
                }, (res) => {
                  res.resume();
                  resolve({ ok: res.statusCode === 200 });
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
                req.end(JSON.stringify({ model: 'llama', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }));
              });
              inferenceOk = infRes.ok;
            } catch {
              inferenceOk = false;
            }
          }
          const backendReady = backendUp && inferenceOk;
          const statusCode = backendReady ? 200 : 503;
          const body = JSON.stringify({
            status: backendReady ? 'ok' : 'degraded',
            gateway: 'up',
            gatewayVersion,
            backend: backendUp ? 'up' : 'down',
            inference: inferenceOk ? 'ok' : 'down',
          });
          clientRes.writeHead(statusCode, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          clientRes.end(body);
          return;
        }

        const isGatewayOnly = pathname === '/gateway/health';
        const statusCode = isGatewayOnly ? 200 : backendUp ? 200 : 503;
        const body = JSON.stringify({
          status: isGatewayOnly ? 'ok' : backendUp ? 'ok' : 'loading',
          gateway: 'up',
          gatewayVersion,
          backend: backendUp ? 'up' : 'down',
        });
        clientRes.writeHead(statusCode, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        clientRes.end(body);
        return;
      }
    }

    const expectedToken = readExpectedToken(apiKeyFile, explicitToken);
    if (!verifyRequestToken(clientReq, expectedToken, authRequired)) {
      clientRes.writeHead(401, {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
      });
      clientRes.end(JSON.stringify({ error: { type: 'authentication_error', message: 'Invalid local gateway token' } }));
      return;
    }

    // Buffer incoming request payload safely so transient backend restarts can be retried transparently
    const chunks = [];
    let totalBytes = 0;
    try {
      for await (const chunk of clientReq) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          clientRes.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          clientRes.end(
            JSON.stringify({ error: { type: 'invalid_request_error', message: 'Request payload exceeds 32MB cap' } }),
            () => clientReq.destroy(),
          );
          return;
        }
        chunks.push(chunk);
      }
    } catch {
      if (!clientRes.headersSent) clientRes.destroy();
      return;
    }
    const bodyBuf = Buffer.concat(chunks);
    const deadline = Date.now() + holdTimeoutMs;

    const forwardHeaders = { ...clientReq.headers };
    const connTokens = String(clientReq.headers['connection'] || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    for (const hop of [
      'host',
      'connection',
      'proxy-connection',
      'keep-alive',
      'transfer-encoding',
      'te',
      'trailer',
      'upgrade',
      'expect',
      ...connTokens,
    ]) {
      delete forwardHeaders[hop];
    }
    forwardHeaders['host'] = `${backendHost}:${backendPort}`;
    // Disable gzip on loopback so SSE token deltas flush immediately with zero zlib buffering
    forwardHeaders['accept-encoding'] = 'identity';
    const methodUpper = String(clientReq.method || 'GET').toUpperCase();
    if (bodyBuf.length > 0 || methodUpper === 'POST' || methodUpper === 'PUT' || methodUpper === 'PATCH') {
      forwardHeaders['content-length'] = String(bodyBuf.length);
    }
    if (expectedToken) {
      forwardHeaders['authorization'] = `Bearer ${expectedToken}`;
      forwardHeaders['x-api-key'] = expectedToken;
    }

    gwMetrics.requestsTotal += 1;
    let normalizedPath = reqUrl;
    try {
      const safeUrl = reqUrl.replace(/^\/+/, '/');
      normalizedPath = new URL(safeUrl, 'http://127.0.0.1').pathname.replace(/\/{2,}/g, '/');
    } catch { /* fallback to raw reqUrl */ }
    const isMessagesRoute = normalizedPath === '/v1/messages' || normalizedPath.startsWith('/v1/messages/');
    const isInferenceRoute =
      isMessagesRoute ||
      normalizedPath === '/v1/chat/completions' ||
      normalizedPath === '/v1/completions' ||
      normalizedPath === '/completion';
    let releaseQos = null;
    if (isInferenceRoute) {
      if (clientRes.destroyed || clientRes.writableEnded) return;
      const qosMeta = parseKitQosHeaders(clientReq.headers);
      const abortCtrl = new AbortController();
      const onPreAbort = () => abortCtrl.abort();
      clientRes.once('close', onPreAbort);
      const slot = await qosScheduler.acquire({ ...qosMeta, signal: abortCtrl.signal });
      clientRes.removeListener('close', onPreAbort);
      if (!slot.ok) {
        if (slot.reason === 'client_aborted' || clientRes.destroyed || clientRes.writableEnded) return;
        gwMetrics.status429 += 1;
        flushGwHudThrottled(true);
        console.error(
          `[metal-gateway] 429 QoS ${slot.reason} (kit=${qosMeta.kitId} prio=${qosMeta.priority}) on ${reqUrl}`,
        );
        clientRes.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' });
        clientRes.end(JSON.stringify({ error: { type: 'rate_limit_error', message: `metal-gateway QoS ${slot.reason}` } }));
        return;
      }
      if (clientRes.destroyed || clientRes.writableEnded) {
        slot.release();
        return;
      }
      releaseQos = slot.release;
      gwMetrics.messagesTotal += 1;
      activeMessageRequests += 1;
    }
    let releasedConcurrency = false;
    const releaseConcurrency = () => {
      if (isInferenceRoute && !releasedConcurrency) {
        releasedConcurrency = true;
        activeMessageRequests = Math.max(0, activeMessageRequests - 1);
        releaseQos?.();
      }
    };
    clientRes.once('close', releaseConcurrency);
    clientRes.once('finish', releaseConcurrency);

    try {
    let attempt = 0;
    while (!clientRes.destroyed && !clientRes.writableEnded) {
      attempt += 1;
      const outcome = await new Promise((resolve) => {
        let settled = false;
        let clientAborted = false;
        let activeUpRes = null;
        let ttfbTimer = null;
        let idleTimer = null;

        const clearTimers = () => {
          if (ttfbTimer) { clearTimeout(ttfbTimer); ttfbTimer = null; }
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        };
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimers();
          clientRes.removeListener('close', onClientClose);
          resolve(result);
        };

        const upReq = http.request(
          {
            host: backendHost,
            port: backendPort,
            path: reqUrl,
            method: clientReq.method,
            headers: forwardHeaders,
            agent,
          },
          (upRes) => {
            activeUpRes = upRes;
            upRes.socket?.setNoDelay?.(true);
            // Retry 502/503 model-loading responses while within hold window (do NOT wake: backend is already booting)
            if ((upRes.statusCode === 502 || upRes.statusCode === 503) && Date.now() < deadline) {
              if (ttfbTimer) { clearTimeout(ttfbTimer); ttfbTimer = null; }
              gwMetrics.status503 += 1;
              upRes.resume();
              finish({ retry: true, shouldWake: false, reason: `HTTP_${upRes.statusCode}` });
              return;
            }
            const resHeaders = { ...upRes.headers, 'x-polykit-gateway-attempts': String(attempt) };
            delete resHeaders['connection'];
            delete resHeaders['keep-alive'];
            delete resHeaders['proxy-connection'];
            delete resHeaders['transfer-encoding'];
            delete resHeaders['upgrade'];
            clientRes.writeHead(upRes.statusCode || 200, resHeaders);
            clientRes.flushHeaders?.();
            // Keep first-token timer (180s) armed across long prompt-eval/prefill until the FIRST data chunk arrives,
            // then switch to sseIdleTimeoutMs (45s) between subsequent chunks.
            let firstChunkSeen = false;
            const armIdleTimer = () => {
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                gwMetrics.idleKills += 1;
                flushGwHudThrottled(true);
                console.error(
                  `[metal-gateway] SSE idle timeout (${sseIdleTimeoutMs}ms) killing stalled stream on ${reqUrl}`,
                );
                upReq.destroy();
                upRes.destroy();
                clientRes.destroy();
                finish({ retry: false, shouldWake: false });
              }, sseIdleTimeoutMs);
            };
            upRes.on('data', (chunk) => {
              if (!firstChunkSeen) {
                firstChunkSeen = true;
                if (ttfbTimer) { clearTimeout(ttfbTimer); ttfbTimer = null; }
              }
              armIdleTimer();
              if (isMessagesRoute) tapUsageChunk(chunk);
            });
            upRes.pipe(clientRes);
            upRes.on('end', () => {
              if (isMessagesRoute) flushGwHudThrottled();
              finish({ retry: false, shouldWake: false });
            });
            upRes.on('close', () => finish({ retry: false, shouldWake: false }));
            upRes.on('error', () => {
              clientRes.destroy();
              finish({ retry: false, shouldWake: false });
            });
          },
        );

        ttfbTimer = setTimeout(() => {
          gwMetrics.status504 += 1;
          flushGwHudThrottled(true);
          console.error(
            `[metal-gateway] 504 first-token timeout (${upstreamTtfbTimeoutMs}ms) on ${reqUrl}`,
          );
          upReq.destroy();
          activeUpRes?.destroy();
          if (!clientRes.headersSent) {
            clientRes.writeHead(504, { 'Content-Type': 'application/json' });
            clientRes.end(JSON.stringify({ error: { type: 'timeout_error', message: 'Local Metal backend first-token timeout' } }));
          } else {
            clientRes.destroy();
          }
          finish({ retry: false, shouldWake: false });
        }, upstreamTtfbTimeoutMs);

        function onClientClose() {
          if (!clientRes.writableEnded) {
            clientAborted = true;
            upReq.destroy();
            activeUpRes?.destroy();
          }
        }
        clientRes.once('close', onClientClose);

        upReq.on('error', (err) => {
          if (clientAborted || clientRes.destroyed || clientRes.socket?.destroyed) {
            finish({ retry: false, shouldWake: false });
            return;
          }
          if (!clientRes.headersSent && isRetryableUpstreamError(err) && Date.now() < deadline) {
            finish({ retry: true, shouldWake: true, reason: err.code || err.message });
            return;
          }
          if (!clientRes.headersSent) {
            clientRes.writeHead(503, { 'Content-Type': 'application/json' });
            clientRes.end(
              JSON.stringify({
                error: {
                  type: 'overloaded_error',
                  message: `Local Metal backend (${backendHost}:${backendPort}) unavailable after holding ${Math.round(holdTimeoutMs / 1000)}s: ${err.code || err.message}`,
                },
              }),
            );
          }
          finish({ retry: false, shouldWake: false });
        });

        if (bodyBuf.length > 0) upReq.write(bodyBuf);
        upReq.end();
      });

      if (!outcome.retry || clientRes.destroyed) return;
      if (outcome.shouldWake) triggerBackendWake();
      await sleep(Math.min(retryIntervalMs * Math.min(attempt, 3), Math.max(50, deadline - Date.now())));
    }
    } finally {
      releaseConcurrency();
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 0; // Disable Node's 5m timeout for long LLM streaming turns

  const closeAll = () => {
    agent.destroy();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  };

  return { server, closeAll };
}

function parseCliFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

const isDirectCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
})();

if (isDirectCli) {
  process.on('SIGPIPE', () => {});
  const flags = parseCliFlags(process.argv.slice(2));
  const listenHost = flags['host'] || '127.0.0.1';
  const listenPort = Number(flags['port']) || 8091;
  const backendPort = Number(flags['backend-port']) || 8090;
  const apiKeyFile = flags['api-key-file'] || '';
  const pauseAllPath = flags['pause-file'] || '';
  const startLockPath = flags['start-lock-file'] || '';
  const polykitScript = flags['polykit-script'] || '';

  const wakeCommand = polykitScript
    ? {
        bin: process.execPath,
        args: ['--no-warnings', polykitScript, 'start', '--backend-only'],
        env: process.env,
      }
    : null;

  const { server, closeAll } = createMetalGatewayServer({
    listenHost,
    backendHost: '127.0.0.1',
    backendPort,
    apiKeyFile,
    pauseAllPath,
    startLockPath,
    wakeCommand,
  });

  server.listen(listenPort, listenHost, () => {
    console.log(
      `[metal-gateway] Always-on keep-alive proxy listening on http://${listenHost}:${listenPort} -> http://127.0.0.1:${backendPort}`,
    );
  });

  const shutdown = () => {
    closeAll().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
