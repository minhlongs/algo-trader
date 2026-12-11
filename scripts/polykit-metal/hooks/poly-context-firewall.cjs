#!/usr/bin/env node
'use strict';
process.removeAllListeners('warning');

/**
 * poly-context-firewall.cjs — Clean-Room PreToolUse Context Budget Guard (<=250 LOC).
 *
 * Protects 1-slot Metal KV cache from >16KB file dumps, noisy ledger --json floods,
 * unbounded HTTP fetches, recursive home/root filesystem scans, and blocking streams.
 * Exit 2 blocks tool execution; exit 0 allows it.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { foldLineContinuations, tokenizeShellArgs, unwrapCommandTokens } = require('./poly-risk-guard.cjs');

const MAX_FILE_DUMP_BYTES = 16 * 1024;
const BOUNDED_FILTER_BINS = new Set(['head', 'tail', 'grep', 'rg', 'wc', 'jq', 'cut', 'sort', 'uniq', 'awk', 'sed']);
const FILE_DUMP_BINS = new Set(['cat', 'less', 'more', 'bat']);
const LEDGER_JSON_FLOOD_SUBS = new Set(['list', 'radar', 'alpha', 'strategies', 'scorecard', 'fair-values']);

function splitOutsideQuotes(text, isSep) {
  const parts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !inSingle && i + 1 < text.length) { cur += ch + text[++i]; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; cur += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; cur += ch; continue; }
    const skip = !inSingle && !inDouble ? isSep(text, i) : 0;
    if (skip > 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      i += skip - 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function splitPipelines(rawCmd) {
  const cmd = foldLineContinuations(rawCmd);
  const rawPipes = splitOutsideQuotes(cmd, (s, i) => {
    if (s[i] === ';' || s[i] === '\n' || s[i] === '(' || s[i] === ')' || s[i] === '`') return 1;
    if ((s[i] === '&' && s[i + 1] === '&') || (s[i] === '|' && s[i + 1] === '|')) return 2;
    return 0;
  });
  return rawPipes
    .map((p) => splitOutsideQuotes(p, (s, i) => (s[i] === '|' ? (s[i + 1] === '&' ? 2 : 1) : 0)))
    .filter((stages) => stages.length > 0);
}

function isPolyTmpFile(rawTarget) {
  const cleaned = String(rawTarget || '').trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const resolved = path.resolve(cleaned);
  return resolved.startsWith('/tmp/poly-') || resolved.startsWith('/private/tmp/poly-');
}

function stageWritesPolyTmp(rawStage, cmdTokens) {
  const unquoted = String(rawStage || '').replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  for (const m of unquoted.matchAll(/(?:>>?)\s*([^\s;|&]+)/g)) {
    if (isPolyTmpFile(m[1])) return true;
  }
  for (let i = 0; i < cmdTokens.length; i++) {
    const t = cmdTokens[i];
    if (t === '-o' || t === '-O' || t === '--output' || t === '--out') {
      if (isPolyTmpFile(cmdTokens[i + 1])) return true;
    } else if (/^(?:-o|-O|--output=|--out=)(.+)$/.test(t) && isPolyTmpFile(t.replace(/^(?:-o|-O|--output=|--out=)/, ''))) {
      return true;
    }
  }
  return false;
}

const hasFollowFlag = (tokens) => tokens.some((t) => t === '--follow' || /^-[A-Za-z]*[fF][A-Za-z]*$/.test(t));

function hasBoundedLaterStage(parsedStages, idx) {
  return parsedStages.slice(idx + 1).some(({ bin, tokens }) => BOUNDED_FILTER_BINS.has(bin) && !(bin === 'tail' && hasFollowFlag(tokens)));
}

function stripRedirTargets(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (/^\d*(?:>>?|>&)$/.test(tokens[i])) { i++; continue; }
    if (/^\d*>>?.+/.test(tokens[i])) continue;
    out.push(tokens[i]);
  }
  return out;
}

function extractFlagNum(tokens, flagName) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flagName && tokens[i + 1] !== undefined) return Number(tokens[i + 1]);
    if (tokens[i].startsWith(`${flagName}=`)) return Number(tokens[i].slice(flagName.length + 1));
  }
  return NaN;
}

function parseSleepSeconds(raw) {
  const m = String(raw || '').trim().match(/^(\d+(?:\.\d+)?)([smhd])?$/i);
  if (!m) return NaN;
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()] || 1;
  return Number(m[1]) * mult;
}

function resolveLedgerSub(cmdTokens, bin) {
  const sub = cmdTokens[1] || '';
  if (bin === 'poly-ledger' || bin === 'paper-ledger') return { sub, startIdx: 2 };
  if (bin === 'cashclaw' && sub === 'paper-ledger') return { sub: cmdTokens[2] || '', startIdx: 3 };
  if (bin === 'node') {
    const plIdx = cmdTokens.findIndex((t, i) => i > 0 && t === 'paper-ledger');
    if (plIdx >= 1) return { sub: cmdTokens[plIdx + 1] || '', startIdx: plIdx + 2 };
  }
  return { sub: '', startIdx: 0 };
}

function evaluateStage(rawStage, cmdTokens, bounded, cwd, depth = 0) {
  if (cmdTokens.length === 0) return { blocked: false };
  const bin = path.basename(cmdTokens[0]);

  if (depth < 3) {
    let nestedCmd = '';
    if (bin === 'eval') nestedCmd = cmdTokens.slice(1).join(' ');
    else if (['sh', 'bash', 'zsh', 'dash'].includes(bin)) {
      const cIdx = cmdTokens.findIndex((t, i) => i > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(t));
      if (cIdx >= 1 && cmdTokens[cIdx + 1]) nestedCmd = cmdTokens[cIdx + 1];
    }
    if (nestedCmd) {
      const nestedVerdict = evaluateContextBudget(
        { tool_name: 'Bash', tool_input: { command: nestedCmd } },
        { cwd, depth: depth + 1 },
      );
      if (nestedVerdict.blocked) return nestedVerdict;
    }
  }

  if ((bin === 'tail' && hasFollowFlag(cmdTokens)) || bin === 'watch' || bin === 'yes' || (bin === 'sleep' && parseSleepSeconds(cmdTokens[1]) > 90)) {
    return { blocked: true, code: 'F5_BLOCKING_STREAM', reason: `"${bin}" blocks an interactive 1-slot session indefinitely. Use bounded checks (e.g. "poly-ledger watch --timeout 35" or "tail -n 60").` };
  }

  if (FILE_DUMP_BINS.has(bin) && !bounded) {
    for (const fileArg of stripRedirTargets(cmdTokens.slice(1)).filter((t) => !t.startsWith('-'))) {
      const targetPath = path.isAbsolute(fileArg) ? fileArg : path.resolve(cwd, fileArg);
      try {
        const st = fs.statSync(targetPath);
        if (st.isFile() && st.size > MAX_FILE_DUMP_BYTES) {
          return { blocked: true, code: 'F1_LARGE_FILE_DUMP', reason: `File "${fileArg}" is ${Math.round(st.size / 1024)}KB (>16KB limit) without a line bound. Use "${bin} ${fileArg} | head -n 80" or pipe to grep/tail.` };
        }
      } catch { /* Non-existent or non-local path allowed */ }
    }
  }

  const { sub: ledgerSub } = resolveLedgerSub(cmdTokens, bin);
  if (ledgerSub && !bounded) {
    if (ledgerSub === 'list') {
      const lim = extractFlagNum(cmdTokens, '--limit');
      if (Number.isFinite(lim) && lim > 25) {
        return { blocked: true, code: 'F2_LEDGER_FLOOD', reason: `"${bin} list --limit ${lim}" exceeds 25 rows without a pipe bound. Use "--limit 12" or pipe "| head -n 40".` };
      }
    }
    if (LEDGER_JSON_FLOOD_SUBS.has(ledgerSub) && cmdTokens.includes('--json')) {
      return { blocked: true, code: 'F2_LEDGER_FLOOD', reason: `"${bin} ${ledgerSub} --json" floods 1-slot KV context. Drop "--json" for compact text or pipe "| jq '.[:5]'".` };
    }
  }

  if ((bin === 'curl' || bin === 'wget') && !bounded) {
    return { blocked: true, code: 'F3_UNBOUNDED_HTTP', reason: `Unbounded "${bin}" output can flood context. Pipe through "| jq '.data[:5]'" / "| head -n 60" or save with "-o /tmp/poly-http.json".` };
  }

  if (bin === 'find' && !bounded) {
    const home = os.homedir();
    const roots = stripRedirTargets(cmdTokens.slice(1)).filter((t) => !t.startsWith('-'));
    const touchesRootOrHome = roots.some((r) => {
      if (r === '/' || r === '~' || r === '~/' || r === '$HOME' || r === '${HOME}') return true;
      const expanded = r.startsWith('~/') ? path.join(home, r.slice(2)) : path.resolve(cwd, r);
      return expanded === home || expanded === '/';
    });
    if (touchesRootOrHome) {
      return { blocked: true, code: 'F4_RECURSIVE_SCAN', reason: '"find" over root or home traverses too many paths. Narrow the directory and pipe "| head -n 50".' };
    }
  }

  if (((bin === 'grep' && cmdTokens.some((t) => /^-[A-Za-z]*[rR]/.test(t) || t === '--recursive')) || bin === 'rg') && !bounded) {
    const hasSummary = cmdTokens.some((t) => ['-l', '-c', '--files-with-matches', '--count'].includes(t) || /^-[A-Za-z]*[lc]/.test(t));
    if (!hasSummary) {
      return { blocked: true, code: 'F4_RECURSIVE_SCAN', reason: `Unbounded recursive "${bin}" without "-l", "-c", or "| head -n 60" risks flooding context.` };
    }
  }

  return { blocked: false };
}

