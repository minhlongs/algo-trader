import fs from 'node:fs';
import path from 'node:path';

export const LIVE_SIGNAL_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const MAX_LEDGER_LINES = 5000;
const SAFE_SLEEVE_RE = /^[a-zA-Z0-9._-]{1,48}$/;

function maxMtimeMs(cwd, relPaths) {
  let latest = 0;
  for (const rel of relPaths) {
    try {
      const full = path.join(cwd, rel);
      if (fs.existsSync(full)) {
        const m = fs.statSync(full).mtimeMs;
        if (Number.isFinite(m) && m > latest) latest = m;
      }
    } catch {
      // Non-fatal
    }
  }
  return latest;
}

function resolveDataFile(cwd, mainRepoRoot, relPath) {
  const localPath = path.join(cwd, relPath);
  if (fs.existsSync(localPath)) return localPath;
  if (mainRepoRoot) {
    const mainPath = path.join(mainRepoRoot, relPath);
    if (fs.existsSync(mainPath)) return mainPath;
  }
  return localPath;
}

/**
 * Evaluate live operational signals emitted by `qwen-poly` & `desk-watchdog` into
 * actionable Tier-0B R&D missions for `qwen-code` — with strict 2h post-edit cooldown
 * so `qwen-code` never spins in an infinite loop on historical 24h logs.
 */
