/**
 * poly-desk-cockpit-server.ts — Localhost-Only (127.0.0.1) Read-Only SSE Cockpit Server (< 130 LOC).
 *
 * Strictly bound to 127.0.0.1, read-only, validated port, generic error body,
 * guarded SSE writes, and immediate shutdown teardown even with active SSE clients.
 */

import * as http from 'node:http';
import { buildDeskCockpitSnapshot } from './poly-desk-cockpit-data';
import { renderDeskCockpitHtml } from './poly-desk-cockpit-html';

export interface DeskCockpitServerOpts {
  port?: number;
  intervalMs?: number;
  dbPath?: string;
  hyperforestPath?: string;
}

export interface DeskCockpitServerHandle {
  url: string;
  port: number;
  /** The live http.Server — exposed so callers/tests can assert the ACTUAL bind address. */
  server: http.Server;
  close: () => Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
};

export function createDeskCockpitServer(opts: DeskCockpitServerOpts = {}): {
  server: http.Server;
  shutdown: () => Promise<void>;
} {
  const intervalMs = Math.max(1_000, Math.min(60_000, Math.round(opts.intervalMs ?? 3_000)));
  const html = renderDeskCockpitHtml();
  const activeTimers = new Set<ReturnType<typeof setInterval>>();
  const activeClients = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method !== 'GET') {
      res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (urlPath === '/api/snapshot') {
      try {
        const snap = buildDeskCockpitSnapshot({ dbPath: opts.dbPath, hyperforestPath: opts.hyperforestPath });
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(snap));
      } catch {
        res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'snapshot_unavailable' }));
      }
      return;
    }

    if (urlPath === '/api/stream') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      activeClients.add(res);
      let timer: ReturnType<typeof setInterval> | null = null;
      const cleanup = (): void => {
        if (timer) {
          clearInterval(timer);
          activeTimers.delete(timer);
          timer = null;
        }
        activeClients.delete(res);
      };
      const push = (): void => {
        if (res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        try {
          const snap = buildDeskCockpitSnapshot({ dbPath: opts.dbPath, hyperforestPath: opts.hyperforestPath });
          res.write(`data: ${JSON.stringify(snap)}\n\n`);
        } catch {
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(': snapshot-retry\n\n');
            } catch {
              cleanup();
            }
          }
        }
      };
      push();
      timer = setInterval(push, intervalMs);
      activeTimers.add(timer);
      res.on('close', cleanup);
      return;
    }

    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  const shutdown = (): Promise<void> =>
    new Promise<void>((resolve) => {
      for (const t of activeTimers) clearInterval(t);
      activeTimers.clear();
      for (const client of activeClients) {
        try {
          client.end();
        } catch {
          // ignore already-closed sockets
        }
      }
      activeClients.clear();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });

  return { server, shutdown };
}

export async function startDeskCockpitServer(opts: DeskCockpitServerOpts = {}): Promise<DeskCockpitServerHandle> {
  const port = opts.port ?? 4190;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid port: ${String(port)} (expected integer 0..65535)`);
  }
  const { server, shutdown } = createDeskCockpitServer(opts);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    server,
    close: shutdown,
  };
}
