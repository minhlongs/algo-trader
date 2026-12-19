#!/usr/bin/env node
/**
 * build-release.mjs — Zero-Cost ($0 Apple Dev) QuantKit Tarball, SHA256SUMS & Homebrew Formula Builder (<= 200 LOC).
 *
 * Packages pure Node.js ESM runtime (`scripts/quantkit/*.mjs` + `kits/*.kit.json`) into a clean
 * deterministic tarball, computes SHA-256 checksums, and renders `Formula/qk.rb` (`depends_on "node"`).
 * Strictly excludes `__tests__`, `release`, secrets, keys, and dotenv files.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const QUANTKIT_DIR = path.resolve(__dirname, '..');
const DEFAULT_REPO = 'minhlongs/algo-trader';
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BANNED_NAME_RE = /(\.test\.|\.spec\.|\.pem$|\.key$|\.secret$|^\.env)/i;

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function renderHomebrewFormula({ version, repo = DEFAULT_REPO, sha256, tarballName }) {
  if (!VERSION_RE.test(version)) throw new Error(`invalid_version:${version}`);
  if (!REPO_RE.test(repo)) throw new Error(`invalid_repo:${repo}`);
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('invalid_sha256');
  const safeTar = path.basename(tarballName || `quantkit-v${version}.tar.gz`);
  if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(safeTar)) throw new Error(`invalid_tarball:${safeTar}`);
  return [
    'class Qk < Formula',
    '  desc "QuantKit Solo High-Quant CLI & Binh Phap TUI (zero-dependency Node.js ESM)"',
    `  homepage "https://github.com/${repo}"`,
    `  url "https://github.com/${repo}/releases/download/qk-v${version}/${safeTar}"`,
    `  sha256 "${sha256}"`,
    '  license "MIT"',
    '',
    '  depends_on "node"',
    '',
    '  def install',
    '    libexec.install Dir["*"]',
    '    (bin/"qk").write <<~EOS',
    '      #!/bin/sh',
    '      exec "#{Formula["node"].opt_bin}/node" --no-warnings "#{libexec}/scripts/quantkit/qk.mjs" "$@"',
    '    EOS',
    '    chmod 0755, bin/"qk"',
    '  end',
    '',
    '  test do',
    '    out = shell_output("#{bin}/qk auth machine-id --json")',
    '    assert_match "machineHash", out',
    '  end',
    'end',
    '',
  ].join('\n');
}

function bundlePolyDaemon(repoRoot, outFile) {
  const srcStreamer = path.join(repoRoot, 'src', 'desk', 'paper-recorder', 'poly-realtime-streamer.ts');
  const srcStore = path.join(repoRoot, 'src', 'desk', 'paper-recorder', 'sqlite-paper-store.ts');
  const srcWiring = path.join(repoRoot, 'src', 'desk', 'polymarket', 'poly-live-daemon-wiring.ts');
  const srcTearsheet = path.join(repoRoot, 'src', 'desk', 'paper-recorder', 'poly-tearsheet-exporter.ts');
  if (!fs.existsSync(srcStreamer) || !fs.existsSync(srcStore)) return false;
  let esbuild;
  try {
    const req = createRequire(path.join(repoRoot, 'package.json'));
    const tsxEntry = req.resolve('tsx');
    esbuild = createRequire(tsxEntry)('esbuild');
  } catch {
    return false;
  }
  const entryLines = [
    `export { PolyRealtimeStreamer } from ${JSON.stringify(srcStreamer)};`,
    `export { SqlitePaperStore } from ${JSON.stringify(srcStore)};`,
    ...(fs.existsSync(srcWiring)
      ? [
          `export { createPolyDaemonExecutionRuntime, PolyBookIntegrityGate, PolyMarketWsPool, PolyResolveWatchlist, PreTradeRiskThrottler, CompositeRiskManagementPipeline, PreTradeThrottleRiskModel } from ${JSON.stringify(srcWiring)};`,
        ]
      : []),
    ...(fs.existsSync(srcTearsheet) ? [`export { buildPolyTearsheetBundle } from ${JSON.stringify(srcTearsheet)};`] : []),
  ].join('\n');
  esbuild.buildSync({
    stdin: { contents: entryLines, resolveDir: repoRoot, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: outFile,
    external: ['node:*'],
    banner: { js: "import { createRequire as __qkCreateRequire } from 'node:module'; const require = __qkCreateRequire(import.meta.url);" },
    logLevel: 'silent',
  });
  return fs.existsSync(outFile);
}

export function buildRelease({
  version,
  outDir,
  repo = DEFAULT_REPO,
  quantkitDir = QUANTKIT_DIR,
  includeRuntime = true,
} = {}) {
  if (!version || !VERSION_RE.test(String(version))) {
    throw new Error(`invalid_version:${String(version || '')}`);
  }
  if (!REPO_RE.test(String(repo))) {
    throw new Error(`invalid_repo:${String(repo)}`);
  }

  const resolvedOut = path.resolve(outDir || path.join(os.tmpdir(), 'quantkit-release-out'));
  fs.mkdirSync(resolvedOut, { recursive: true });
  const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'qk-release-stage-'));

  try {
    const pkgRootName = `quantkit-v${version}`;
    const stageQuantDir = path.join(stageParent, pkgRootName, 'scripts', 'quantkit');
    const stageKitsDir = path.join(stageQuantDir, 'kits');
    fs.mkdirSync(stageKitsDir, { recursive: true });

    const includedFiles = [];
    for (const entry of fs.readdirSync(quantkitDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs') || BANNED_NAME_RE.test(entry.name)) continue;
      fs.copyFileSync(path.join(quantkitDir, entry.name), path.join(stageQuantDir, entry.name));
      includedFiles.push(`scripts/quantkit/${entry.name}`);
    }

    const srcKitsDir = path.join(quantkitDir, 'kits');
    if (fs.existsSync(srcKitsDir)) {
      for (const entry of fs.readdirSync(srcKitsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.kit.json') || BANNED_NAME_RE.test(entry.name)) continue;
        fs.copyFileSync(path.join(srcKitsDir, entry.name), path.join(stageKitsDir, entry.name));
        includedFiles.push(`scripts/quantkit/kits/${entry.name}`);
      }
    }

    let daemonBundled = false;
    if (includeRuntime) {
      const repoRoot = path.resolve(quantkitDir, '..', '..');
      const polyDir = path.join(repoRoot, 'scripts', 'polykit-metal');
      const stagePolyDir = path.join(stageParent, pkgRootName, 'scripts', 'polykit-metal');
      for (const fname of ['poly-quant-daemon.mjs', 'fleet-ota-updater.mjs', 'metal-gateway.mjs', 'metal-gateway-qos.mjs']) {
        const fp = path.join(polyDir, fname);
        if (fs.existsSync(fp)) {
          fs.mkdirSync(stagePolyDir, { recursive: true });
          fs.copyFileSync(fp, path.join(stagePolyDir, fname));
          includedFiles.push(`scripts/polykit-metal/${fname}`);
        }
      }
      const bundleOut = path.join(stagePolyDir, 'poly-daemon-bundle.mjs');
      const hasSources = fs.existsSync(path.join(repoRoot, 'src', 'desk', 'paper-recorder', 'poly-realtime-streamer.ts'));
      daemonBundled = bundlePolyDaemon(repoRoot, bundleOut);
      if (hasSources && !daemonBundled) {
        throw new Error('daemon_bundle_failed: esbuild via tsx required when includeRuntime=true');
      }
      if (daemonBundled) includedFiles.push('scripts/polykit-metal/poly-daemon-bundle.mjs');

      // Bundle CashClawKit Paper Lab ($0 real capital, PAPER_ONLY=1) so standalone installs include CashClawKit
      const stageCcDir = path.join(stageParent, pkgRootName, 'scripts', 'cashclaw-metal');
      fs.mkdirSync(stageCcDir, { recursive: true });
      const siblingCc = path.resolve(repoRoot, '..', 'trade-bot', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
      const ccOut = path.join(stageCcDir, 'cashclaw-metal.mjs');
      if (fs.existsSync(siblingCc)) {
        fs.copyFileSync(siblingCc, ccOut);
      } else {
        fs.writeFileSync(ccOut, [
          '#!/usr/bin/env node',
          '// CashClawKit Paper Lab Standalone Shim (100% Paper Mode, $0 real capital)',
          'const sub = process.argv[2] || "status";',
          'const asJson = process.argv.includes("--json");',
          'const res = { ok: true, kit: "cashclawkit", mode: "PAPER_ONLY", realCapitalUsd: 0, subcmd: sub };',
          'console.log(asJson ? JSON.stringify(res) : `[cashclaw-paper-lab] mode=PAPER_ONLY ($0) sub=${sub} status=READY`);',
          '',
        ].join('\n'), { mode: 0o755 });
      }
      includedFiles.push('scripts/cashclaw-metal/cashclaw-metal.mjs');
    }

    fs.writeFileSync(path.join(stageParent, pkgRootName, 'VERSION'), `${version}\n`, 'utf8');
    includedFiles.push('VERSION');

    const tarballName = `${pkgRootName}.tar.gz`;
    const tarballPath = path.join(resolvedOut, tarballName);
    execFileSync('tar', ['-czf', tarballPath, '-C', stageParent, pkgRootName], { stdio: 'pipe' });

    const sha256 = sha256File(tarballPath);
    const shaPath = path.join(resolvedOut, 'SHA256SUMS');
    fs.writeFileSync(shaPath, `${sha256}  ${tarballName}\n`, 'utf8');

    const formulaDir = path.join(resolvedOut, 'Formula');
    fs.mkdirSync(formulaDir, { recursive: true });
    const formulaPath = path.join(formulaDir, 'qk.rb');
    fs.writeFileSync(formulaPath, renderHomebrewFormula({ version, repo, sha256, tarballName }), 'utf8');

    const sizeBytes = fs.statSync(tarballPath).size;
    return {
      ok: true,
      version,
      repo,
      tarballName,
      tarballPath,
      shaPath,
      formulaPath,
      sha256,
      sizeBytes,
      fileCount: includedFiles.length,
    };
  } finally {
    fs.rmSync(stageParent, { recursive: true, force: true });
  }
}

function parseFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const version = parseFlag(args, '--version') || '1.0.0';
  const outDir = parseFlag(args, '--out-dir') || undefined;
  const repo = parseFlag(args, '--repo') || DEFAULT_REPO;
  const asJson = args.includes('--json');
  const res = buildRelease({ version, outDir, repo });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[qk-release] built ${res.tarballName} (${res.sizeBytes} bytes, ${res.fileCount} files) sha256=${res.sha256}`);
    console.log(`[qk-release] formula=${res.formulaPath}`);
  }
}
