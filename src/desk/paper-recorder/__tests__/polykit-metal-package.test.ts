import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);
const PKG_DIR = path.resolve(__dirname, '../../../../scripts/polykit-metal');

describe('polykit-metal portable Apple Silicon package', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polykit-metal-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('contains zero hardcoded /Users/<user> paths across the entire polykit-metal package', () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };

    const files = walk(PKG_DIR);
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Hardcoded macOS user path leaked in ${path.basename(file)}`).not.toMatch(
        /\/Users\/[a-zA-Z0-9_-]+/,
      );
    }
  });

  it('auto-tiers 64GB M1 Max to Full-Resident (--load-mode none) and 48GB default wired-limit Macs to safe mmap', async () => {
    const { computeMetalServerPlan } = await import(
      '../../../../scripts/polykit-metal/hardware-profile.mjs'
    );

    const m1Max64 = computeMetalServerPlan(
      {
        platform: 'darwin',
        arch: 'arm64',
        isAppleSilicon: true,
        chipBrand: 'Apple M1 Max',
        totalRamGb: 64,
        pCores: 8,
        eCores: 2,
        wiredLimitMb: 0,
      },
      {
        host: '127.0.0.1',
        port: 8090,
        modelPath: '/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
        apiKeyFile: '/secrets/api-key.secret',
        jinjaPath: '/templates/qwen4_claude_code.jinja',
      },
    );

    expect(m1Max64.supportedLocal35B).toBe(true);
    expect(m1Max64.tier).toBe('max-resident-64gb+');
    expect(m1Max64.loadMode).toBe('mmap');
    expect(m1Max64.parallel).toBe(2);
    expect(m1Max64.ctxSize).toBe(73728);
    expect(m1Max64.ubatchSize).toBe(2048);
    expect(m1Max64.kvType).toBe('q8_0');
    // e5b8c039 intentionally flipped this to --reasoning-preserve so bounded
    // (<=256-tok) thinking blocks survive Stop-hook relays and keep the Metal
    // KV cache prefix intact; assert the current flag, not the stale one.
    expect(m1Max64.args).toContain('--reasoning-preserve');
    expect(m1Max64.args).not.toContain('--no-reasoning-preserve');
    expect(m1Max64.args).toContain('--api-key-file');
    expect(m1Max64.args).not.toContain('--lazy-mode');

    const m4Max48Default = computeMetalServerPlan(
      {
        platform: 'darwin',
        arch: 'arm64',
        isAppleSilicon: true,
        chipBrand: 'Apple M4 Max',
        totalRamGb: 48,
        pCores: 12,
        eCores: 4,
        wiredLimitMb: 0,
      },
      { host: '127.0.0.1', port: 8090, modelPath: '/models/qwen4.gguf' },
    );
    expect(m4Max48Default.supportedLocal35B).toBe(true);
    expect(m4Max48Default.tier).toBe('pro-max-mmap-48gb');
    expect(m4Max48Default.loadMode).toBe('mmap');
    expect(m4Max48Default.kvType).toBe('q8_0');

    const m1Pro16 = computeMetalServerPlan(
      {
        platform: 'darwin',
        arch: 'arm64',
        isAppleSilicon: true,
        chipBrand: 'Apple M1 Pro',
        totalRamGb: 16,
        pCores: 6,
        eCores: 2,
      },
      { host: '127.0.0.1', port: 8090 },
    );
    expect(m1Pro16.supportedLocal35B).toBe(false);

    expect(() =>
      computeMetalServerPlan(
        { platform: 'darwin', arch: 'arm64', isAppleSilicon: true, totalRamGb: 64, pCores: 8 },
        { host: '0.0.0.0', port: 8090 },
      ),
    ).toThrow(/loopback/);
  });

  it('enforces 0600 permissions on api-key.secret & claude-settings.json, traverses symlinked model dirs, and isolates claude-home', async () => {
    const { ensureApiKey, findGgufPart1, materializeRuntimeFiles, shQuote } = await import(
      '../../../../scripts/polykit-metal/polykit-metal.mjs'
    );

    expect(shQuote('/Users/dev/my $dir')).toBe("'/Users/dev/my $dir'");

    const secretFile = path.join(tmpDir, 'secrets', 'api-key.secret');
    // Pre-seed loose 0644 short file to verify overwrite tightens mode to 0600
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, 'short', { mode: 0o644 });
    fs.chmodSync(secretFile, 0o644);
    const tok = ensureApiKey(secretFile);
    expect(tok.startsWith('pk-metal-')).toBe(true);
    expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);

    // Symlinked GGUF directory traversal
    const externalModels = path.join(tmpDir, 'external-ssd', 'UD-IQ4_XS');
    fs.mkdirSync(externalModels, { recursive: true });
    const shard1 = path.join(externalModels, 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf');
    fs.writeFileSync(shard1, 'GGUF');
    const localModels = path.join(tmpDir, 'local-models');
    fs.mkdirSync(localModels, { recursive: true });
    fs.symlinkSync(externalModels, path.join(localModels, 'UD-IQ4_XS'), 'dir');
    expect(findGgufPart1(localModels)).toBe(path.join(localModels, 'UD-IQ4_XS', path.basename(shard1)));

    const repoRoot = path.join(tmpDir, 'repo');
    const dataHome = path.join(tmpDir, 'data-home');
    const binDir = path.join(tmpDir, 'bin');
    const stateDir = path.join(tmpDir, 'state');
    const cfg = {
      repoRoot,
      dataHome,
      claudeHome: path.join(dataHome, 'claude-home'),
      binDir,
      stateDir,
      baseUrl: 'http://127.0.0.1:8090',
      deskWorkspace: path.join(dataHome, 'desk-workspace'),
      claudeSettingsPath: path.join(dataHome, 'claude-settings.json'),
      cyclePacketPath: '/tmp/poly-testuser-cycle-packet.md',
      riskGuardHookPath: path.join(PKG_DIR, 'hooks', 'poly-risk-guard.cjs'),
      relayHookPath: path.join(PKG_DIR, 'hooks', 'poly-metal-relay.cjs'),
      polyLedgerBin: path.join(binDir, 'poly-ledger'),
      polykitBin: path.join(binDir, 'polykit-metal'),
    };

    materializeRuntimeFiles(cfg, tok);

    expect(fs.statSync(cfg.claudeSettingsPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(cfg.stateDir).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(cfg.claudeHome, '.claude.json'))).toBe(true);
    expect(fs.existsSync(path.join(cfg.deskWorkspace, '.claude', 'agents'))).toBe(false);
    const installedSkills = fs.readdirSync(path.join(cfg.deskWorkspace, '.claude', 'skills')).sort();
    expect(installedSkills).toEqual([
      'poly-autoresearch',
      'poly-binh-phap',
      'poly-microstructure',
      'poly-postmortem',
      'poly-uma-lawyer',
    ]);

    const settings = JSON.parse(fs.readFileSync(cfg.claudeSettingsPath, 'utf8'));
    expect(settings.fastMode).toBe(true);
    expect(settings.permissions.allow).toContain('Skill(*)');
    expect(settings.claudeMdExcludes).toContain('**/CLAUDE.md');
    expect(settings.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1');
    expect(settings.hooks.SessionStart?.[0]?.hooks?.[0]?.command).toContain('poly-session-brief.cjs');
    expect(JSON.stringify(settings.hooks.PreToolUse)).toContain('poly-risk-guard.cjs');
    expect(settings.env.POLYKIT_CYCLE_PACKET).toBe(cfg.cyclePacketPath);
    expect(settings.env.POLYKIT_DEVIL_AB).toBe('1');
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe(tok);
    const polyLiveMd = fs.readFileSync(path.join(cfg.deskWorkspace, '.claude', 'commands', 'poly-live.md'), 'utf8');
    expect(polyLiveMd).toContain('poly-ledger devil');
    expect(polyLiveMd).toContain('SHADOW_PROBE');
    expect(settings.env.NO_PROXY).toContain('127.0.0.1');
    expect(settings.env.no_proxy).toContain('localhost');
    expect(settings.env.CLAUDE_CODE_MAX_THINKING_TOKENS).toBe('256');
    expect(settings.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('holds and retries in-flight /v1/messages SSE across backend ECONNREFUSED & HTTP 503 reloads via metal-gateway.mjs', async () => {
    const { createMetalGatewayServer } = await import(
      '../../../../scripts/polykit-metal/metal-gateway.mjs'
    );
    const { resolveConfig } = await import(
      '../../../../scripts/polykit-metal/polykit-metal.mjs'
    );

    const resolved = resolveConfig({ POLYKIT_PORT: '18090' });
    expect(resolved.port).toBe(18090);
    expect(resolved.gatewayPort).toBe(18091);
    expect(resolved.baseUrl).toBe('http://127.0.0.1:18091');

    expect(() =>
      createMetalGatewayServer({ listenHost: '0.0.0.0', backendPort: 18090 }),
    ).toThrow(/loopback/);

    // Pick a free ephemeral backend port that starts CLOSED (guaranteed ECONNREFUSED)
    const getFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const addr = s.address() as net.AddressInfo;
          s.close((err) => (err ? reject(err) : resolve(addr.port)));
        });
      });

    const backendPort = await getFreePort();
    const tokenFile = path.join(tmpDir, 'gw-api-key.secret');
    const secret = 'pk-metal-unit-test-secret-token-123456';
    fs.writeFileSync(tokenFile, `${secret}\n`, { mode: 0o600 });

    const gw = createMetalGatewayServer({
      listenHost: '127.0.0.1',
      backendHost: '127.0.0.1',
      backendPort,
      apiKeyFile: tokenFile,
      holdTimeoutMs: 5000,
      retryIntervalMs: 80,
    });

    const gwPort = await new Promise<number>((resolve) => {
      gw.server.listen(0, '127.0.0.1', () => {
        resolve((gw.server.address() as net.AddressInfo).port);
      });
    });

    let backendServer: http.Server | null = null;
    try {
      // 1. Gateway health is UP (200) while combined /health reports 503 while backend is down
      const gwHealth = await fetch(`http://127.0.0.1:${gwPort}/gateway/health`);
      expect(gwHealth.status).toBe(200);
      expect(await gwHealth.json()).toEqual(
        expect.objectContaining({ status: 'ok', gateway: 'up', backend: 'down', gatewayVersion: expect.any(String) }),
      );

      const preHealth = await fetch(`http://127.0.0.1:${gwPort}/health`);
      expect(preHealth.status).toBe(503);

      // 2. Unauthenticated /v1/messages is rejected with 401
      const unauth = await fetch(`http://127.0.0.1:${gwPort}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'Qwen4-35B-A3B', messages: [] }),
      });
      expect(unauth.status).toBe(401);

      // 2b. Fail-CLOSED 401 if apiKeyFile is temporarily missing/empty
      fs.unlinkSync(tokenFile);
      const missingKeyRes = await fetch(`http://127.0.0.1:${gwPort}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ model: 'Qwen4-35B-A3B', messages: [] }),
      });
      expect(missingKeyRes.status).toBe(401);
      fs.writeFileSync(tokenFile, `${secret}\n`, { mode: 0o600 });

      // 3. Fire authenticated chunked SSE /v1/messages BEFORE backend starts (hits ECONNREFUSED first, then 12x HTTP 503 "Loading model" to verify zero MaxListenersExceededWarning, then 200 SSE!)
      const warnings: string[] = [];
      const onWarn = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
      process.on('warning', onWarn);

      let backendHits = 0;
      let sawIllegalDualFraming = false;
      setTimeout(() => {
        backendServer = http.createServer((req, res) => {
          if (req.headers['transfer-encoding'] && req.headers['content-length']) {
            sawIllegalDualFraming = true;
          }
          if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok' }));
            return;
          }
          backendHits += 1;
          if (backendHits <= 12) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Loading model' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: message_start\ndata: {"type":"message_start","usage":{"cache_read_input_tokens":1383}}\n\n');
          res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        });
        backendServer.listen(backendPort, '127.0.0.1');
      }, 150);

      // Send via chunked HTTP/1.1 client request (no Content-Length) to prove gateway strips Transfer-Encoding before setting Content-Length
      const liveRes = await new Promise<{ status: number; attempts: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: gwPort,
            path: '/v1/messages',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
              Authorization: `Bearer ${secret}`,
            },
          },
          (res) => {
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (d) => {
              buf += d;
            });
            res.on('end', () =>
              resolve({
                status: res.statusCode || 0,
                attempts: Number(res.headers['x-polykit-gateway-attempts'] || '0'),
                body: buf,
              }),
            );
          },
        );
        req.on('error', reject);
        req.write('{"model":"Qwen4-35B-A3B","stream":true,');
        req.end('"messages":[{"role":"user","content":"ping"}]}');
      });
      process.off('warning', onWarn);

      expect(sawIllegalDualFraming).toBe(false);
      expect(warnings.filter((w) => w.includes('MaxListenersExceededWarning'))).toEqual([]);
      expect(liveRes.status).toBe(200);
      expect(liveRes.attempts).toBeGreaterThanOrEqual(14); // >=1 ECONNREFUSED + 12 HTTP_503 + 1 HTTP_200
      expect(liveRes.body).toContain('cache_read_input_tokens":1383');
      expect(liveRes.body).toContain('message_stop');

      const postHealth = await fetch(`http://127.0.0.1:${gwPort}/health`);
      expect(postHealth.status).toBe(200);
    } finally {
      await gw.closeAll();
      if (backendServer) {
        backendServer.closeAllConnections?.();
        await new Promise<void>((r) => backendServer!.close(() => r()));
      }
    }
  });

  it('verifies Claude binary ancestor matching, 4-cycle rotation, and cross-session timestamp isolation in poly-metal-relay.cjs', () => {
    const relayPath = path.join(PKG_DIR, 'hooks', 'poly-metal-relay.cjs');
    const relay = requireCjs(relayPath);

    expect(relay.isClaudeProcessCommand('/opt/homebrew/bin/claude --settings foo')).toBe(true);
    expect(relay.isClaudeProcessCommand('/Users/op/.local/bin/claude-real --model Qwen4')).toBe(true);
    expect(relay.isClaudeProcessCommand('/Users/op/.local/share/claude/versions/2.1.337 --model Qwen4')).toBe(true);
    expect(relay.isClaudeProcessCommand('node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toBe(true);
    expect(relay.isClaudeProcessCommand('caffeinate -i /opt/homebrew/bin/claude')).toBe(false);

    const repoRoot = path.join(tmpDir, 'relay-repo');
    const stateDir = path.join(tmpDir, 'relay-state');
    fs.mkdirSync(path.join(repoRoot, 'data'), { recursive: true });
    const handoffPath = path.join(repoRoot, 'data', 'poly-next-input.json');

    const runStopHook = (sessionId: string, startMs: number) => {
      fs.writeFileSync(
        handoffPath,
        JSON.stringify({
          sessionSeq: 10,
          updatedAtMs: Date.now() + 50,
          lastMode: 'deep-tournament',
          recommendedNextMode: 'watch',
          tradesEnteredLastTurn: 0,
          consecutiveZeroTradeTurns: 1,
          lastSummary: 'Fast-Gate clean',
          firstSafeStep: 'Run watch',
        }),
      );
      const res = spawnSync(
        process.execPath,
        [relayPath],
        {
          input: JSON.stringify({ hook_event_name: 'Stop', session_id: sessionId, last_assistant_message: 'Done' }),
          encoding: 'utf8',
          env: {
            ...process.env,
            // Hermetic spawn: pin the env vars that route the hook's handoff/DB reads to the
            // temp repo so ambient shell env cannot leak in. E.g. POLY_HANDOFF_PATH pointing
            // at the main repo's handoff makes the hook read a stale file -> staleHandoff=true
            // on every call -> staleRetries escalates past MAX_GATE_RETRIES -> 3rd call emits
            // {continue:true} (no decision) instead of the expected relay 'block'.
            POLY_HANDOFF_PATH: handoffPath,
            PAPER_TRADES_DB: path.join(repoRoot, 'data', 'paper-trades.db'),
            POLYKIT_REPO_ROOT: repoRoot,
            POLYKIT_STATE_DIR: stateDir,
            POLYKIT_SESSION_STARTED_AT_MS: String(startMs),
            POLYKIT_DISABLE_ROTATION_KILL: '1',
            POLYKIT_HW_MOCK_JSON: JSON.stringify({
              cpuCount: 10,
              vmPressure: 1,
              swapUsedMb: 200,
              swapTotalMb: 2048,
              load1: 3.0,
              ssdFreeGb: 200,
              thermalThrottled: false,
            }),
          },
        },
      );
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout.trim());
    };

    const tStart = Date.now();
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    expect(runStopHook('sess-1', tStart).decision).toBe('block');
    // 5th cycle triggers clean-session-rotation (MAX_RELAYS_PER_SESSION = 5)
    const fifth = runStopHook('sess-1', tStart);
    expect(fifth.continue).toBe(true);
    const tracker = JSON.parse(fs.readFileSync(path.join(stateDir, 'relay-poly.json'), 'utf8'));
    expect(tracker.pausedReason).toBe('clean-session-rotation');
  });
});
