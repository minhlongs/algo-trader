import os from 'node:os';
import { execFileSync } from 'node:child_process';

function sysctlString(key) {
  try {
    return execFileSync('sysctl', ['-n', key], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function detectFreeDiskGb(targetDir) {
  try {
    const out = execFileSync('df', ['-Pk', targetDir || os.homedir()], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const lines = out.split('\n');
    if (lines.length >= 2) {
      const availKb = Number(lines[1].trim().split(/\s+/)[3]);
      if (Number.isFinite(availKb) && availKb > 0) {
        return Number((availKb / (1024 * 1024)).toFixed(1));
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

export function detectAppleHardware(targetDir = os.homedir()) {
  const platform = os.platform();
  const arch = os.arch();
  const totalRamBytes = os.totalmem();
  const totalRamGb = Math.round(totalRamBytes / 1073741824);
  const cpuTotal = Math.max(1, os.cpus().length || 8);
  const chipBrand =
    (platform === 'darwin' && sysctlString('machdep.cpu.brand_string')) ||
    os.cpus()[0]?.model ||
    'Unknown CPU';
  const pCoresRaw = platform === 'darwin' ? Number(sysctlString('hw.perflevel0.logicalcpu')) : NaN;
  const eCoresRaw = platform === 'darwin' ? Number(sysctlString('hw.perflevel1.logicalcpu')) : NaN;
  const pCores = Number.isFinite(pCoresRaw) && pCoresRaw > 0 ? pCoresRaw : Math.max(4, cpuTotal - 2);
  const eCores = Number.isFinite(eCoresRaw) && eCoresRaw >= 0 ? eCoresRaw : Math.max(0, cpuTotal - pCores);
  const wiredLimitMb = platform === 'darwin' ? Number(sysctlString('iogpu.wired_limit_mb')) || 0 : 0;
  const freeDiskGb = detectFreeDiskGb(targetDir);

  return {
    platform,
    arch,
    isAppleSilicon: platform === 'darwin' && arch === 'arm64',
    chipBrand,
    totalRamGb,
    cpuTotal,
    pCores,
    eCores,
    wiredLimitMb,
    freeDiskGb,
  };
}

export function computeMetalServerPlan(hw, opts = {}) {
  const host = opts.host || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(
      `Security policy violation: local Metal LLM server must bind strictly to loopback (127.0.0.1), refused host="${host}".`,
    );
  }
  const port = Number(opts.port) || 8090;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid port "${opts.port}": expected integer in [1024, 65535].`);
  }

  const thermalProfile = String(opts.thermalProfile || process.env.POLYKIT_THERMAL_PROFILE || 'cool-fast').toLowerCase();
  const isMaxThermal = thermalProfile === 'max';
  const pCores = Math.max(4, Number(hw?.pCores) || 8);
  const ramGb = Number(hw?.totalRamGb) || 0;
  const wiredLimitMb = Number(hw?.wiredLimitMb) || 0;
  const threads = isMaxThermal ? Math.max(4, Math.min(12, pCores - 2)) : Math.max(4, Math.min(4, pCores - 2));
  const threadsBatch = isMaxThermal ? Math.max(6, Math.min(16, pCores)) : Math.max(4, Math.min(6, pCores));

  if (!hw?.isAppleSilicon) {
    return {
      supportedLocal35B: false,
      tier: 'unsupported-arch',
      reason: `Requires macOS Apple Silicon (darwin/arm64), detected ${hw?.platform}/${hw?.arch}.`,
      host,
      port,
      args: [],
    };
  }

  if (ramGb < 36) {
    return {
      supportedLocal35B: false,
      tier: 'insufficient-ram-for-35b',
      reason: `Qwen4-35B-A3B UD-IQ4_XS (30 GB) requires >= 36 GB Unified Memory for zero-thrash Metal execution (detected ${ramGb} GB). Set POLYKIT_REMOTE_URL to point this machine at an M1/M2/M3/M4 Max or Colab L4 host.`,
      host,
      port,
      args: [],
    };
  }

  // Require >= 60 GB RAM (64/96/128 GB Max & Ultra) — or explicit >= 42 GB wired limit on 48 GB Macs —
  // before disabling mmap (--load-mode none), so default 48 GB Macs (~36 GB wired limit) never hit swap.
  const isFullResident = ramGb >= 60 || (ramGb >= 48 && wiredLimitMb >= 43008);
  const tier = isFullResident ? 'max-resident-64gb+' : 'pro-max-mmap-36-48gb';
  const loadMode = isFullResident ? 'none' : 'mmap';
  const ctxSize = isFullResident && isMaxThermal ? 65536 : 32768;
  // 2 unified slots prevent Claude Code's small background title/topic call from evicting Slot 0's sticky KV cache
  const parallel = 2;
  const batchSize = isFullResident ? 2048 : 1024;
  const ubatchSize = isMaxThermal ? (isFullResident ? 2048 : 1024) : 512;
  const kvType = isFullResident ? 'q8_0' : 'q4_0';

  const args = [
    'serve',
    '--model',
    String(opts.modelPath || ''),
    '--host',
    host,
    '--port',
    String(port),
    '--ctx-size',
    String(ctxSize),
    '--parallel',
    String(parallel),
    '--kv-unified',
    '--kv-unified-per-slot',
    String(ctxSize),
    '--no-cache-idle-slots',
    '--cache-ram',
    '0',
    '--temp',
    '0.6',
    '--top-p',
    '0.95',
    '--top-k',
    '20',
    '--presence-penalty',
    '0.0',
    '-ngl',
    '99',
    '--load-mode',
    loadMode,
    '--threads',
    String(threads),
    '--threads-batch',
    String(threadsBatch),
    '--alias',
    'Qwen4-35B-A3B',
    '--jinja',
    '--fit',
    'off',
    '--batch-size',
    String(batchSize),
    '--ubatch-size',
    String(ubatchSize),
    '--flash-attn',
    'on',
    '--cache-type-k',
    kvType,
    '--cache-type-v',
    kvType,
    '--spec-type',
    'draft-mtp',
    '--spec-draft-n-max',
    '3',
    '--spec-draft-p-min',
    '0.50',
    '--cache-type-k-draft',
    kvType,
    '--cache-type-v-draft',
    kvType,
    '--no-reasoning-preserve',
    '--metrics',
  ];

  if (opts.apiKeyFile) {
    args.push('--api-key-file', String(opts.apiKeyFile));
  }
  if (opts.jinjaPath) {
    args.push('--chat-template-file', String(opts.jinjaPath));
  }

  return {
    supportedLocal35B: true,
    tier,
    loadMode,
    ctxSize,
    parallel,
    batchSize,
    ubatchSize,
    kvType,
    threads,
    threadsBatch,
    host,
    port,
    args,
  };
}
