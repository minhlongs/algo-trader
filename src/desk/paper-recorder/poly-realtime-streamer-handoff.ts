/**
 * Cross-session handoff contract for the PolyKit real-time streamer family:
 * the default handoff path, defensive reader (prunes expired skipMarket
 * cooldowns) and writer (sessionSeq bump, watch->deep-tournament escalation,
 * merged skip TTLs, trimmed watch positions). Extracted verbatim from
 * poly-realtime-streamer.ts (EVERGREEN-MOD-POLY-REALTIME-STREAMER).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cappedSkipExpiryMs,
  resolveSkipReliefActive,
  resolveStarvationMode,
  STARVATION_SKIP_CAP_MINUTES,
} from './poly-realtime-streamer-starvation';
import type {
  PolyRunMode,
  PolySessionHandoff,
  PolySkipEntry,
  WritePolyHandoffInput,
} from './poly-realtime-streamer-watch-types';

export const DEFAULT_POLY_HANDOFF_PATH =
  process.env['POLY_HANDOFF_PATH'] || path.resolve(process.cwd(), 'data/poly-next-input.json');

/**
 * PM-LIVE-LINTER (wave 91): raw (uncapped, unpruned) skipMarkets map from the
 * handoff file, used by the writer so carried-forward entries keep their full
 * on-disk TTL. Returns `{}` when the file is missing or unreadable.
 */
function readRawSkipMarkets(filePath: string): Record<string, PolySkipEntry> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PolySessionHandoff>;
    const raw = parsed.skipMarkets ?? {};
    const out: Record<string, PolySkipEntry> = {};
    for (const [cid, entry] of Object.entries(raw)) {
      if (!entry || typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)) {
        continue;
      }
      out[cid] = { ...entry };
    }
    return out;
  } catch {
    return {};
  }
}

/** Read live cross-session PolyKit handoff contract, pruning expired skipMarket cooldowns. */
export function readPolySessionHandoff(
  filePath = DEFAULT_POLY_HANDOFF_PATH,
  nowMs = Date.now(),
): PolySessionHandoff {
  const fallback: PolySessionHandoff = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: 0,
    sessionSeq: 0,
    lastMode: 'watch',
    lastSummary: 'No prior /poly-live cycle recorded yet',
    tradesEnteredLastTurn: 0,
    consecutiveZeroTradeTurns: 0,
    recommendedNextMode: 'watch',
    watchPositions: [],
    skipMarkets: {},
    firstSafeStep: 'Run poly-ledger watch --timeout 35 --top 2 to listen for live WS triggers',
  };
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PolySessionHandoff>;
    // PM-LIVE-LINTER (wave 91): under an active starvation streak the effective
    // skip TTL is capped so a blanket of `skipped-low-edge` cooldowns cannot
    // starve the watch loop (see STARVATION_SKIP_CAP_MINUTES). The on-disk
    // contract keeps the caller's full TTL; only the effective expiry is capped.
    // PM-LIVE-LINTER (wave 109): the wave-91 drain cap LATCHES for one cap-window
    // after the streak last crossed the L4 threshold, so a desk that just landed
    // a trade does not instantly re-blanket its own candidate pool at the full
    // 30-minute TTL (see resolveSkipReliefActive).
    const skipReliefUntilMs =
      typeof parsed.skipReliefUntilMs === 'number' && Number.isFinite(parsed.skipReliefUntilMs)
        ? parsed.skipReliefUntilMs
        : undefined;
    const starvation = resolveSkipReliefActive(
      resolveStarvationMode(parsed.consecutiveZeroTradeTurns),
      skipReliefUntilMs,
      nowMs,
    );
    const writtenAtMs =
      typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs)
        ? parsed.updatedAtMs
        : undefined;
    const rawSkips = parsed.skipMarkets ?? {};
    const activeSkips: Record<string, PolySkipEntry> = {};
    for (const [cid, entry] of Object.entries(rawSkips)) {
      // EVERGREEN-INVARIANT (wave 201): fail-CLOSED on non-finite expiresAt,
      // matching readRawSkipMarkets below. JSON `1e999` parses to Infinity, so a
      // corrupt handoff entry would otherwise fail OPEN (Infinity > nowMs keeps a
      // risk-reason skip active forever until the next writer pass drops it).
      if (!entry || typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)) continue;
      // PM-LIVE-LINTER (wave 93): anchor the starvation cap to the entry's OWN
      // first-write clock when present; legacy entries (no `writtenAtMs`) fail
      // open to the file anchor (pre-wave-93 behavior). The file anchor alone
      // never drains the blanket at the live ~1.3-min rewrite cadence because
      // `updatedAtMs` slides forward on every cycle.
      const entryAnchor =
        typeof entry.writtenAtMs === 'number' && Number.isFinite(entry.writtenAtMs)
          ? entry.writtenAtMs
          : writtenAtMs;
      const effectiveExpiry = cappedSkipExpiryMs(
        entry.expiresAt,
        entryAnchor,
        starvation,
        entry.reason,
      );
      if (effectiveExpiry > nowMs) {
        activeSkips[cid] = { ...entry, expiresAt: effectiveExpiry };
      }
    }
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : fallback.updatedAt,
      updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : 0,
      sessionSeq: typeof parsed.sessionSeq === 'number' ? parsed.sessionSeq : 0,
      lastMode: parsed.lastMode === 'deep-tournament' ? 'deep-tournament' : 'watch',
      lastSummary: typeof parsed.lastSummary === 'string' ? parsed.lastSummary : fallback.lastSummary,
      tradesEnteredLastTurn:
        typeof parsed.tradesEnteredLastTurn === 'number' ? parsed.tradesEnteredLastTurn : 0,
      consecutiveZeroTradeTurns:
        typeof parsed.consecutiveZeroTradeTurns === 'number' ? parsed.consecutiveZeroTradeTurns : 0,
      skipReliefUntilMs,
      recommendedNextMode:
        parsed.recommendedNextMode === 'deep-tournament' ? 'deep-tournament' : 'watch',
      watchPositions: Array.isArray(parsed.watchPositions) ? parsed.watchPositions : [],
      skipMarkets: activeSkips,
      firstSafeStep:
        typeof parsed.firstSafeStep === 'string' && parsed.firstSafeStep.trim()
          ? parsed.firstSafeStep
          : fallback.firstSafeStep,
    };
  } catch {
    return fallback;
  }
}

