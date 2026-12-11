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
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function resolveDefaultDbPath() {
  if (process.env.PAPER_TRADES_DB) return path.resolve(process.env.PAPER_TRADES_DB);
  const root = process.env.POLYKIT_REPO_ROOT || process.env.CK_PROJECT_ROOT || process.cwd();
  return path.resolve(root, 'data', 'paper-trades.db');
}

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function tokenizeShellArgs(segment) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    if (m[1] !== undefined) tokens.push(m[1].replace(/\\(["\\$`])/g, '$1'));
    else if (m[2] !== undefined) tokens.push(m[2]);
    else if (m[3] !== undefined) tokens.push(m[3]);
  }
  return tokens;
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

function splitUnquotedShellSegments(cmd) {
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
      if (ch === ';' || ch === '\n') {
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
  const resolved = path.resolve(cleaned);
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

function validateAddSegment(segment, opts) {
  const tokens = tokenizeShellArgs(segment);
  const flags = parseAddFlags(tokens);

  const market = (flags['market'] || '').trim();
  const side = (flags['side'] || '').trim().toUpperCase();
  const size = Number(flags['size']);
  const price = Number(flags['price']);
  const confidence = flags['confidence'] !== undefined ? Number(flags['confidence']) : NaN;
  const prob = flags['prob'] !== undefined ? Number(flags['prob']) : NaN;
  const theme = (flags['theme'] || '').trim().toLowerCase();
  const thesis = (flags['thesis'] || '').trim();
  const mode = (flags['mode'] || 'active').trim().toLowerCase();
  const strategy = (flags['strategy'] || 'manual').trim().toLowerCase();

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
  if (!Number.isFinite(price) || price <= 0.01 || price >= 0.99) {
    return {
      blocked: true,
      code: 'P3_INVALID_PRICE',
      reason: `--price must be executable cost per share in (0.01, 0.99) (got "${flags['price'] || ''}"). Use effPrice from "poly-ledger inspect".`,
    };
  }

  const pWin = side === 'YES' ? prob : 1 - prob;
  const netEdge = pWin - price;
  const minEdge = opts.minEdge ?? 0.05;
  if (netEdge < minEdge - 1e-6) {
    return {
      blocked: true,
      code: 'P3_INSUFFICIENT_EDGE',
      reason: `Net edge ${(netEdge * 100).toFixed(2)}% < required ${(minEdge * 100).toFixed(2)}% (side=${side}, pWin=${pWin.toFixed(4)}, effPrice=${price.toFixed(4)}).`,
    };
  }

  const bankroll = opts.bankrollUsd ?? 1000;
  const maxTradeUsd = opts.maxTradeUsd ?? 50;
  const minTradeUsd = opts.minTradeUsd ?? 10;
  const fullKelly = (pWin - price) / (1 - price);
  const rawQuarterKelly = bankroll * 0.25 * fullKelly;

  if (!Number.isFinite(size) || size < minTradeUsd || size > maxTradeUsd) {
    return {
      blocked: true,
      code: 'P3_SIZE_BOUNDS',
      reason: `--size $${flags['size']} outside allowed bounds [$${minTradeUsd}, $${maxTradeUsd}].`,
    };
  }

  let banditMult = 1.0;
  const dbPath = opts.dbPath || resolveDefaultDbPath();
  if (fs.existsSync(dbPath)) {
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
          const dup = db
            .prepare(`SELECT id FROM paper_trades_v3 WHERE market_id = ? AND status = 'open'${activeSql} LIMIT 1`)
            .get(market);
          if (dup) {
            return {
              blocked: true,
              code: 'P3_DUPLICATE_MARKET',
              reason: `Market ${market} already has an open active position (${dup.id}).`,
            };
          }

          const maxOpen = opts.maxOpenPositions ?? 20;
          const openRow = db
            .prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open'${activeSql}`)
            .get();
          if (Number(openRow?.cnt ?? 0) >= maxOpen) {
            return {
              blocked: true,
              code: 'P3_MAX_OPEN',
              reason: `Portfolio open position limit (${maxOpen}/${maxOpen}) reached.`,
            };
          }

          const themeCap = opts.maxPerTheme ?? 2;
          if (cols.has('theme')) {
            const thRow = db
              .prepare(`SELECT COUNT(*) AS cnt FROM paper_trades_v3 WHERE status = 'open' AND LOWER(theme) = ?${activeSql}`)
              .get(theme);
            if (Number(thRow?.cnt ?? 0) >= themeCap) {
              return {
                blocked: true,
                code: 'P3_THEME_CAP',
                reason: `Correlation theme cap (${themeCap}/${themeCap}) reached for theme="${theme}". Diversify into an uncorrelated catalyst.`,
              };
            }
          }

          const nowMs = opts.now ?? Date.now();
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
        }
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
  }

  return { blocked: false };
}

function evaluateToolCall(hookData, opts = {}) {
  if (!hookData || typeof hookData !== 'object') return { blocked: false };
  const toolName = hookData.tool_name || hookData.toolName || '';

  if (WRITE_TOOLS.has(toolName)) {
    const rawFilePath = String(hookData.tool_input?.file_path || hookData.toolInput?.file_path || '').trim();
    const resolvedFilePath = rawFilePath ? path.resolve(rawFilePath) : '';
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

  const unquotedCmd = stripQuotedStrings(command);

  if (/\bgit\s+(commit|push|reset|checkout|rebase|merge|stash|clean|am|apply)\b/.test(unquotedCmd)) {
    return {
      blocked: true,
      code: 'P1_GIT_MUTATION',
      reason: 'Git mutations are blocked inside the Polymarket trading session.',
    };
  }
  if (/\b(sqlite3\b|DatabaseSync\b)/.test(command) && /paper-trades\.db/i.test(command)) {
    return {
      blocked: true,
      code: 'P1_DIRECT_DB_ACCESS',
      reason: 'Direct SQLite access to paper-trades.db is blocked; use "poly-ledger" commands.',
    };
  }
  const stripped = stripHarmlessRedirects(command);
  const teeMatch = stripped.match(/\|\s*tee\s+(?:-a\s+)?([^\s;|&()]+)/);
  const unsafeRedirect = /(?:>>?)\s*(\S+)/.test(stripped) || Boolean(teeMatch);
  if (/(?:^|[;\n&|(`]\s*)(?:rm|mv|cp|chmod|chown)\s+/.test(stripped) || unsafeRedirect) {
    return {
      blocked: true,
      code: 'P1_FS_WRITE',
      reason: 'Filesystem writes outside /tmp/poly-* are blocked in the trading desk session.',
    };
  }

  if (/\b(?:poly-ledger|paper-ledger)\s+scan\b/.test(unquotedCmd)) {
    return {
      blocked: true,
      code: 'P2_NO_NESTED_SCAN',
      reason: '"poly-ledger scan" makes nested LLM calls and evicts your own KV cache. Use "poly-ledger watch --timeout 45" or "poly-ledger scout-packet --deep".',
    };
  }
  if (/\b(?:poly-ledger|paper-ledger)\s+stream\b/.test(unquotedCmd)) {
    return {
      blocked: true,
      code: 'P2_NO_NESTED_STREAM',
      reason: 'Use "poly-ledger watch --timeout 45 --top 2" inside Claude Code CLI so you stay interactive without nested LLM calls.',
    };
  }
  if (/\bcurl\b/.test(unquotedCmd) && /news\.google\.com\/rss/i.test(command)) {
    return {
      blocked: true,
      code: 'P2_NO_RAW_RSS_XML',
      reason: 'Raw Google News RSS dumps 30KB+ of XML into context. Use: poly-ledger news "<query>".',
    };
  }

  const segments = splitUnquotedShellSegments(command);
  for (const seg of segments) {
    if (/\b(?:poly-ledger|paper-ledger)\s+add\b/.test(stripQuotedStrings(seg))) {
      const verdict = validateAddSegment(seg, opts);
      if (verdict.blocked) return verdict;
    }
  }

  return { blocked: false };
}

if (require.main === module) {
  (async () => {
    try {
      let raw = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) raw += chunk;
      if (!raw.trim()) process.exit(0);
      let hookData;
      try {
        hookData = JSON.parse(raw);
      } catch {
        process.exit(0);
      }
      const res = evaluateToolCall(hookData);
      if (res.blocked) {
        console.error(`\n[PolyKit Risk Guard — ${res.code}] BLOCKED: ${res.reason}\n`);
        process.exit(2);
      }
      process.exit(0);
    } catch {
      process.exit(0);
    }
  })();
} else {
  module.exports = { evaluateToolCall, tokenizeShellArgs, parseAddFlags, resolveDefaultDbPath };
}
