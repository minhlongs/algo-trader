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
  const isFullResidentPre = ramGb >= 60 || (ramGb >= 48 && wiredLimitMb >= 43008);
  const threads = isMaxThermal
    ? Math.max(4, Math.min(12, pCores - 2))
    : isFullResidentPre
      ? Math.max(4, Math.min(8, pCores))
      : 4;
  const threadsBatch = isMaxThermal
    ? Math.max(6, Math.min(16, pCores))
    : isFullResidentPre
      ? Math.max(6, Math.min(8, pCores))
      : Math.max(4, Math.min(6, pCores));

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

  if (ramGb < 24) {
    return {
      supportedLocal35B: false,
      tier: 'insufficient-ram-for-35b',
      reason: `Local Qwen4-35B-A3B requires >= 24 GB Unified Memory (UD-IQ3_XXS ~18 GB for 24–47 GB; UD-IQ4_XS ~30 GB for 48+ GB; detected ${ramGb} GB). Set POLYKIT_REMOTE_URL to connect to an M1/M2/M3/M4 Max or Colab L4 host.`,
      host,
      port,
      args: [],
    };
  }

  const isFullResident = ramGb >= 60 || (ramGb >= 48 && wiredLimitMb >= 43008);
  const supportsIq4 = ramGb >= 48;
  const rawOverrideQuant = String(opts.modelQuant || process.env.POLYKIT_MODEL_QUANT || '').trim();
  const safeOverrideQuant = /^[A-Za-z0-9_.-]{3,32}$/.test(rawOverrideQuant) ? rawOverrideQuant : '';
  const recommendedQuant = safeOverrideQuant || (supportsIq4 ? 'UD-IQ4_XS' : 'UD-IQ3_XXS');
  const recommendedModelGb = supportsIq4 ? 30 : 18;
  const minDiskGb = supportsIq4 ? 35 : 22;
  const tier = isFullResident
    ? 'max-resident-64gb+'
    : supportsIq4
      ? 'pro-max-mmap-48gb'
      : 'pro-max-iq3-24-36gb';
  // Zero-copy mmap on all Apple Silicon tiers avoids anonymous heap swap bloat on 64 GB Macs.
  const loadMode = 'mmap';
  // Total unified KV pool gives Slot 0 full per-slot ceiling + dedicated headroom for background/title calls.
  // IMPORTANT (empirical Metal benchmark 2026-12-12): On ALL Apple Silicon tiers (24GB-64GB+), ALWAYS keep
  // symmetric K=q8_0 / V=q8_0! Asymmetric K=q8_0 / V=q4_0 triggers a 2.4x slower Metal FlashAttention fallback
  // (100 tok/s PP, 18-24 tok/s TG -> 180s 504 timeouts). Reduce ctxSize on 24GB instead of asymmetric KV.
  const isLowRam24 = ramGb < 32;
  const perSlotCtxSize = isFullResident ? 65536 : isLowRam24 ? 24576 : 32768;
  const ctxSize = isFullResident ? 73728 : isLowRam24 ? 32768 : 49152;
  const parallel = 2;
  const batchSize = isFullResident ? 2048 : 1024;
  // On 64GB+ unified-memory Macs (M1/M2/M3/M4 Max/Ultra), keep ubatch=2048 so Metal prefill stays >600 tok/s
  const ubatchSize = isFullResident ? 2048 : (isMaxThermal ? 1024 : 512);
  const kvTypeK = 'q8_0';
  const kvTypeV = 'q8_0';
  const fitMode = isFullResident ? 'off' : 'on';
  // On 64GB+ unified-memory Macs (ramGb >= 60), allocate a 4 GiB RAM prompt cache + KV checkpoints
  // so session rotations and devil subagent calls never trigger 7-8s 3,500-token prefill stalls
  // (keep 0 on tuned 48GB Macs to prevent macOS swap pressure), and lift MTP speculative draft cap
  // from 5 -> 8 on full-resident tiers (live acceptance 72-78.5%, mean len 4.7-4.8/5.0).
  const isRam64Plus = ramGb >= 60;
  const cacheRamMb = isRam64Plus ? 4096 : 0;
  const specDraftNMax = isFullResident ? 8 : 5;
  const specDraftPMin = isFullResident ? '0.35' : '0.40';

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
    String(perSlotCtxSize),
    // Match llama.cpp default (0.10) so rotated sessions & Stop-hook relays reuse the warm prefix slot instead of LRU-evicting.
    '--slot-prompt-similarity',
    '0.1',
    '--no-cache-idle-slots',
    '--cache-ram',
    String(cacheRamMb),
    ...(isRam64Plus ? ['--ctx-checkpoints', '16', '--checkpoint-min-step', '2048'] : []),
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
    fitMode,
    '--batch-size',
    String(batchSize),
    '--ubatch-size',
    String(ubatchSize),
    '--flash-attn',
    'on',
    '--cache-type-k',
    kvTypeK,
    '--cache-type-v',
    kvTypeV,
    '--spec-type',
    'draft-mtp',
    '--spec-draft-n-max',
    String(specDraftNMax),
    '--spec-draft-p-min',
    specDraftPMin,
    '--cache-type-k-draft',
    kvTypeK,
    '--cache-type-v-draft',
    kvTypeV,
    '--reasoning-budget',
    '256',
    // Keep bounded (<=256-tok) <think> blocks across user turns so qwen4_claude_code.jinja does not rewrite
    // prior assistant turns on Stop-hook relays and shatter the Metal KV cache prefix.
    '--reasoning-preserve',
    '--no-webui',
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
    recommendedQuant,
    recommendedModelGb,
    minDiskGb,
    loadMode,
    ctxSize,
    perSlotCtxSize,
    parallel,
    batchSize,
    ubatchSize,
    kvType: kvTypeK,
    kvTypeK,
    kvTypeV,
    fitMode,
    threads,
    threadsBatch,
    host,
    port,
    args,
  };
}
