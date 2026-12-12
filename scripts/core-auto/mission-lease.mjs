import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_LEASE_TTL_MS = 35 * 60 * 1000;
const LOCK_STALE_MS = 30 * 1000;
const LOCK_WAIT_MS = 3_000;

function safeUsername() {
  try {
    return (os.userInfo().username || 'op').replace(/[^a-zA-Z0-9._-]/g, '_');
  } catch {
    return 'op';
  }
}

export function resolveLeaseRootDir(env = process.env) {
  if (env.QWEN_CODE_LEASE_DIR) return path.resolve(env.QWEN_CODE_LEASE_DIR);
  return path.join(os.tmpdir(), `qwen-code-${safeUsername()}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, Math.max(1, ms));
}

function withDirLock(lockDir, fn, nowMs = Date.now()) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        if (nowMs - st.mtimeMs > LOCK_STALE_MS || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(25);
    }
  }
  if (!acquired) throw new Error(`Timed out waiting for mission lease lock: ${lockDir}`);
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

function normalizeFiles(mission) {
  const out = new Set();
  for (const f of Array.isArray(mission?.targetFiles) ? mission.targetFiles : []) {
    const clean = String(f || '').trim().replace(/^\.\//, '');
    if (clean) out.add(clean);
  }
  if (mission?.testFile) {
    const clean = String(mission.testFile).trim().replace(/^\.\//, '');
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

function readLeasesUnlocked(leasesPath, nowMs) {
  try {
    if (!fs.existsSync(leasesPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(leasesPath, 'utf8'));
    const list = Array.isArray(parsed?.leases) ? parsed.leases : [];
    return list.filter((l) => {
      if (!l || typeof l !== 'object') return false;
      if (Number(l.expiresAtMs || 0) <= nowMs) return false;
      if (l.pid && !isPidAlive(Number(l.pid))) return false;
      return true;
    });
  } catch {
    return [];
  }
}

function writeLeasesAtomic(leasesPath, leases) {
  const tmpPath = `${leasesPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify({ updatedAtMs: Date.now(), leases }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, leasesPath);
}

export function readActiveLeases({ leaseRootDir = resolveLeaseRootDir(), nowMs = Date.now() } = {}) {
  const leasesPath = path.join(leaseRootDir, 'mission-leases.json');
  return readLeasesUnlocked(leasesPath, nowMs);
}

/**
 * Atomically select and lease the highest-priority mission whose ID and targetFiles/testFile
 * are 100% disjoint from all live peer slots.
 */
export function claimMissionForSlot({
  leaseRootDir = resolveLeaseRootDir(),
  slot = 1,
  pid = process.pid,
  candidates = [],
  ttlMs = DEFAULT_LEASE_TTL_MS,
  nowMs = Date.now(),
  persist = true,
} = {}) {
  const slotNum = Math.max(1, Number(slot) || 1);
  const lockDir = path.join(leaseRootDir, 'mission-leases.lock');
  const leasesPath = path.join(leaseRootDir, 'mission-leases.json');

  return withDirLock(
    lockDir,
    () => {
      const live = readLeasesUnlocked(leasesPath, nowMs);
      const peerLeases = live.filter((l) => Number(l.slot) !== slotNum);
      const peerIds = new Set(peerLeases.map((l) => String(l.missionId || '')));
      const peerFiles = new Set();
      for (const l of peerLeases) {
        for (const f of Array.isArray(l.files) ? l.files : []) peerFiles.add(String(f));
      }

      const eligible = [];
      for (const c of candidates) {
        if (!c || !c.id) continue;
        if (peerIds.has(c.id)) continue;
        const files = normalizeFiles(c);
        if (files.some((f) => peerFiles.has(f))) continue;
        eligible.push({ mission: c, files });
      }

      // Preserve priority order; soft tie-breaker for equal weight so Slot 2 naturally picks distinct lanes
      eligible.sort((a, b) => {
        const wDiff = Number(b.mission.weight || 0) - Number(a.mission.weight || 0);
        if (wDiff !== 0) return wDiff;
        if (slotNum >= 2) {
          const pref = (id) =>
            /^(PM-LIVE-MULTI-ASSET|PM-LIVE-DEVIL-AB|EVERGREEN-)/.test(String(id)) ? 1 : 0;
          return pref(b.mission.id) - pref(a.mission.id);
        }
        return 0;
      });

      const chosen = eligible[0] || null;
      if (persist) {
        const nextLeases = [...peerLeases];
        if (chosen) {
          nextLeases.push({
            slot: slotNum,
            pid,
            missionId: chosen.mission.id,
            files: chosen.files,
            claimedAtMs: nowMs,
            expiresAtMs: nowMs + ttlMs,
          });
        }
        writeLeasesAtomic(leasesPath, nextLeases);
      }

      return {
        mission: chosen ? chosen.mission : null,
        eligibleCount: eligible.length,
        conflictWithPeer: candidates.length > 0 && !chosen,
        peerLeases,
      };
    },
    nowMs,
  );
}

export function releaseSlotLease({ leaseRootDir = resolveLeaseRootDir(), slot = 1, nowMs = Date.now() } = {}) {
  const slotNum = Math.max(1, Number(slot) || 1);
  const lockDir = path.join(leaseRootDir, 'mission-leases.lock');
  const leasesPath = path.join(leaseRootDir, 'mission-leases.json');
  return withDirLock(
    lockDir,
    () => {
      const live = readLeasesUnlocked(leasesPath, nowMs);
      const next = live.filter((l) => Number(l.slot) !== slotNum);
      writeLeasesAtomic(leasesPath, next);
      return next.length;
    },
    nowMs,
  );
}
