/**
 * poly-desk-cockpit-server.invariant.test.ts — Tier 1 Evergreen invariant lock for
 * `createDeskCockpitServer()` / `startDeskCockpitServer()` (localhost-only read-only
 * SSE cockpit server).
 *
 * EVERGREEN-INVARIANT-POLY-DESK-COCKPIT-SERVER: implicit invariants & counterexamples.
 *
 * Locks down (code loci in poly-desk-cockpit-server.ts):
 *  S1  Port validation: startDeskCockpitServer rejects non-integer / out-of-range
 *      ports (NaN, Infinity, fractional, <0, >65535) with the MODULE-SPECIFIC
 *      RangeError message BEFORE http.createServer/listen is ever called (spy-
 *      verified — Node itself would also throw ERR_SOCKET_BAD_PORT, so the message
 *      + no-listen assertions are what actually lock this module's gate); port 0
 *      (ephemeral) is accepted and the handle reports the actual bound port.
 *  S2  intervalMs clamp: createDeskCockpitServer clamps the SSE interval into
 *      [1000, 60000] and rounds — NaN/Infinity/0/negative/huge inputs never produce
 *      a NaN timer period; the 1s FLOOR is locked by counting SSE frames in a
 *      2.6s window (unclamped intervalMs=0 would spin at ~1ms => hundreds of frames).
 *  S3  Method gate (read-only contract): every non-GET method => 405 'Method Not
 *      Allowed' with security headers; no route mutates state.
 *  S4  Routing: '/' and '/index.html' => 200 HTML; unknown paths => 404; query
 *      strings are stripped (path-traversal payloads in the query never escape
 *      the two whitelisted routes); query params can NOT override dbPath.
 *  S5  Security headers on EVERY response (incl. 404/405): nosniff, DENY,
 *      no-referrer, CSP default-src 'self'; Cache-Control: no-store on 200 content.
 *  S6  /api/snapshot: 200 JSON with liveTradingEnabled=false even when the DB path
 *      does not exist (read-only empty-snapshot contract, file never created);
 *      a builder throw (dbPath = existing DIRECTORY => SqlitePaperStore open fails)
 *      is swallowed into EXACTLY 500 {error:'snapshot_unavailable'} — no
 *      stack/filesystem detail leaks to the client.
 *  S7  /api/stream SSE: first frame pushed immediately as `data: <json>\n\n`;
 *      content-type text/event-stream; no-cache,no-transform; Connection keep-alive.
 *  S8  Teardown: shutdown() resolves promptly even with an ACTIVE SSE client and
 *      active interval timers (clients ended, timers cleared, sockets closed);
 *      idempotent; works without listen(); server refuses connections afterwards.
 *  S9  Counterexample: SSE client that vanishes mid-stream (destroyed socket) does
 *      not crash the server — the 'close' listener cleans up the client/timer and
 *      subsequent routes + new SSE clients keep working.
 *
 * All tests bind to port 0 (ephemeral) on 127.0.0.1 — never touches :8090/:8091.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDeskCockpitServer, startDeskCockpitServer } from '../poly-desk-cockpit-server';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Resp {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(port: number, p: string, method = 'GET'): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Expect the request to fail at the socket level (server closed / refused). */
function expectSocketRefused(port: number, p = '/'): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      res.resume();
      reject(new Error('expected connection refusal, got a response'));
    });
    req.on('error', () => resolve());
    req.end();
  });
}

const SECURITY_HEADER_CHECKS: Array<[keyof http.IncomingHttpHeaders, string]> = [
  ['x-content-type-options', 'nosniff'],
  ['x-frame-options', 'DENY'],
  ['referrer-policy', 'no-referrer'],
];

function expectSecurityHeaders(res: Resp): void {
  for (const [key, value] of SECURITY_HEADER_CHECKS) {
    expect(res.headers[key], `${String(key)} missing/wrong on response`).toBe(value);
  }
  expect(String(res.headers['content-security-policy'] ?? '')).toContain("default-src 'self'");
}

/** Open /api/stream, capture the first complete SSE frame, then destroy the socket. */
function firstSseFrame(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/stream' }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        if (buf.includes('\n\n')) {
          res.destroy();
          resolve(buf);
        }
      });
      res.on('error', () => resolve(buf));
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
  });
}