export const CONDITION_ID_HEX_RE = /^0x[0-9a-f]{64}$/i;
const CORRUPTED_LONG_HEX_RE = /^0x[0-9a-f]{16,}$/i;

export function isValidConditionIdHex(cid: string): boolean {
  return CONDITION_ID_HEX_RE.test(cid.trim());
}

function isAllowedSkipMarketKey(cid: string, strictHex: boolean): boolean {
  const clean = cid.trim();
  if (!clean) return false;
  if (strictHex) return CONDITION_ID_HEX_RE.test(clean);
  if (CORRUPTED_LONG_HEX_RE.test(clean) && !CONDITION_ID_HEX_RE.test(clean)) return false;
  return true;
}

/**
 * Persist end-of-turn output as next turn's input with automatic watch -> deep-tournament
 * escalation after consecutive zero-trade watch cycles.
 */
export function writePolySessionHandoff(
  input: WritePolyHandoffInput,
  filePath = DEFAULT_POLY_HANDOFF_PATH,
  nowMs = Date.now(),
): PolySessionHandoff {
  const prev = readPolySessionHandoff(filePath, nowMs);
  // PM-LIVE-LINTER (wave 91): merge carried skips from the RAW file, not the
  // capped reader output, so the on-disk TTL contract keeps the caller's full
  // expiry. The starvation cap is applied reader-side only (see
  // STARVATION_SKIP_CAP_MINUTES) and must never truncate persisted entries.
  const rawPrevSkips = readRawSkipMarkets(filePath);
  const lastMode: PolyRunMode = input.lastMode ?? 'watch';
  const entered = Math.max(0, Math.floor(input.tradesEnteredLastTurn ?? 0));
  const consecutiveZeroTradeTurns = entered > 0 ? 0 : prev.consecutiveZeroTradeTurns + 1;

  // PM-LIVE-LINTER (wave 109): latch the wave-91 `skipped-low-edge` drain cap for
  // one cap-window past the last write that was made under an active streak. The
  // cap was gated on the instantaneous streak with zero hysteresis, so the first
  // trade after a starvation run switched the relief OFF and the full 30-minute
  // TTL blanket re-blocked the candidate pool — re-creating the starvation the
  // cap exists to cure. The latch reuses STARVATION_SKIP_CAP_MINUTES as its own
  // expiry (no new tuned constant) and is strictly a relief extension: it only
  // ever drains cooldowns sooner, never lengthens a risk-based skip.
  const priorReliefUntilMs =
    typeof prev.skipReliefUntilMs === 'number' && Number.isFinite(prev.skipReliefUntilMs)
      ? prev.skipReliefUntilMs
      : 0;
  const streakActive = resolveStarvationMode(consecutiveZeroTradeTurns);
  const skipReliefUntilMs = streakActive
    ? nowMs + STARVATION_SKIP_CAP_MINUTES * 60_000
    : Math.max(priorReliefUntilMs, 0);
  const reliefActive = resolveSkipReliefActive(streakActive, skipReliefUntilMs, nowMs);

  let recommendedNextMode: PolyRunMode;
  if (input.recommendedNextMode && input.recommendedNextMode !== 'auto') {
    recommendedNextMode = input.recommendedNextMode;
  } else if (lastMode === 'deep-tournament') {
    recommendedNextMode = 'watch';
  } else if (consecutiveZeroTradeTurns >= 2) {
    recommendedNextMode = 'deep-tournament';
  } else {
    recommendedNextMode = 'watch';
  }

  // PM-LIVE-LINTER (wave 91): the on-disk skip TTL stays the caller's full
  // value; the starvation cap is applied reader-side in `readPolySessionHandoff`
  // (see STARVATION_SKIP_CAP_MINUTES) so the persisted contract is unchanged.
  const skipTtlMs = Math.max(1, input.skipTtlMin ?? 30) * 60_000;
  const mergedSkips: Record<string, PolySkipEntry> = { ...rawPrevSkips };
  // PM-LIVE-LINTER (wave 109, review M1): while the relief is engaged, DROP
  // `skipped-low-edge` entries the cap has already drained instead of carrying
  // them forward. The raw merge above never prunes, so a drained entry would
  // RESURRECT the moment the latch window closed — the reader would re-evaluate
  // it against its raw 30-minute expiry and the blanket would re-block the pool
  // a second time per oscillation cycle, undoing half of the fix. Pruning here
  // is still strictly a relief (an entry the reader would already have pruned
  // is simply not persisted), and it only runs while `reliefActive`, so a
  // non-starved desk keeps its full on-disk TTL contract untouched. Risk-based
  // reasons are never pruned.
  if (reliefActive) {
    for (const [cid, entry] of Object.entries(mergedSkips)) {
      if (entry.reason !== 'skipped-low-edge') continue;
      const anchor = entry.writtenAtMs;
      if (typeof anchor !== 'number' || !Number.isFinite(anchor)) continue;
      if (cappedSkipExpiryMs(entry.expiresAt, anchor, true, entry.reason) <= nowMs) {
        delete mergedSkips[cid];
      }
    }
  }
  const strictHex = Boolean(input.strictHexSkipIds);
  for (const cid of Object.keys(mergedSkips)) {
    if (!isAllowedSkipMarketKey(cid, strictHex)) delete mergedSkips[cid];
  }
  for (const rawCid of input.skipMarketIds ?? []) {
    const cid = rawCid.trim();
    if (!isAllowedSkipMarketKey(cid, strictHex)) continue;
    // PM-LIVE-LINTER (wave 93): stamp the entry's FIRST-write clock and never
    // slide it. A re-skip preserves the existing `writtenAtMs` (legacy entries
    // without one get a fresh clock), so the reader-side starvation cap stays
    // anchored to the original skip time. The live relay rewrites the handoff
    // every ~1.3 min and re-extends re-skipped entries; a clock that slid with
    // each rewrite (the wave-91 file-anchored cap) meant the blanket never
    // drained at the real cadence. Anchoring to a fixed first-write clock makes
    // every `skipped-low-edge` cooldown drain exactly STARVATION_SKIP_CAP_MINUTES
    // after its first write, so candidates flow again under an active streak.
    const existing = rawPrevSkips[cid];
    mergedSkips[cid] = {
      expiresAt: nowMs + skipTtlMs,
      writtenAtMs: existing?.writtenAtMs ?? nowMs,
      reason: (input.skipReason ?? 'skipped-low-edge').slice(0, 80),
    };
  }

  const next: PolySessionHandoff = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    sessionSeq: prev.sessionSeq + 1,
    lastMode,
    lastSummary: input.lastSummary.trim().slice(0, 400),
    tradesEnteredLastTurn: entered,
    consecutiveZeroTradeTurns,
    skipReliefUntilMs: skipReliefUntilMs > 0 ? skipReliefUntilMs : undefined,
    recommendedNextMode,
    watchPositions: (input.watchPositions ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 10),
    skipMarkets: mergedSkips,
    firstSafeStep: input.firstSafeStep.trim().slice(0, 320),
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}
