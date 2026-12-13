#!/usr/bin/env node
'use strict';

/**
 * poly-risk-guard.cjs — Portable PreToolUse Gatekeeper for PolyKit Desk Sessions.
 *
 * Host-independent (zero hardcoded user/machine paths): resolves paper-trades.db
 * from `opts.dbPath` -> `process.env.PAPER_TRADES_DB` -> `process.env.POLYKIT_REPO_ROOT` -> `process.cwd()`.
 *
 * Enforces:
 *   P1: Read-only workspace protection (blocks Edit/Write/git commit/push/direct DB writes outside /tmp/poly-*).
 *   P2: 1-Slot KV-cache & context hygiene (blocks nested `paper-ledger scan`/`stream` & raw RSS XML dumps).
 *   P3: Quantitative pre-trade risk gate on `poly-ledger add` / `paper-ledger add`:
 *       - Requires --prob, --theme, --thesis (>=15 chars), --confidence >= 0.60
 *       - Net edge (pWin - entryPrice) >= 5.0%
 *       - Bandit-scaled Quarter-Kelly sizing cap ($10..$50 on $1,000 bankroll)
 *       - No duplicate open conditionId, max 20 open trades, max 2 open trades per theme
 *       - Daily realized drawdown circuit breaker (-$50.00 / -5% UTC day)
 *
 * Exit code 2 blocks the tool call in Claude Code; exit code 0 allows it.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let _cachedDatabaseSync = null;
function getDatabaseSync() {
  if (_cachedDatabaseSync) return _cachedDatabaseSync;
  const mod = require('node:sqlite');
  if (!mod || typeof mod.DatabaseSync !== 'function') {
    throw new Error('node:sqlite DatabaseSync unavailable (requires Node >= 22.5)');
  }
  _cachedDatabaseSync = mod.DatabaseSync;
  return _cachedDatabaseSync;
}

function resolveRealPathSafe(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
function extractGitSubcommand(cmdTokens) {
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const t = cmdTokens[i];
    if (!t) continue;
    if (GIT_VALUE_FLAGS.has(t)) {
      i += 1;
      continue;
    }
    if (t.startsWith('-')) continue;
    return t;
  }
  return '';
}

function resolveDefaultDbPath() {
  if (process.env.PAPER_TRADES_DB) return path.resolve(process.env.PAPER_TRADES_DB);
  const root = process.env.POLYKIT_REPO_ROOT || process.env.CK_PROJECT_ROOT || process.cwd();
  return path.resolve(root, 'data', 'paper-trades.db');
}

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const GIT_MUTATION_SUBS = new Set(['commit', 'push', 'reset', 'checkout', 'rebase', 'merge', 'stash', 'clean', 'am', 'apply']);
const FS_MUTATION_BINS = new Set(['rm', 'mv', 'cp', 'chmod', 'chown', 'dd', 'truncate', 'unlink', 'shred']);
const SHELL_WRAPPERS = new Set(['command', 'env', 'nohup', 'time']);

function foldLineContinuations(cmd) {
  const s = String(cmd || '');
  let out = '';
  let inSingle = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '\\') {
      if (s[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (s[i + 1] === '\r' && s[i + 2] === '\n') {
        i += 2;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function tokenizeShellArgs(segment) {
  const folded = foldLineContinuations(segment);
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '\\' && i + 1 < folded.length && '"\\$`\n'.includes(folded[i + 1])) {
        cur += folded[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < folded.length) {
      cur += folded[++i];
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        if (!/^\d*(?:>>?|>&\d+)(?:\/dev\/null)?$/.test(cur)) tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken && !/^\d*(?:>>?|>&\d+)(?:\/dev\/null)?$/.test(cur)) tokens.push(cur);
  return tokens;
}

function unwrapCommandTokens(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx++;
      continue;
    }
    const base = path.basename(t);
    if (SHELL_WRAPPERS.has(base)) {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-') && tokens[idx] !== '--') {
        const opt = tokens[idx++];
        if (base === 'env' && opt === '-u' && idx < tokens.length) idx++;
      }
      if (tokens[idx] === '--') idx++;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function parseAddFlags(tokens) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith('--')) continue;
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 2) {
      const k = tok.slice(2, eqIdx);
      flags[k] = tok.slice(eqIdx + 1);
    } else {
      const k = tok.slice(2);
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = 'true';
      }
    }
  }
  return flags;
}

function stripQuotedStrings(cmd) {
  return cmd.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
}

function splitUnquotedShellSegments(rawCmd) {
  const cmd = foldLineContinuations(rawCmd);
  const segments = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && !inSingle && i + 1 < cmd.length) {
      cur += ch + cmd[++i];
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n' || ch === '(' || ch === ')' || ch === '`') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
      if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (ch === '|') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
      if (ch === '&' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function unquoteShellToken(rawTarget) {
  const s = String(rawTarget || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function isAllowedPolyTmpTarget(rawTarget) {
  const cleaned = unquoteShellToken(rawTarget);
  if (!cleaned) return false;
  const resolved = resolveRealPathSafe(cleaned);
  return resolved.startsWith('/tmp/poly-') || resolved.startsWith('/private/tmp/poly-');
}

function stripHarmlessRedirects(cmd) {
  // Strip redirects to /dev/null, fd dups, and quoted/unquoted /tmp/poly-* BEFORE stripping remaining quoted literals
  const preCleaned = cmd
    .replace(/(^|[\s;|&()])\d*>>?\s*("[^"]+"|'[^']+'|[^\s;|&()]+)/g, (full, prefix, target) =>
      isAllowedPolyTmpTarget(target) ? prefix : full,
    )
    .replace(/\|\s*tee\s+(?:-a\s+)?("[^"]+"|'[^']+'|[^\s;|&()]+)/g, (full, target) =>
      isAllowedPolyTmpTarget(target) ? '' : full,
    );
  return stripQuotedStrings(preCleaned)
    .replace(/(^|[\s;|&()])\d*>\s*\/dev\/null(?=\s|[;|&()]|$)/g, '$1')
    .replace(/(^|[\s;|&()])\d*>&\d+(?=\s|[;|&()]|$)/g, '$1');
}

function computeTailRiskStakeCap(price, maxTradeUsd = 50, minTradeUsd = 10, opts = {}) {
  const lowThreshold = opts.tailLowPrice ?? 0.25;
  const highThreshold = opts.tailHighPrice ?? 0.85;
  const ratio = opts.tailRiskStakeRatio ?? 0.35;
  if (price < lowThreshold) {
    return {
      capped: true,
      maxStake: Math.max(minTradeUsd, Math.round(maxTradeUsd * ratio * 100) / 100),
      band: `long-shot (<${lowThreshold})`,
    };
  }
  if (price > highThreshold) {
    return {
      capped: true,
      maxStake: Math.max(minTradeUsd, Math.round(maxTradeUsd * ratio * 100) / 100),
      band: `extreme-favorite (>${highThreshold})`,
    };
  }
  return { capped: false, maxStake: maxTradeUsd, band: null };
}

function computeDynamicPostureLimits(dailyPnl, openMtmPnl, maxDailyLoss, baseMinEdge, baseMaxStake, brierScore = null) {
  const maxLoss = Math.abs(maxDailyLoss ?? 50);
  const daily = Math.round(Number(dailyPnl || 0) * 100) / 100;
  const openMtm = Math.round(Number(openMtmPnl || 0) * 100) / 100;
  const buffer = Math.round((maxLoss + daily) * 100) / 100;
  if (buffer <= 5 || daily <= -maxLoss) {
    return { mode: 'AN_BINH', buffer: Math.max(0, buffer), minEdge: 1.0, maxStake: 0 };
  }
  if (daily <= -25 || buffer <= 20 || daily + Math.min(0, openMtm * 0.4) <= -32) {
    return {
      mode: 'PHONG_NGU',
      buffer,
      minEdge: Math.max(baseMinEdge, 0.08),
      maxStake: Math.min(baseMaxStake, 15),
    };
  }
  const hasProvenBrier =
    typeof brierScore === 'number' && Number.isFinite(brierScore) && brierScore >= 0 && brierScore <= 0.18;
  if (daily >= 15 && hasProvenBrier) {
    return { mode: 'TONG_CONG', buffer, minEdge: baseMinEdge, maxStake: baseMaxStake };
  }
  return {
    mode: 'CHINH_CHIEN',
    buffer,
    minEdge: baseMinEdge,
    maxStake: Math.min(baseMaxStake, 40),
  };
}

function queryActiveBrierAndAmbushes(db, cols, activeSql, nowMs) {
  let brierScore = null;
  if (cols.has('est_prob') && cols.has('resolved_outcome')) {
    const brRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                AVG((est_prob - CASE WHEN resolved_outcome = 'YES' THEN 1.0 ELSE 0.0 END) *
                    (est_prob - CASE WHEN resolved_outcome = 'YES' THEN 1.0 ELSE 0.0 END)) AS brier
           FROM paper_trades_v3
          WHERE status = 'closed' AND est_prob IS NOT NULL AND resolved_outcome IN ('YES', 'NO')${activeSql}`,
      )
      .get();
    if (Number(brRow?.cnt ?? 0) > 0 && Number.isFinite(Number(brRow?.brier))) {
      brierScore = Number(brRow.brier);
    }
  }
  let restingAmbushes = [];
  const hasAmbushTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'poly_maker_ambushes'").get(),
  );
  if (hasAmbushTable) {
    restingAmbushes = db
      .prepare("SELECT id, condition_id, LOWER(theme) AS theme FROM poly_maker_ambushes WHERE status = 'resting' AND expires_at > ?")
      .all(nowMs);
  }
  return { brierScore, restingAmbushes };
}

function requireDevilReview(db, targets, nowMs = Date.now(), isAmbush = false) {
  const normalized = [];
  const seenKeys = new Set();
  for (const item of Array.from(targets || [])) {
    if (!item) continue;
    const market = typeof item === 'string' ? item.trim() : String(item.market || item.marketId || '').trim();
    const side = typeof item === 'string' ? '' : String(item.side || '').trim().toUpperCase();
    if (!market) continue;
    const key = `${market}|${side || '*'}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    normalized.push({ market, side: side === 'YES' || side === 'NO' ? side : '' });
  }
  if (normalized.length === 0) return null;
  const hasTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'poly_devil_reviews'").get(),
  );
  if (!hasTable) {
    const first = normalized[0];
    return {
      blocked: true,
      code: 'P3_DEVIL_REVIEW_REQUIRED',
      reason: `Run \`poly-ledger devil --market ${first.market} --side ${first.side || '<YES|NO>'}\` within 90m before placing active orders/ambushes.`,
    };
  }
  const cutoff = nowMs - 90 * 60 * 1000;
  const stmtWithSide = db.prepare(
    "SELECT arm, side, verdict, reason FROM poly_devil_reviews WHERE market_id = ? AND UPPER(side) = ? AND COALESCE(is_probe, 0) = 0 AND created_at >= ? AND verdict != 'ERROR' ORDER BY created_at DESC LIMIT 1",
  );
  const stmtAnySide = db.prepare(
    "SELECT arm, side, verdict, reason FROM poly_devil_reviews WHERE market_id = ? AND COALESCE(is_probe, 0) = 0 AND created_at >= ? AND verdict != 'ERROR' ORDER BY created_at DESC LIMIT 1",
  );
  for (const { market: mkt, side } of normalized) {
    const row = side ? stmtWithSide.get(mkt, side, cutoff) : stmtAnySide.get(mkt, cutoff);
    if (!row) {
      return {
        blocked: true,
        code: 'P3_DEVIL_REVIEW_REQUIRED',
        reason: `Run \`poly-ledger devil --market ${mkt} --side ${side || '<YES|NO>'}\` within 90m before placing active orders/ambushes.`,
      };
    }
    const verdict = String(row.verdict || '').toUpperCase();
    const reasonText = String(row.reason || '');
    if (verdict === 'KILL') {
      return {
        blocked: true,
        code: 'P3_DEVIL_KILL',
        reason: `Devil Advocate (${row.arm || 'gate'}) returned KILL on ${mkt} ${side || row.side || ''} (${reasonText || 'risk too high'}). Skip or test with --mode shadow.`,
      };
    }
    if (!isAmbush && verdict === 'CAUTION' && /\bMAKER_ONLY\b/i.test(reasonText)) {
      return {
        blocked: true,
        code: 'P3_DEVIL_MAKER_ONLY',
        reason: `Devil Advocate (${row.arm || 'gate'}) flagged MAKER_ONLY on ${mkt} ${side || row.side || ''} (${reasonText}). Use \`poly-ledger ambush\` (0%-fee Maker) instead of Taker \`add\`.`,
      };
    }
  }
  return null;
}

function validateAddSegment(segment, opts, isAmbush = false) {
  const tokens = tokenizeShellArgs(segment);
  const flags = parseAddFlags(tokens);

  const market = (flags['market'] || '').trim();
  const side = (flags['side'] || '').trim().toUpperCase();
  const size = Number(flags['size']);
  const rawPrice = isAmbush ? flags['limit-price'] ?? flags['price'] : flags['price'];
  const price = Number(rawPrice);
  const confidence = flags['confidence'] !== undefined ? Number(flags['confidence']) : NaN;
  const prob = flags['prob'] !== undefined ? Number(flags['prob']) : NaN;
  const theme = (flags['theme'] || '').trim().toLowerCase();
  const thesis = (flags['thesis'] || '').trim();
  const mode = isAmbush ? 'active' : (flags['mode'] || 'active').trim().toLowerCase();
  const strategy = (flags['strategy'] || 'manual').trim().toLowerCase();

  if (!isAmbush && tokens.some((t) => t === '--skip-clob-check' || t.startsWith('--skip-clob-check='))) {
    return {
      blocked: true,
      code: 'P3_SKIP_CLOB_FORBIDDEN',
      reason: '--skip-clob-check is forbidden in live desk turns; live CLOB ask parity must be verified.',
    };
  }
  if (mode !== 'active' && mode !== 'shadow') {
    return {
      blocked: true,
      code: 'P3_INVALID_MODE',
      reason: `--mode must be active or shadow (got "${flags['mode']}").`,
    };
  }
  if (!market) {
    return { blocked: true, code: 'P3_MISSING_MARKET', reason: 'Missing --market <conditionId>.' };
  }
  if (side !== 'YES' && side !== 'NO') {
    return { blocked: true, code: 'P3_INVALID_SIDE', reason: `--side must be YES or NO (got "${flags['side'] || ''}").` };
  }
  if (!Number.isFinite(prob) || prob <= 0.01 || prob >= 0.99) {
    return {
      blocked: true,
      code: 'P3_MISSING_PROB',
      reason: 'PolyKit requires --prob <pYes 0.01..0.99> (your estimated YES probability) on every trade for Brier calibration.',
    };
  }
  if (!theme || theme === 'untagged' || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(theme)) {
    return {
      blocked: true,
      code: 'P3_MISSING_THEME',
      reason: 'PolyKit requires --theme <slug> (e.g. btc, central-banks, us-fiscal, ai-tech, geopolitics) to enforce correlation caps.',
    };
  }
  if (thesis.length < 15) {
    return {
      blocked: true,
      code: 'P3_MISSING_THESIS',
      reason: 'PolyKit requires --thesis "<catalyst + counter-risk>" (at least 15 chars) for post-mortem calibration.',
    };
  }
  if (!Number.isFinite(confidence) || confidence < 0.6 || confidence > 1) {
    return {
      blocked: true,
      code: 'P3_LOW_CONFIDENCE',
      reason: `Signal confidence ${Number.isFinite(confidence) ? confidence.toFixed(2) : 'missing'} < minimum 0.60 gate.`,
    };
  }
  const maxPriceExclusive = isAmbush ? 0.98 : 0.99;
  if (!Number.isFinite(price) || price <= 0.01 || price >= maxPriceExclusive) {
    const flagName = isAmbush ? '--limit-price' : '--price';
    return {
      blocked: true,
      code: 'P3_INVALID_PRICE',
      reason: `${flagName} must be executable cost per share in (0.01, ${maxPriceExclusive}) (got "${rawPrice || ''}").`,
    };
  }

  const pWin = side === 'YES' ? prob : 1 - prob;
  const netEdge = pWin - price;
  const minEdge = mode === 'shadow' ? (opts.shadowMinEdge ?? 0.02) : (opts.minEdge ?? 0.05);
  if (netEdge < minEdge - 1e-6) {
    return {
      blocked: true,
      code: 'P3_INSUFFICIENT_EDGE',
      reason: `Net edge ${(netEdge * 100).toFixed(2)}% < required ${(minEdge * 100).toFixed(2)}% for mode=${mode} (side=${side}, pWin=${pWin.toFixed(4)}, price=${price.toFixed(4)}).`,
    };
  }
  if (netEdge > 0.35 + 1e-6) {
    return {
      blocked: true,
      code: 'P3_THESIS_INVERSION_EDGE',
      reason: `Net edge ${(netEdge * 100).toFixed(1)}% > 35.0% plausible ceiling — check for YES/NO --prob inversion.`,
    };
  }

  const bankroll = opts.bankrollUsd ?? 1000;
  const maxTradeUsd = opts.maxTradeUsd ?? 50;
  const minTradeUsd = opts.minTradeUsd ?? 10;
  const fullKelly = (pWin - price) / (1 - price);
  const rawQuarterKelly = bankroll * 0.25 * fullKelly;
  const tailCap = computeTailRiskStakeCap(price, maxTradeUsd, minTradeUsd, opts);

  if (!Number.isFinite(size) || size < minTradeUsd || size > maxTradeUsd) {
    return {
      blocked: true,
      code: 'P3_SIZE_BOUNDS',
      reason: `--size $${flags['size']} outside allowed bounds [$${minTradeUsd}, $${maxTradeUsd}].`,
    };
  }
  if (mode === 'active' && tailCap.capped && size > tailCap.maxStake + 1e-6) {
    const makerHint = isAmbush ? '' : ' and prefer `poly-ledger ambush` (0% maker fee)';
    return {
      blocked: true,
      code: 'P3_TAIL_RISK_STAKE_CAP',
      reason: `--size $${size.toFixed(2)} exceeds tail-risk stake cap $${tailCap.maxStake.toFixed(2)} for ${tailCap.band} at price=${price.toFixed(4)}. Reduce size <= $${tailCap.maxStake.toFixed(2)}${makerHint}.`,
    };
  }

  let banditMult = 1.0;
  const dbPath = opts.dbPath || resolveDefaultDbPath();
  if (fs.existsSync(dbPath)) {
    const DatabaseSync = getDatabaseSync();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const hasStratTable = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'poly_strategies'")
          .get(),
      );
      if (hasStratTable) {
        const stratRow = db
          .prepare('SELECT status, kelly_multiplier, prune_reason FROM poly_strategies WHERE LOWER(name) = ?')
          .get(strategy);
        if (mode === 'active' && stratRow && stratRow.status === 'pruned') {
          return {
            blocked: true,
            code: 'P3_STRATEGY_PRUNED',
            reason: `Strategy "${strategy}" is PRUNED (${stratRow.prune_reason || 'underperforming'}). Choose an ACTIVE strategy arm or test a mutated rule with "--mode shadow --size 25".`,
          };
        }
        if (
          mode === 'active' &&
          stratRow &&
          Number.isFinite(Number(stratRow.kelly_multiplier)) &&
          Number(stratRow.kelly_multiplier) > 0
        ) {
          banditMult = Number(stratRow.kelly_multiplier);
        }
      }

      if (mode === 'active') {
        const kellyCeiling = Math.min(
          maxTradeUsd,
          Math.max(minTradeUsd, Math.round(rawQuarterKelly * banditMult * 100) / 100),
        );
        if (size > kellyCeiling + 0.5) {
          return {
            blocked: true,
            code: 'P3_KELLY_OVERSIZE',
            reason: `--size $${size.toFixed(2)} exceeds Bandit Quarter-Kelly ceiling $${kellyCeiling.toFixed(2)} (mult=${banditMult.toFixed(2)}x, pWin=${pWin.toFixed(4)}, price=${price.toFixed(4)}, bankroll=$${bankroll}).`,
          };
        }
      }

      const cols = new Set(
        db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name),
      );
      if (cols.size > 0) {
        const hasModeCol = cols.has('mode');
        const activeSql = hasModeCol ? " AND COALESCE(mode, 'active') = 'active'" : '';

        if (mode === 'shadow') {
          const shadowSql = hasModeCol ? " AND COALESCE(mode, 'active') = 'shadow'" : '';
          const dupShadow = db
            .prepare(
              `SELECT id FROM paper_trades_v3 WHERE market_id = ? AND LOWER(strategy) = ? AND status = 'open'${shadowSql} LIMIT 1`,
            )
            .get(market, strategy);
          if (dupShadow) {
            return {
              blocked: true,
              code: 'P3_DUPLICATE_SHADOW',
              reason: `Strategy "${strategy}" already has an open shadow trade on ${market} (${dupShadow.id}).`,
            };
          }
          if (hasModeCol) {
            const maxShadow = opts.maxShadowOpen ?? 40;
            const shRow = db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND COALESCE(mode, 'active') = 'shadow'",
              )
              .get();
            if (Number(shRow?.cnt ?? 0) >= maxShadow) {
              return {
                blocked: true,
                code: 'P3_MAX_SHADOW_OPEN',
                reason: `Shadow open position limit (${maxShadow}/${maxShadow}) reached.`,
              };
            }
          }
        } else {
          const nowMs = opts.now ?? Date.now();
          const { brierScore, restingAmbushes } = queryActiveBrierAndAmbushes(db, cols, activeSql, nowMs);
          const otherResting = isAmbush
            ? restingAmbushes.filter((r) => r.condition_id !== market)
            : restingAmbushes;

          const dup = db
            .prepare(`SELECT id FROM paper_trades_v3 WHERE market_id = ? AND status = 'open'${activeSql} LIMIT 1`)
            .get(market);
          const dupAmbush = !isAmbush ? restingAmbushes.find((r) => r.condition_id === market) : null;
          if (dup || dupAmbush) {
            return {
              blocked: true,
              code: 'P3_DUPLICATE_MARKET',
              reason: `Market ${market} already has an open active position or resting ambush (${(dup || dupAmbush).id}).`,
            };
          }

          const maxOpen = opts.maxOpenPositions ?? 20;
          const openRow = db
            .prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open'${activeSql}`)
            .get();
          if (Number(openRow?.cnt ?? 0) + otherResting.length >= maxOpen) {
            return {
              blocked: true,
              code: 'P3_MAX_OPEN',
              reason: `Portfolio open+resting position limit (${maxOpen}/${maxOpen}) reached.`,
            };
          }

          const themeCap = opts.maxPerTheme ?? 2;
          if (cols.has('theme')) {
            const thRow = db
              .prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND LOWER(theme) = ?${activeSql}`)
              .get(theme);
            const restingThemeCnt = otherResting.filter((r) => r.theme === theme).length;
            if (Number(thRow?.cnt ?? 0) + restingThemeCnt >= themeCap) {
              return {
                blocked: true,
                code: 'P3_THEME_CAP',
                reason: `Correlation theme cap (${themeCap}/${themeCap}) reached for theme="${theme}". Diversify into an uncorrelated catalyst.`,
              };
            }
            const clusterVerdict = checkMacroClusterCap(db, theme, otherResting, activeSql, opts.maxPerMacroCluster ?? 3.0);
            if (clusterVerdict.blocked) return clusterVerdict;
          }

          const d = new Date(nowMs);
          const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
          const maxDailyLoss = opts.maxDailyDrawdownUsd ?? 50;
          const pnlRow = db
            .prepare(
              `SELECT COALESCE(SUM(pnl), 0) AS daily FROM paper_trades_v3 WHERE status = 'closed' AND closed_at >= ?${activeSql}`,
            )
            .get(utcDayStart);
          const dailyPnl = Number(pnlRow?.daily ?? 0);
          if (dailyPnl <= -Math.abs(maxDailyLoss)) {
            return {
              blocked: true,
              code: 'P3_DAILY_DRAWDOWN_HALT',
              reason: `Daily drawdown circuit breaker active: UTC daily realized PnL $${dailyPnl.toFixed(2)} <= -$${maxDailyLoss.toFixed(2)} (-5% bankroll).`,
            };
          }

          const mtmSql = cols.has('mtm_pnl')
            ? `SELECT COALESCE(SUM(mtm_pnl), 0) AS mtm FROM paper_trades_v3 WHERE status = 'open'${activeSql}`
            : null;
          const openMtm = mtmSql ? Number(db.prepare(mtmSql).get()?.mtm ?? 0) : 0;
          const posture = computeDynamicPostureLimits(dailyPnl, openMtm, maxDailyLoss, minEdge, maxTradeUsd, brierScore);
          if (posture.mode === 'AN_BINH') {
            return {
              blocked: true,
              code: 'P3_WAR_POSTURE_AN_BINH',
              reason: `WarPosture AN_BINH freeze active (UTC daily PnL $${dailyPnl.toFixed(2)}, buffer $${posture.buffer.toFixed(2)} <= $5.00). Harvest/trim only.`,
            };
          }
          if (netEdge < posture.minEdge - 1e-6) {
            return {
              blocked: true,
              code: 'P3_INSUFFICIENT_EDGE',
              reason: `Net edge ${(netEdge * 100).toFixed(2)}% < ${posture.mode} posture floor ${(posture.minEdge * 100).toFixed(2)}% (daily=$${dailyPnl.toFixed(2)}).`,
            };
          }
          if (size > posture.maxStake + 1e-6) {
            return {
              blocked: true,
              code: 'P3_WAR_POSTURE_STAKE_CAP',
              reason: `--size $${size.toFixed(2)} exceeds ${posture.mode} posture stake cap $${posture.maxStake.toFixed(2)} (daily=$${dailyPnl.toFixed(2)}, buffer=$${posture.buffer.toFixed(2)}).`,
            };
          }
          if (opts.requireDevilReview ?? process.env.POLYKIT_DEVIL_AB === '1') {
            const devilErr = requireDevilReview(db, [{ market, side }], nowMs, isAmbush);
            if (devilErr) return devilErr;
          }
        }
      } else if (mode === 'active' && (opts.requireDevilReview ?? process.env.POLYKIT_DEVIL_AB === '1')) {
        const devilErr = requireDevilReview(db, [{ market, side }], opts.now ?? Date.now(), isAmbush);
        if (devilErr) return devilErr;
      }
    } finally {
      db.close();
    }
  } else if (mode === 'active') {
    const kellyCeiling = Math.min(maxTradeUsd, Math.max(minTradeUsd, Math.round(rawQuarterKelly * 100) / 100));
    if (size > kellyCeiling + 0.5) {
      return {
        blocked: true,
        code: 'P3_KELLY_OVERSIZE',
        reason: `--size $${size.toFixed(2)} exceeds Quarter-Kelly ceiling $${kellyCeiling.toFixed(2)} (pWin=${pWin.toFixed(4)}, price=${price.toFixed(4)}, bankroll=$${bankroll}).`,
      };
    }
    const defaultPosture = computeDynamicPostureLimits(0, 0, opts.maxDailyDrawdownUsd ?? 50, minEdge, maxTradeUsd, null);
    if (size > defaultPosture.maxStake + 1e-6) {
      return {
        blocked: true,
        code: 'P3_WAR_POSTURE_STAKE_CAP',
        reason: `--size $${size.toFixed(2)} exceeds ${defaultPosture.mode} posture stake cap $${defaultPosture.maxStake.toFixed(2)}.`,
      };
    }
    if (opts.requireDevilReview ?? process.env.POLYKIT_DEVIL_AB === '1') {
      return {
        blocked: true,
        code: 'P3_DEVIL_REVIEW_REQUIRED',
        reason: `Run \`poly-ledger devil --market ${market} --side <YES|NO>\` within 90m before placing active orders/ambushes.`,
      };
    }
  }

  return { blocked: false };
}

function validateBasketSegment(segment, opts) {
  const tokens = tokenizeShellArgs(segment);
  if (tokens.some((t) => t === '--skip-clob-check' || t.startsWith('--skip-clob-check='))) {
    return {
      blocked: true,
      code: 'P3_SKIP_CLOB_FORBIDDEN',
      reason: '--skip-clob-check is forbidden in live desk turns; live CLOB ask parity must be verified on every basket leg.',
    };
  }
  const flags = parseAddFlags(tokens);
  const theme = (flags['theme'] || '').trim().toLowerCase();
  const strategy = (flags['strategy'] || 'manual').trim().toLowerCase();
  const confidence = flags['confidence'] !== undefined ? Number(flags['confidence']) : NaN;
  const thesis = (flags['thesis'] || '').trim();
  const rawLegs = flags['legs'] || '';

  if (!theme || theme === 'untagged' || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(theme)) {
    return { blocked: true, code: 'P3_MISSING_THEME', reason: 'Basket requires canonical --theme <slug>.' };
  }
  if (thesis.length < 15) {
    return { blocked: true, code: 'P3_MISSING_THESIS', reason: 'Basket requires --thesis (>= 15 chars).' };
  }
  if (!Number.isFinite(confidence) || confidence < 0.6 || confidence > 1) {
    return { blocked: true, code: 'P3_LOW_CONFIDENCE', reason: 'Basket requires --confidence in [0.60, 1.00].' };
  }

  let legs;
  try {
    legs = JSON.parse(rawLegs);
  } catch {
    return { blocked: true, code: 'P3_INVALID_BASKET', reason: 'Invalid JSON passed to --legs on add-basket.' };
  }
  if (!Array.isArray(legs) || legs.length !== 2) {
    return { blocked: true, code: 'P3_INVALID_BASKET', reason: 'Kỳ-Chính basket requires exactly 2 legs (CHINH + KY).' };
  }
  const roles = new Set(legs.map((l) => String(l?.role || '').toUpperCase()));
  if (!roles.has('CHINH') || !roles.has('KY')) {
    return { blocked: true, code: 'P3_INVALID_BASKET', reason: 'Kỳ-Chính basket requires one CHINH leg and one KY leg.' };
  }

  const bankroll = opts.bankrollUsd ?? 1000;
  const minEdge = opts.minEdge ?? 0.05;
  const maxTradeUsd = opts.maxTradeUsd ?? 50;
  const minTradeUsd = opts.minTradeUsd ?? 10;
  const seenMarkets = new Set();
  const seenMarketSides = [];
  let totalUsd = 0;
  let weightedEdge = 0;
  let rawBasketQuarterKelly = 0;

  for (const leg of legs) {
    const mkt = String(leg?.marketId || '').trim();
    const side = String(leg?.side || '').toUpperCase();
    const sz = Number(leg?.sizeUsd);
    const px = Number(leg?.entryPrice);
    const pr = Number(leg?.estProbYes);
    if (
      !mkt ||
      seenMarkets.has(mkt) ||
      (side !== 'YES' && side !== 'NO') ||
      !Number.isFinite(sz) ||
      sz < 5 ||
      !Number.isFinite(px) ||
      px <= 0.01 ||
      px >= 0.99 ||
      !Number.isFinite(pr) ||
      pr <= 0.01 ||
      pr >= 0.99
    ) {
      return { blocked: true, code: 'P3_INVALID_BASKET', reason: `Invalid or duplicate basket leg "${mkt || '?'}".` };
    }
    const pWin = side === 'YES' ? pr : 1 - pr;
    const legEdge = pWin - px;
    if (legEdge < 0.02 - 1e-6 || legEdge > 0.35 + 1e-6) {
      return {
        blocked: true,
        code: 'P3_INSUFFICIENT_EDGE',
        reason: `Basket leg ${mkt} edge ${(legEdge * 100).toFixed(2)}% outside [2.0%, 35.0%].`,
      };
    }
    const legTailCap = computeTailRiskStakeCap(px, maxTradeUsd, 5, opts);
    if (legTailCap.capped && sz > legTailCap.maxStake + 1e-6) {
      return {
        blocked: true,
        code: 'P3_TAIL_RISK_STAKE_CAP',
        reason: `Basket leg ${mkt} stake $${sz.toFixed(2)} exceeds tail-risk cap $${legTailCap.maxStake.toFixed(2)} for ${legTailCap.band} at price=${px.toFixed(4)}.`,
      };
    }
    seenMarkets.add(mkt);
    seenMarketSides.push({ market: mkt, side });
    totalUsd += sz;
    weightedEdge += sz * legEdge;
    rawBasketQuarterKelly += bankroll * 0.25 * (legEdge / (1 - px));
  }

  if (totalUsd < minTradeUsd || totalUsd > maxTradeUsd + 1e-6) {
    return {
      blocked: true,
      code: 'P3_SIZE_BOUNDS',
      reason: `Combined basket stake $${totalUsd.toFixed(2)} outside [$${minTradeUsd}, $${maxTradeUsd}].`,
    };
  }
  weightedEdge /= totalUsd;
  if (weightedEdge < minEdge - 1e-6) {
    return {
      blocked: true,
      code: 'P3_INSUFFICIENT_EDGE',
      reason: `Weighted basket edge ${(weightedEdge * 100).toFixed(2)}% < ${(minEdge * 100).toFixed(2)}%.`,
    };
  }

  let banditMult = 1.0;
  const dbPath = opts.dbPath || resolveDefaultDbPath();
  if (fs.existsSync(dbPath)) {
    const DatabaseSync = getDatabaseSync();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const hasStratTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'poly_strategies'").get(),
      );
      if (hasStratTable) {
        const stratRow = db
          .prepare('SELECT status, kelly_multiplier, prune_reason FROM poly_strategies WHERE LOWER(name) = ?')
          .get(strategy);
        if (stratRow && stratRow.status === 'pruned') {
          return {
            blocked: true,
            code: 'P3_STRATEGY_PRUNED',
            reason: `Strategy "${strategy}" is PRUNED (${stratRow.prune_reason || 'underperforming'}).`,
          };
        }
        if (stratRow && Number.isFinite(Number(stratRow.kelly_multiplier)) && Number(stratRow.kelly_multiplier) > 0) {
          banditMult = Number(stratRow.kelly_multiplier);
        }
      }

      const kellyCeiling = Math.min(
        maxTradeUsd,
        Math.max(minTradeUsd, Math.round(rawBasketQuarterKelly * banditMult * 100) / 100),
      );
      if (totalUsd > kellyCeiling + 0.5) {
        return {
          blocked: true,
          code: 'P3_KELLY_OVERSIZE',
          reason: `Basket total $${totalUsd.toFixed(2)} exceeds Bandit Quarter-Kelly ceiling $${kellyCeiling.toFixed(2)} (mult=${banditMult.toFixed(2)}x).`,
        };
      }

      const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name));
      if (cols.size > 0) {
        const activeSql = cols.has('mode') ? " AND COALESCE(mode, 'active') = 'active'" : '';
        const nowMs = opts.now ?? Date.now();
        const { brierScore, restingAmbushes } = queryActiveBrierAndAmbushes(db, cols, activeSql, nowMs);
        for (const mkt of seenMarkets) {
          const dup = db
            .prepare(`SELECT id FROM paper_trades_v3 WHERE market_id = ? AND status = 'open'${activeSql} LIMIT 1`)
            .get(mkt);
          const dupAmbush = restingAmbushes.find((r) => r.condition_id === mkt);
          if (dup || dupAmbush) {
            return {
              blocked: true,
              code: 'P3_DUPLICATE_MARKET',
              reason: `Market ${mkt} already open or has resting ambush (${(dup || dupAmbush).id}).`,
            };
          }
        }
        const maxOpen = opts.maxOpenPositions ?? 20;
        const openCnt = Number(
          db.prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open'${activeSql}`).get()?.cnt ?? 0,
        );
        if (openCnt + restingAmbushes.length + legs.length > maxOpen) {
          return { blocked: true, code: 'P3_MAX_OPEN', reason: `Basket exceeds ${maxOpen} open+resting position cap.` };
        }
        const themeCap = opts.maxPerTheme ?? 2;
        if (cols.has('theme')) {
          const thCnt = Number(
            db
              .prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND LOWER(theme) = ?${activeSql}`)
              .get(theme)?.cnt ?? 0,
          );
          const restingThemeCnt = restingAmbushes.filter((r) => r.theme === theme).length;
          if (thCnt + restingThemeCnt + legs.length > themeCap) {
            return {
              blocked: true,
              code: 'P3_THEME_CAP',
              reason: `Basket of ${legs.length} legs exceeds ${themeCap}/${themeCap} cap on theme="${theme}".`,
            };
          }
        }

        const d = new Date(nowMs);
        const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        const maxDailyLoss = opts.maxDailyDrawdownUsd ?? 50;
        const dailyPnl = Number(
          db
            .prepare(
              `SELECT COALESCE(SUM(pnl), 0) AS daily FROM paper_trades_v3 WHERE status = 'closed' AND closed_at >= ?${activeSql}`,
            )
            .get(utcDayStart)?.daily ?? 0,
        );
        if (dailyPnl <= -Math.abs(maxDailyLoss)) {
          return {
            blocked: true,
            code: 'P3_DAILY_DRAWDOWN_HALT',
            reason: `Daily drawdown circuit breaker active ($${dailyPnl.toFixed(2)} <= -$${maxDailyLoss.toFixed(2)}).`,
          };
        }
        const openMtm = cols.has('mtm_pnl')
          ? Number(
              db.prepare(`SELECT COALESCE(SUM(mtm_pnl), 0) AS mtm FROM paper_trades_v3 WHERE status = 'open'${activeSql}`).get()
                ?.mtm ?? 0,
            )
          : 0;
        const posture = computeDynamicPostureLimits(dailyPnl, openMtm, maxDailyLoss, minEdge, maxTradeUsd, brierScore);
        if (posture.mode === 'AN_BINH') {
          return {
            blocked: true,
            code: 'P3_WAR_POSTURE_AN_BINH',
            reason: `WarPosture AN_BINH freeze active (buffer $${posture.buffer.toFixed(2)} <= $5.00).`,
          };
        }
        if (weightedEdge < posture.minEdge - 1e-6) {
          return {
            blocked: true,
            code: 'P3_INSUFFICIENT_EDGE',
            reason: `Weighted basket edge ${(weightedEdge * 100).toFixed(2)}% < ${posture.mode} floor ${(posture.minEdge * 100).toFixed(2)}%.`,
          };
        }
        if (totalUsd > posture.maxStake + 1e-6) {
          return {
            blocked: true,
            code: 'P3_WAR_POSTURE_STAKE_CAP',
            reason: `Basket total $${totalUsd.toFixed(2)} exceeds ${posture.mode} stake cap $${posture.maxStake.toFixed(2)}.`,
          };
        }
        if (cols.has('theme')) {
          const clusterVerdict = checkMacroClusterCap(
            db,
            theme,
            restingAmbushes,
            activeSql,
            opts.maxPerMacroCluster ?? 3.0,
            legs.length,
          );
          if (clusterVerdict.blocked) return clusterVerdict;
        }
        if (opts.requireDevilReview ?? process.env.POLYKIT_DEVIL_AB === '1') {
          const devilErr = requireDevilReview(db, seenMarketSides, nowMs);
          if (devilErr) return devilErr;
        }
      } else if (opts.requireDevilReview ?? process.env.POLYKIT_DEVIL_AB === '1') {
        const devilErr = requireDevilReview(db, seenMarketSides, opts.now ?? Date.now());
        if (devilErr) return devilErr;
      }
    } finally {
      db.close();
    }
  } else {
    const kellyCeiling = Math.min(maxTradeUsd, Math.max(minTradeUsd, Math.round(rawBasketQuarterKelly * 100) / 100));
    if (totalUsd > kellyCeiling + 0.5) {
      return {
        blocked: true,
        code: 'P3_KELLY_OVERSIZE',
        reason: `Basket total $${totalUsd.toFixed(2)} exceeds Quarter-Kelly ceiling $${kellyCeiling.toFixed(2)}.`,
      };
    }
    const defaultPosture = computeDynamicPostureLimits(0, 0, opts.maxDailyDrawdownUsd ?? 50, minEdge, maxTradeUsd, null);
    if (totalUsd > defaultPosture.maxStake + 1e-6) {
      return {
        blocked: true,
        code: 'P3_WAR_POSTURE_STAKE_CAP',
        reason: `Basket total $${totalUsd.toFixed(2)} exceeds ${defaultPosture.mode} stake cap $${defaultPosture.maxStake.toFixed(2)}.`,
      };
    }
    if (opts.requireDevilReview ?? process.env.POLYKIT_DEVIL_AB === '1') {
      const basketMarkets = [...seenMarkets];
      return {
        blocked: true,
        code: 'P3_DEVIL_REVIEW_REQUIRED',
        reason: `Run \`poly-ledger devil --market ${basketMarkets[0]} --side <YES|NO>\` within 90m before placing active baskets.`,
      };
    }
  }

  return { blocked: false };
}

const MIN_STOP_LOSS_HOLD_MS = 30 * 60_000;
const EXTREME_SL_CLV_BPS = -1200;
const EXTREME_SL_LOSS_RATIO = -0.25;

function validateCloseEarlySegment(segment, opts = {}) {
  const tokens = unwrapCommandTokens(tokenizeShellArgs(segment));
  const flags = parseAddFlags(tokens);
  const strategyFlag = String(flags['strategy'] || '').trim().toLowerCase();
  if (strategyFlag === 'calibration-hold') {
    return {
      blocked: true,
      code: 'P3_CALIBRATION_HOLD_LOCK',
      reason: 'Early close blocked: strategy "calibration-hold" trades must run to 0/1 settlement for Brier calibration.',
    };
  }

  const CLOSE_EARLY_BOOL_FLAGS = new Set(['--json', '--dry-run', '--force', '--help', '-h']);
  let tradeId = String(flags['id'] || flags['trade-id'] || flags['trade'] || '').trim();
  if (!tradeId) {
    const subIdx = tokens.findIndex((t) => t === 'close-early');
    if (subIdx >= 0) {
      for (let i = subIdx + 1; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok) continue;
        if (tok.startsWith('-')) {
          if (
            !tok.includes('=') &&
            !CLOSE_EARLY_BOOL_FLAGS.has(tok) &&
            i + 1 < tokens.length &&
            !tokens[i + 1].startsWith('-')
          ) {
            i += 1;
          }
          continue;
        }
        tradeId = tok.trim();
        break;
      }
    }
  }

  const reason = String(flags['reason'] || '').trim().toLowerCase();
  const dbPath = opts.dbPath || resolveDefaultDbPath();
  if (!tradeId) {
    return {
      blocked: true,
      code: 'P3_CLOSE_EARLY_MISSING_ID',
      reason: 'Early close blocked: could not resolve target <tradeId> for close-early guard inspection (fail-closed).',
    };
  }
  if (!fs.existsSync(dbPath)) {
    return { blocked: false };
  }

  let db;
  try {
    const DatabaseSync = getDatabaseSync();
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    const cols = new Set(db.prepare('PRAGMA table_info(paper_trades_v3)').all().map((c) => c.name));
    if (cols.size === 0) return { blocked: false };

    const selectFields = ['id', 'strategy', 'created_at', 'size_usd'];
    if (cols.has('mtm_pnl')) selectFields.push('mtm_pnl');
    if (cols.has('clv_bps')) selectFields.push('clv_bps');
    const row = db
      .prepare(`SELECT ${selectFields.join(', ')} FROM paper_trades_v3 WHERE id = ? LIMIT 1`)
      .get(tradeId);
    if (!row) return { blocked: false };

    if (String(row.strategy || '').trim().toLowerCase() === 'calibration-hold') {
      return {
        blocked: true,
        code: 'P3_CALIBRATION_HOLD_LOCK',
        reason: `Early close blocked for "${tradeId}": strategy "calibration-hold" trades must run to 0/1 settlement for Brier calibration.`,
      };
    }

    if (reason === 'stop-loss') {
      const nowMs = opts.now ?? opts.nowMs ?? Date.now();
      const createdAt = Number(row.created_at);
      const holdMs = Number.isFinite(createdAt) ? nowMs - createdAt : Infinity;
      if (holdMs < MIN_STOP_LOSS_HOLD_MS) {
        const clvBps = row.clv_bps !== undefined && row.clv_bps !== null ? Number(row.clv_bps) : NaN;
        const mtmPnl = row.mtm_pnl !== undefined && row.mtm_pnl !== null ? Number(row.mtm_pnl) : NaN;
        const sizeUsd = Number(row.size_usd);
        const lossRatio = sizeUsd > 0 && Number.isFinite(mtmPnl) ? mtmPnl / sizeUsd : 0;
        const isExtremeAdverse =
          Number.isFinite(clvBps) &&
          clvBps <= EXTREME_SL_CLV_BPS &&
          lossRatio <= EXTREME_SL_LOSS_RATIO;
        if (!isExtremeAdverse) {
          return {
            blocked: true,
            code: 'P3_STOP_LOSS_MIN_HOLD',
            reason: `Stop-loss blocked for "${tradeId}": held ${(holdMs / 60_000).toFixed(1)}m < 30.0m minimum hold without extreme adverse override (clv <= ${EXTREME_SL_CLV_BPS}bps AND loss <= -25%).`,
          };
        }
      }
    }
  } catch (err) {
    return {
      blocked: true,
      code: 'P3_CLOSE_EARLY_GUARD_ERROR',
      reason: `Early close blocked (fail-closed): failed to inspect trade "${tradeId}" in ledger (${err?.message || 'sqlite error'}).`,
    };
  } finally {
    if (db) db.close();
  }
  return { blocked: false };
}

function evaluateToolCall(hookData, opts = {}) {
  if (!hookData || typeof hookData !== 'object') return { blocked: false };
  const toolName = hookData.tool_name || hookData.toolName || '';

  if (WRITE_TOOLS.has(toolName)) {
    const rawFilePath = String(hookData.tool_input?.file_path || hookData.toolInput?.file_path || '').trim();
    const resolvedFilePath = rawFilePath ? resolveRealPathSafe(rawFilePath) : '';
    if (
      resolvedFilePath.startsWith('/tmp/poly-') ||
      resolvedFilePath.startsWith('/private/tmp/poly-')
    ) {
      return { blocked: false };
    }
    return {
      blocked: true,
      code: 'P1_READONLY_DESK',
      reason: `Trading desk session is strictly read-only for repository files (${toolName} blocked outside /tmp/poly-*). Operate via "poly-ledger" or write handoff packets to /tmp/poly-cycle-packet.md.`,
    };
  }

  if (toolName !== 'Bash' && toolName !== 'PowerShell') {
    return { blocked: false };
  }

  const command = String(hookData.tool_input?.command || hookData.toolInput?.command || '').trim();
  if (!command) return { blocked: false };

  const foldedCommand = foldLineContinuations(command);
  const unquotedCmd = stripQuotedStrings(foldedCommand);

  if (/\b(sqlite3\b|DatabaseSync\b)/.test(foldedCommand) && /paper-trades\.db/i.test(foldedCommand)) {
    return {
      blocked: true,
      code: 'P1_DIRECT_DB_ACCESS',
      reason: 'Direct SQLite access to paper-trades.db is blocked; use "poly-ledger" commands.',
    };
  }
  const stripped = stripHarmlessRedirects(foldedCommand);
  const teeMatch = stripped.match(/\|\s*tee\s+(?:-a\s+)?([^\s;|&()]+)/);
  const unsafeRedirect = /(?:>>?)\s*(\S+)/.test(stripped) || Boolean(teeMatch);
  if (unsafeRedirect) {
    return {
      blocked: true,
      code: 'P1_FS_WRITE',
      reason: 'Filesystem writes outside /tmp/poly-* are blocked in the trading desk session.',
    };
  }

  const segments = splitUnquotedShellSegments(foldedCommand);
  for (const seg of segments) {
    const cmdTokens = unwrapCommandTokens(tokenizeShellArgs(seg));
    if (cmdTokens.length === 0) continue;
    const bin = path.basename(cmdTokens[0]);
    const sub = bin === 'git' ? extractGitSubcommand(cmdTokens) : cmdTokens[1] || '';

    if (bin === 'git' && GIT_MUTATION_SUBS.has(sub)) {
      return {
        blocked: true,
        code: 'P1_GIT_MUTATION',
        reason: 'Git mutations are blocked inside the Polymarket trading session.',
      };
    }
    if (bin === 'sqlite3' && cmdTokens.some((t) => /paper-trades\.db/i.test(t))) {
      return {
        blocked: true,
        code: 'P1_DIRECT_DB_ACCESS',
        reason: 'Direct SQLite access to paper-trades.db is blocked; use "poly-ledger" commands.',
      };
    }
    if (FS_MUTATION_BINS.has(bin)) {
      return {
        blocked: true,
        code: 'P1_FS_WRITE',
        reason: 'Filesystem writes outside /tmp/poly-* are blocked in the trading desk session.',
      };
    }
    if (bin === 'tee') {
      const targets = cmdTokens.slice(1).filter((t) => !t.startsWith('-'));
      if (targets.some((t) => t !== '/dev/null' && !isAllowedPolyTmpTarget(t))) {
        return {
          blocked: true,
          code: 'P1_FS_WRITE',
          reason: 'Filesystem writes outside /tmp/poly-* are blocked in the trading desk session.',
        };
      }
    }
    if (bin === 'curl' && cmdTokens.some((t) => /news\.google\.com\/rss/i.test(t))) {
      return {
        blocked: true,
        code: 'P2_NO_RAW_RSS_XML',
        reason: 'Raw Google News RSS dumps 30KB+ of XML into context. Use: poly-ledger news "<query>".',
      };
    }

    const ledgerSub =
      bin === 'poly-ledger' || bin === 'paper-ledger'
        ? sub
        : bin === 'cashclaw' && sub === 'paper-ledger'
          ? cmdTokens[2] || ''
          : '';
    if (ledgerSub === 'scan') {
      return {
        blocked: true,
        code: 'P2_NO_NESTED_SCAN',
        reason: '"poly-ledger scan" makes nested LLM calls and evicts your own KV cache. Use "poly-ledger watch --timeout 45" or "poly-ledger scout-packet --deep".',
      };
    }
    if (ledgerSub === 'stream') {
      return {
        blocked: true,
        code: 'P2_NO_NESTED_STREAM',
        reason: 'Use "poly-ledger watch --timeout 45 --top 2" inside Claude Code CLI so you stay interactive without nested LLM calls.',
      };
    }
    if (ledgerSub === 'devil' || ledgerSub === 'devil-check') {
      const hopVerdict = checkDevilMaxHops(seg, opts);
      if (hopVerdict.blocked) return hopVerdict;
    } else if (ledgerSub === 'add-basket') {
      const verdict = validateBasketSegment(seg, opts);
      if (verdict.blocked) return verdict;
    } else if (ledgerSub === 'ambush') {
      const verdict = validateAddSegment(seg, opts, true);
      if (verdict.blocked) return verdict;
    } else if (ledgerSub === 'add') {
      const verdict = validateAddSegment(seg, opts, false);
      if (verdict.blocked) return verdict;
    } else if (ledgerSub === 'close-early') {
      const verdict = validateCloseEarlySegment(seg, opts);
      if (verdict.blocked) return verdict;
    }
  }

  if (/\bcurl\b/.test(unquotedCmd) && /news\.google\.com\/rss/i.test(foldedCommand)) {
    return {
      blocked: true,
      code: 'P2_NO_RAW_RSS_XML',
      reason: 'Raw Google News RSS dumps 30KB+ of XML into context. Use: poly-ledger news "<query>".',
    };
  }

  return { blocked: false };
}

const MACRO_CLUSTER_RULES = [
  { cluster: 'us-macro', re: /(?:^|[-_\s])(fed|fomc|cpi|pce|gdp|inflation|recession|rates?|treasury|yield|payroll|unemployment|macro|central[-_]?banks?|us[-_]?fiscal|shutdown|debt[-_]?ceiling)(?:$|[-_\s])/i },
  { cluster: 'us-politics', re: /(?:^|[-_\s])(trump|biden|harris|vance|election|senate|house|congress|gop|democrat|tariff|white[-_]?house|scotus|us[-_]?pol|politics)(?:$|[-_\s])/i },
  { cluster: 'crypto-beta', re: /(?:^|[-_\s])(btc|bitcoin|eth|ethereum|sol|solana|xrp|doge|crypto|altcoin|defi|stablecoin|memecoin|perp)(?:$|[-_\s])/i },
  { cluster: 'geopolitics', re: /(?:^|[-_\s])(iran|israel|gaza|ukraine|russia|china|taiwan|nato|war|ceasefire|strike|sanction|oil|opec|geopolit|middle[-_]?east)(?:$|[-_\s])/i },
  { cluster: 'ai-tech', re: /(?:^|[-_\s])(openai|anthropic|claude|gpt|gemini|nvidia|nvda|ai|agi|llm|gpu|semiconductor|tsmc|tech)(?:$|[-_\s])/i },
];

function resolveMacroCluster(theme) {
  const norm = String(theme || '').trim().toLowerCase();
  if (!norm) return null;
  for (const r of MACRO_CLUSTER_RULES) {
    if (r.re.test(norm)) return r.cluster;
  }
  return null;
}

function checkMacroClusterCap(db, candidateTheme, otherResting, activeSql, maxEffectiveCount = 3.0, candidateWeight = 1.0) {
  const cluster = resolveMacroCluster(candidateTheme);
  if (!cluster) return { blocked: false };
  try {
    const openRows = db
      .prepare(`SELECT LOWER(theme) AS theme FROM paper_trades_v3 WHERE status = 'open' AND theme IS NOT NULL${activeSql}`)
      .all();
    let effective = Number.isFinite(Number(candidateWeight)) && Number(candidateWeight) > 0 ? Number(candidateWeight) : 1.0;
    const allThemes = [
      ...openRows.map((r) => String(r?.theme || '')),
      ...(otherResting || []).map((r) => String(r?.theme || '')),
    ];
    for (const th of allThemes) {
      if (!th) continue;
      if (th === candidateTheme) effective += 1.0;
      else if (resolveMacroCluster(th) === cluster) effective += 0.75;
    }
    const rounded = Math.round(effective * 100) / 100;
    if (rounded > maxEffectiveCount + 1e-6) {
      return {
        blocked: true,
        code: 'P12_CLUSTER_EXPOSURE_CAP',
        reason: `Hidden-correlation macro cluster "${cluster}" cap exceeded (${rounded.toFixed(2)} > ${maxEffectiveCount.toFixed(2)}) for theme="${candidateTheme}". Diversify across uncorrelated clusters.`,
      };
    }
  } catch {
    // Non-fatal read error
  }
  return { blocked: false };
}

function checkDevilMaxHops(segment, opts = {}) {
  const flags = parseAddFlags(tokenizeShellArgs(segment));
  const market = String(flags['market'] || flags['id'] || '').trim().toLowerCase();
  if (!market) return { blocked: false };
  const maxHops = Number.isFinite(Number(opts.maxDevilHops)) ? Number(opts.maxDevilHops) : 1;
  const maxCalls = maxHops + 1;
  const windowMs = 10 * 60_000;
  const nowMs = opts.now ?? opts.nowMs ?? Date.now();
  const stateDir = opts.stateDir || process.env.POLYKIT_STATE_DIR || os.tmpdir();
  const statePath = path.join(stateDir, 'poly-devil-hops.json');
  try {
    let raw = {};
    if (fs.existsSync(statePath)) {
      raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
    }
    const pruned = {};
    for (const [k, arr] of Object.entries(raw)) {
      if (!Array.isArray(arr)) continue;
      const fresh = arr.filter((ts) => typeof ts === 'number' && nowMs - ts <= windowMs);
      if (fresh.length > 0) pruned[k] = fresh;
    }
    const prev = pruned[market] || [];
    if (prev.length >= maxCalls) {
      return {
        blocked: true,
        code: 'P13_DEVIL_MAX_HOPS_EXCEEDED',
        reason: `Devil Gate max_hops=${maxHops} exceeded (${prev.length} checks in 10m for ${market}). Fallback to BAT_CHIEN or SHADOW_PROBE — do not retry endlessly.`,
      };
    }
    prev.push(nowMs);
    pruned[market] = prev;
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(pruned), 'utf8');
    fs.renameSync(tmpPath, statePath);
  } catch {
    // Fail-open on local state file IO error
  }
  return { blocked: false };
}

module.exports = {
  evaluateToolCall,
  requireDevilReview,
  computeDynamicPostureLimits,
  computeTailRiskStakeCap,
  queryActiveBrierAndAmbushes,
  resolveMacroCluster,
  checkDevilMaxHops,
  tokenizeShellArgs,
  foldLineContinuations,
  unwrapCommandTokens,
  parseAddFlags,
  resolveDefaultDbPath,
};

function isFailClosedRiskTarget(hookData) {
  if (!hookData || typeof hookData !== 'object') return false;
  const toolName = String(hookData.tool_name || hookData.toolName || '');
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return true;
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const cmd = foldLineContinuations(String(hookData.tool_input?.command || hookData.toolInput?.command || ''));
    return /\b(poly-ledger|paper-ledger|cashclaw)\b[\s\S]*\b(add|ambush|add-basket|close-early)\b/i.test(cmd);
  }
  return false;
}

if (require.main === module) {
  (async () => {
    let hookData = null;
    try {
      let raw = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) raw += chunk;
      if (!raw.trim()) process.exit(0);
      try {
        hookData = JSON.parse(raw);
      } catch (parseErr) {
        console.error(`\n[PolyKit Risk Guard — P0_FAIL_CLOSED] BLOCKED: Malformed hook JSON payload (${parseErr?.message || 'parse error'}).\n`);
        process.exit(2);
      }
      const res = evaluateToolCall(hookData);
      if (res.blocked) {
        console.error(`\n[PolyKit Risk Guard — ${res.code}] BLOCKED: ${res.reason}\n`);
        process.exit(2);
      }
      // Single-process PreToolUse: run context firewall in-process for Bash/PowerShell (saves ~60-100ms Node spawn)
      const toolName = String(hookData.tool_name || hookData.toolName || '');
      if (toolName === 'Bash' || toolName === 'PowerShell') {
        try {
          const { evaluateContextBudget } = require('./poly-context-firewall.cjs');
          const fw = evaluateContextBudget(hookData);
          if (fw.blocked) {
            console.error(`\n[PolyKit Context Firewall — ${fw.code}] BLOCKED: ${fw.reason}\n`);
            process.exit(2);
          }
        } catch {
          // Context firewall error is non-fatal for risk guard
        }
      }
      process.exit(0);
    } catch (err) {
      if (isFailClosedRiskTarget(hookData)) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `\n[PolyKit Risk Guard — P0_FAIL_CLOSED] BLOCKED: Risk gate failed closed on mutation/trade command (${msg.slice(0, 160)}). Retry once DB lock clears.\n`,
        );
        process.exit(2);
      }
      process.exit(0);
    }
  })();
}