export function evaluateLivePolyLogTriggers({
  cwd,
  mainRepoRoot = null,
  postmortem = null,
  nowMs = Date.now(),
  cooldownMs = LIVE_SIGNAL_COOLDOWN_MS,
}) {
  const findings = [];
  const behavior = postmortem?.behavior || {};
  const linter = behavior.linter || {};
  const devilAb = behavior.devilAb || {};

  // 1. PM-LIVE-LINTER: Live quant-linter.jsonl behavior signals (L4_ZERO_STREAK starvation or L1-L3 drift)
  const alphaMtimeMs = Number(postmortem?.alphaWatchedMtimeMs || 0);
  const alphaOnCooldown = alphaMtimeMs > 0 && nowMs - alphaMtimeMs < cooldownMs;
  const linterLatestMs = Number(linter.latestEventMs || 0);
  const linterHasFreshEvents = linterLatestMs === 0 || alphaMtimeMs === 0 || linterLatestMs > alphaMtimeMs;
  const l123 = Number(linter.L1 || 0) + Number(linter.L2 || 0) + Number(linter.L3 || 0);
  const l4 = Number(linter.L4 || 0);

  if (linter.available && !alphaOnCooldown && linterHasFreshEvents && (l4 >= 10 || l123 >= 5)) {
    const isStarvation = l4 >= 10;
    findings.push({
      id: 'PM-LIVE-LINTER',
      weight: 22,
      title: isStarvation
        ? `Live qwen-poly Opportunity Starvation (${l4} L4_ZERO_STREAK hits in 24h)`
        : `Live qwen-poly Behavior Linter Drift (L1=${linter.L1}, L2=${linter.L2}, L3=${linter.L3} in 24h)`,
      evidence: `quant-linter.jsonl recorded lint24h=${linter.lint24h} (L1=${linter.L1}, L2=${linter.L2}, L3=${linter.L3}, L4=${l4}).`,
      diagnosisHint: isStarvation
        ? 'Inspect `poly-western-alpha.ts` and `strategy-tournament.ts` to widen safe daily-resolving market discovery or maker-ambush candidate ranking without weakening `poly-risk-guard.cjs` or edge/UMA floors; add a deterministic regression test.'
        : 'Inspect `strategy-tournament.ts` and `poly-binh-phap-engine.ts` to clarify cycle packet signals and stop-loss/summary alignment without weakening `poly-risk-guard.cjs`; add a regression test.',
      targetFiles: [
        'src/desk/paper-recorder/poly-western-alpha.ts',
        'src/desk/paper-recorder/strategy-tournament.ts',
      ],
      testFile: 'src/desk/paper-recorder/__tests__/poly-western-alpha.test.ts',
    });
  }

  // 2. PM-LIVE-DEVIL-AB: Live Devil's Advocate A/B divergence or subagent error burst
  const devilMtimeMs = maxMtimeMs(cwd, ['src/desk/paper-recorder/poly-devil-review.ts']);
  const devilOnCooldown = devilMtimeMs > 0 && nowMs - devilMtimeMs < cooldownMs;
  const sub = devilAb.subagent || {};
  const inl = devilAb.inline || {};
  const subReviews = Number(sub.reviews || 0);
  const subKillRate = subReviews > 0 ? Number(sub.kill || 0) / subReviews : 0;
  const subErrors = Number(sub.error || 0);
  const inlReviews = Number(inl.reviews || 0);
  const inlProceedRate = inlReviews > 0 ? Number(inl.proceed || 0) / inlReviews : 0;
  const inlWins = Number(inl.wins || 0);

  const devilDiverged = inlReviews >= 10 && inlProceedRate >= 0.9 && inlWins === 0 && subReviews >= 5 && subKillRate >= 0.5;
  const devilErrors = subErrors >= 3;

  if (devilAb.available && !devilOnCooldown && (devilDiverged || devilErrors)) {
    findings.push({
      id: 'PM-LIVE-DEVIL-AB',
      weight: 24,
      title: devilErrors
        ? `Live Devil Subagent Error Burst (${subErrors}/${subReviews} errors)`
        : `Live Devil A/B Divergence (inline ${inl.proceed}/${inlReviews} PROCEED 0 wins vs subagent ${sub.kill}/${subReviews} KILL)`,
      evidence: `devil_reviews live A/B: subagent(reviews=${subReviews}, kill=${sub.kill}, caution=${sub.caution}, err=${subErrors}) vs inline(reviews=${inlReviews}, proceed=${inl.proceed}, linked=${inl.linkedTrades}, wins=${inlWins}).`,
      diagnosisHint:
        'Inspect `src/desk/paper-recorder/poly-devil-review.ts` (prompt/JSON parser/arm routing/calibration) to tighten inline Devil skepticism or fix subagent parse/timeout errors without weakening `poly-risk-guard.cjs`; add deterministic unit tests.',
      targetFiles: [
        'src/desk/paper-recorder/poly-devil-review.ts',
        'src/desk/paper-recorder/poly-western-alpha.ts',
      ],
      testFile: 'src/desk/paper-recorder/__tests__/poly-devil-review.test.ts',
    });
  }

  // 3. PM-LIVE-MULTI-ASSET: Live multi-asset shadow ledger / latest scan degradation
  const multiAssetMtimeMs = maxMtimeMs(cwd, [
    'src/desk/multi-asset/multi-asset-shadow-evaluator.ts',
    'src/desk/multi-asset/multi-asset-live-feed.ts',
    'src/desk/multi-asset/multi-asset-shadow-ledger.ts',
  ]);
  const multiAssetOnCooldown = multiAssetMtimeMs > 0 && nowMs - multiAssetMtimeMs < cooldownMs;
  const ledgerPath = resolveDataFile(cwd, mainRepoRoot, 'data/multi-asset-shadow-ledger.jsonl');
  if (!multiAssetOnCooldown && fs.existsSync(ledgerPath)) {
    try {
      const stat = fs.statSync(ledgerPath);
      if (stat.mtimeMs > multiAssetMtimeMs) {
        const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean).slice(-MAX_LEDGER_LINES);
        const bySleeve = new Map();
        for (const line of lines) {
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            continue;
          }
          const sleeve = String(row?.sleeve || '').trim();
          if (!SAFE_SLEEVE_RE.test(sleeve)) continue;
          const ts = Date.parse(String(row?.recordedAtIso || row?.timestampIso || ''));
          if (Number.isFinite(ts) && nowMs - ts > 7 * 24 * 60 * 60 * 1000) continue;
          const acc = bySleeve.get(sleeve) || { sleeve, count: 0, negativeEdge: 0 };
          acc.count += 1;
          const edge = Number(row?.netEdgeBps ?? row?.expectedEdgeBps ?? 0);
          if (Number.isFinite(edge) && edge <= 0) acc.negativeEdge += 1;
          bySleeve.set(sleeve, acc);
        }
        const weak = [...bySleeve.values()]
          .filter((s) => s.count >= 5 && s.negativeEdge / s.count >= 0.8)
          .sort((a, b) => b.count - a.count)[0];
        if (weak) {
          findings.push({
            id: 'PM-LIVE-MULTI-ASSET',
            weight: 18,
            title: `Live Multi-Asset Shadow Sleeve Drag (${weak.sleeve}: ${weak.negativeEdge}/${weak.count} non-positive edge)`,
            evidence: `data/multi-asset-shadow-ledger.jsonl recorded ${weak.count} recent entries for sleeve ${weak.sleeve} with ${weak.negativeEdge} non-positive edge signals.`,
            diagnosisHint:
              'Inspect `src/desk/multi-asset/multi-asset-live-feed.ts` and `src/desk/multi-asset/multi-asset-shadow-evaluator.ts` to tighten signal thresholds or cost-shock filtering (strictly 100% Paper Mode / Read-Only); add unit tests.',
            targetFiles: [
              'src/desk/multi-asset/multi-asset-shadow-evaluator.ts',
              'src/desk/multi-asset/multi-asset-live-feed.ts',
            ],
            testFile: 'src/desk/multi-asset/__tests__/multi-asset-shadow-evaluator.test.ts',
          });
        }
      }
    } catch {
      // Non-fatal multi-asset ledger read
    }
  }

  return findings;
}