function evaluateContextBudget(hookData, opts = {}) {
  if (!hookData || typeof hookData !== 'object') return { blocked: false };
  const toolName = hookData.tool_name || hookData.toolName || '';
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return { blocked: false };
  const command = String(hookData.tool_input?.command || hookData.toolInput?.command || '').trim();
  if (!command) return { blocked: false };

  const cwd = opts.cwd || process.env.POLYKIT_REPO_ROOT || process.cwd();
  const depth = opts.depth || 0;
  const pipelines = splitPipelines(command);
  for (const rawStages of pipelines) {
    const parsed = rawStages.map((raw) => {
      const tokens = unwrapCommandTokens(tokenizeShellArgs(raw));
      return { raw, tokens, bin: tokens[0] ? path.basename(tokens[0]) : '' };
    });
    for (let idx = 0; idx < parsed.length; idx++) {
      const st = parsed[idx];
      const bounded = hasBoundedLaterStage(parsed, idx) || stageWritesPolyTmp(st.raw, st.tokens);
      const verdict = evaluateStage(st.raw, st.tokens, bounded, cwd, depth);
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
      const res = evaluateContextBudget(JSON.parse(raw));
      if (res.blocked) {
        console.error(`\n[PolyKit Context Firewall — ${res.code}] BLOCKED: ${res.reason}\n`);
        process.exit(2);
      }
      process.exit(0);
    } catch {
      process.exit(0);
    }
  })();
} else {
  module.exports = { evaluateContextBudget, splitPipelines };
}