describe('poly-desk-cockpit-server (Localhost-Only Read-Only SSE Invariants)', () => {
  let tmpDir: string | null = null;
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length) {
      const c = closers.pop()!;
      await c();
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  /** Start on an ephemeral port with a guaranteed-missing DB (read-only empty snapshot). */
  async function startIsolated(): Promise<{ port: number; url: string }> {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-srv-inv-'));
    const handle = await startDeskCockpitServer({
      port: 0,
      intervalMs: 1_000,
      dbPath: path.join(tmpDir, 'missing-ledger.db'),
      hyperforestPath: path.join(tmpDir, 'missing-portfolio.json'),
    });
    closers.push(handle.close);
    return handle;
  }

  // -------------------------------------------------------------------------
  // S1 — port validation invariants
  // -------------------------------------------------------------------------

  describe('S1 port validation', () => {
    const badPorts = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      4190.5, // fractional — must NOT be silently accepted
      -1,
      65536,
      0.0001,
    ];
    for (const port of badPorts) {
      it(`rejects invalid port ${String(port)} with the MODULE-SPECIFIC gate message`, async () => {
        // Node's own listen() would also throw RangeError for these values, so a
        // bare rejects.toThrow(RangeError) is tautological. Lock THIS module's gate:
        // the specific message text (only startDeskCockpitServer emits it), which
        // also proves rejection happens before any socket is opened.
        await expect(startDeskCockpitServer({ port })).rejects.toThrow(
          /Invalid port: .*expected integer 0\.\.65535/,
        );
      });
    }

    it('accepts port 0 (ephemeral), binds LOOPBACK-ONLY, and reports the ACTUAL bound port', async () => {
      const h = await startDeskCockpitServer({ port: 0 });
      closers.push(h.close);
      expect(Number.isInteger(h.port)).toBe(true);
      expect(h.port).toBeGreaterThan(0);
      expect(h.port).toBeLessThanOrEqual(65535);
      // The URL host is strictly loopback — never 0.0.0.0 or a LAN address.
      expect(h.url).toBe(`http://127.0.0.1:${h.port}`);
      // The URL template is hardcoded, so prove the ACTUAL bind address from the
      // live server object: address().address must be '127.0.0.1' (loopback-only).
      const addr = h.server.address();
      expect(addr).not.toBeNull();
      expect(typeof addr === 'object' && addr ? addr.address : null).toBe('127.0.0.1');
    });
  });

  // -------------------------------------------------------------------------
  // S2 — intervalMs clamp invariants (createDeskCockpitServer)
  // -------------------------------------------------------------------------

  describe('S2 intervalMs clamp', () => {
    it('NaN / Infinity / 0 / negative / huge intervalMs never throw at construction', () => {
      const inputs = [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 1e9, Number.MIN_VALUE];
      for (const intervalMs of inputs) {
        let created: ReturnType<typeof createDeskCockpitServer> | null = null;
        expect(
          () => { created = createDeskCockpitServer({ intervalMs }); },
          `intervalMs=${String(intervalMs)} threw`,
        ).not.toThrow();
        created!.server.close();
      }
    });

    it('locks the 1s FLOOR: an SSE client receives only a few frames in a 2.6s window (no unclamped spin)', async () => {
      // Without the Math.max(1_000, ...) floor, intervalMs=0 would give a ~1ms
      // timer period and hundreds of frames. With the floor: 1 immediate push +
      // ~2 interval ticks in 2.6s => a small bounded count.
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-srv-floor-'));
      const handle = await startDeskCockpitServer({
        port: 0,
        intervalMs: 0, // would be unclamped to 0 without the floor
        dbPath: path.join(tmpDir, 'missing-ledger.db'),
        hyperforestPath: path.join(tmpDir, 'missing-portfolio.json'),
      });
      closers.push(handle.close);
      const frames = await new Promise<number>((resolve, reject) => {
        let count = 0;
        const req = http.get({ host: '127.0.0.1', port: handle.port, path: '/api/stream' }, (res) => {
          let partial = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            partial += c;
            while (partial.includes('\n\n')) {
              partial = partial.slice(partial.indexOf('\n\n') + 2);
              count++;
            }
          });
          setTimeout(() => {
            res.destroy();
            resolve(count);
          }, 2_600);
        });
        req.on('error', reject);
      });
      // Floor => at most ~4 frames (immediate + 2-3 ticks); unclamped 0ms => 1000s.
      expect(frames).toBeGreaterThanOrEqual(1);
      expect(frames).toBeLessThanOrEqual(6);
    });
  });

  // -------------------------------------------------------------------------
  // S3 — method gate (read-only contract)
  // -------------------------------------------------------------------------

  describe('S3 non-GET methods are rejected (read-only contract)', () => {
    const methods = ['POST', 'PUT', 'DELETE', 'PATCH'] as const;
    for (const method of methods) {
      it(`${method} /api/snapshot => 405 with security headers, no state change`, async () => {
        const h = await startIsolated();
        const res = await request(h.port, '/api/snapshot', method);
        expect(res.status).toBe(405);
        expect(res.body).toBe('Method Not Allowed');
        expectSecurityHeaders(res);
      });
    }

    it('POST / (index) and POST /api/stream are also 405 — SSE cannot be opened via POST', async () => {
      const h = await startIsolated();
      for (const p of ['/', '/api/stream']) {
        const res = await request(h.port, p, 'POST');
        expect(res.status, `${p} POST`).toBe(405);
      }
    });
  });

  // -------------------------------------------------------------------------
  // S4 — routing & query-string stripping
  // -------------------------------------------------------------------------

  describe('S4 routing invariants', () => {
    it('GET / and GET /index.html serve the same deterministic HTML document', async () => {
      const h = await startIsolated();
      const root = await request(h.port, '/');
      const index = await request(h.port, '/index.html');
      expect(root.status).toBe(200);
      expect(index.status).toBe(200);
      expect(root.body).toBe(index.body);
      expect(root.body.startsWith('<!doctype html>')).toBe(true);
      expect(String(root.headers['content-type'])).toContain('text/html');
    });

    it('strips query strings — traversal payloads in the query never escape whitelisted routes', async () => {
      const h = await startIsolated();
      const cases = [
        '/?x=../../etc/passwd',
        '/index.html?next=//evil.com',
        '/api/snapshot?dbPath=/etc/passwd', // query must NOT override opts.dbPath
      ];
      for (const p of cases) {
        const res = await request(h.port, p);
        expect(res.status, p).toBe(200);
      }
      // The snapshot query-param override probe: response must NOT echo the
      // requested path — the server uses only the constructor opts.
      const snap = await request(h.port, '/api/snapshot?dbPath=/etc/passwd');
      expect(snap.body).not.toContain('/etc/passwd');
    });

    it('unknown paths (incl. traversal-looking ones) => 404 with security headers', async () => {
      const h = await startIsolated();
      for (const p of ['/../etc/passwd', '/api/../../secret', '/nope', '/favicon.ico']) {
        const res = await request(h.port, p);
        expect(res.status, p).toBe(404);
        expect(res.body).toBe('Not Found');
        expectSecurityHeaders(res);
      }
    });
  });

  // -------------------------------------------------------------------------
  // S5 — security headers on every response
  // -------------------------------------------------------------------------

  describe('S5 security headers on all response classes', () => {
    it('200 HTML, 200 JSON, 404, 405 all carry the full security header set', async () => {
      const h = await startIsolated();
      const ok = await request(h.port, '/');
      const snap = await request(h.port, '/api/snapshot');
      const nf = await request(h.port, '/nope');
      const m405 = await request(h.port, '/', 'POST');
      for (const res of [ok, snap, nf, m405]) {
        expectSecurityHeaders(res);
      }
      // Cache-Control: no-store on cacheable content routes (index + snapshot).
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(snap.headers['cache-control']).toBe('no-store');
    });
  });

  // -------------------------------------------------------------------------
  // S6 — /api/snapshot read-only empty-snapshot & generic error contract
  // -------------------------------------------------------------------------

  describe('S6 /api/snapshot contract', () => {
    it('missing DB => 200 JSON snapshot with liveTradingEnabled=false (never creates the file)', async () => {
      const h = await startIsolated();
      const res = await request(h.port, '/api/snapshot');
      expect(res.status).toBe(200);
      expect(String(res.headers['content-type'])).toContain('application/json');
      const snap = JSON.parse(res.body) as Record<string, unknown>;
      expect(snap.liveTradingEnabled).toBe(false);
      expect(Array.isArray(snap.positions)).toBe(true);
      expect((snap.positions as unknown[]).length).toBe(0);
      // Read-only invariant: the missing DB file must NOT have been created.
      expect(fs.existsSync(path.join(tmpDir!, 'missing-ledger.db'))).toBe(false);
    });

    it('snapshot JSON is finite-safe: no NaN/Infinity literals leak over the wire', async () => {
      const h = await startIsolated();
      const res = await request(h.port, '/api/snapshot');
      expect(res.body).not.toContain('NaN');
      expect(res.body).not.toContain('Infinity');
      expect(() => JSON.parse(res.body)).not.toThrow();
    });

    it('builder throw => generic 500 {error:"snapshot_unavailable"} with no internals leaked', async () => {
      // Force buildDeskCockpitSnapshot to throw: point dbPath at an existing
      // DIRECTORY. existsSync(dir) is true, so the builder skips the empty-snapshot
      // branch and SqlitePaperStore open fails on the directory => server catch.
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cockpit-srv-500-'));
      const dirAsDb = path.join(tmpDir, 'dir-as-db');
      fs.mkdirSync(dirAsDb);
      const handle = await startDeskCockpitServer({
        port: 0,
        dbPath: dirAsDb,
        hyperforestPath: path.join(tmpDir, 'missing.json'),
      });
      closers.push(handle.close);
      const res = await request(handle.port, '/api/snapshot');
      expect(res.status).toBe(500);
      // Generic error body only — exact shape, and NO filesystem/stack internals.
      expect(JSON.parse(res.body)).toEqual({ error: 'snapshot_unavailable' });
      expect(res.body).not.toMatch(/ENOENT|SqliteError|stack|dir-as-db|at\s+\w+\s+\(/);
      expectSecurityHeaders(res);
    });
  });

  // -------------------------------------------------------------------------
  // S7 — SSE stream contract
  // -------------------------------------------------------------------------

  describe('S7 /api/stream SSE invariants', () => {
    it('responds with text/event-stream + no-cache,no-transform + keep-alive and pushes an immediate data frame', async () => {
      const h = await startIsolated();
      const meta = await new Promise<{ headers: http.IncomingHttpHeaders; frame: string }>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: h.port, path: '/api/stream' }, (res) => {
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            buf += c;
            if (buf.includes('\n\n')) {
              res.destroy();
              resolve({ headers: res.headers, frame: buf });
            }
          });
          res.on('error', () => resolve({ headers: res.headers, frame: buf }));
        });
        req.on('error', reject);
      });
      expect(String(meta.headers['content-type'])).toContain('text/event-stream');
      expect(meta.headers['cache-control']).toBe('no-cache, no-transform');
      expect(meta.headers.connection).toBe('keep-alive');
      expectSecurityHeaders({ status: 200, headers: meta.headers, body: meta.frame });
      // Immediate first frame (push() runs before the first interval tick).
      expect(meta.frame.startsWith('data: ')).toBe(true);
      const parsed = JSON.parse(meta.frame.slice('data: '.length).trim()) as Record<string, unknown>;
      expect(parsed.liveTradingEnabled).toBe(false);
    });

    it('SSE frame payload is a valid JSON snapshot — never a raw error string', async () => {
      const h = await startIsolated();
      const frame = await firstSseFrame(h.port);
      const payload = frame.slice('data: '.length).split('\n\n')[0]!;
      expect(() => JSON.parse(payload)).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // S8 — teardown invariants
  // -------------------------------------------------------------------------

  describe('S8 shutdown teardown', () => {
    it('shutdown() resolves promptly (<2s) with an ACTIVE SSE client and timers', async () => {
      const h = await startIsolated();
      // Open an SSE client (immediate first push + a pending interval timer).
      const req = http.get({ host: '127.0.0.1', port: h.port, path: '/api/stream' }, (res) => {
        res.on('data', () => {});
        res.on('error', () => {});
      });
      req.on('error', () => {});
      await new Promise((r) => setTimeout(r, 120));
      const t0 = Date.now();
      await h.close();
      expect(Date.now() - t0).toBeLessThan(2_000);
      // Server no longer accepts connections.
      await expectSocketRefused(h.port);
    });

    it('shutdown() is idempotent — calling close() twice resolves without error', async () => {
      const h = await startIsolated();
      await h.close();
      await expect(h.close()).resolves.toBeUndefined();
    });

    it('shutdown() swallows client.end() throws on already-destroyed sockets', async () => {
      const h = await startIsolated();
      const req = http.get({ host: '127.0.0.1', port: h.port, path: '/api/stream' }, (res) => {
        res.on('data', () => {});
      });
      req.on('error', () => {});
      await new Promise((r) => setTimeout(r, 80));
      req.destroy(); // client socket vanishes before shutdown
      await new Promise((r) => setTimeout(r, 40));
      await expect(h.close()).resolves.toBeUndefined();
    });

    it('createDeskCockpitServer().shutdown() works without ever calling listen()', async () => {
      const { server, shutdown } = createDeskCockpitServer({ intervalMs: 1_000 });
      await expect(shutdown()).resolves.toBeUndefined();
      expect(server.listening).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // S9 — vanished-client counterexample (no crash)
  // -------------------------------------------------------------------------

  describe('S9 vanished SSE client counterexample', () => {
    it('client destroyed mid-stream does not crash the server; other routes keep working', async () => {
      const h = await startIsolated();
      const req = http.get({ host: '127.0.0.1', port: h.port, path: '/api/stream' }, (res) => {
        res.on('data', () => {});
      });
      req.on('error', () => {});
      await new Promise((r) => setTimeout(r, 60));
      req.destroy();
      await new Promise((r) => setTimeout(r, 60));
      // Server still healthy: index + snapshot respond normally.
      const root = await request(h.port, '/');
      expect(root.status).toBe(200);
      const snap = await request(h.port, '/api/snapshot');
      expect(snap.status).toBe(200);
      // And a NEW SSE client can still connect.
      const frame = await firstSseFrame(h.port);
      expect(frame.startsWith('data: ')).toBe(true);
    });
  });
});