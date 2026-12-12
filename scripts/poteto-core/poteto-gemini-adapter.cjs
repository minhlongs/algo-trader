#!/usr/bin/env node
'use strict';
/**
 * poteto-gemini-adapter.cjs — Antigravity (~/.gemini/settings.json) bridge to poteto-core.
 * Modes: before (BeforeTool), after (AfterTool), subagent-stop (SubagentStop).
 */
const fs = require('node:fs');
const { evaluatePreTool } = require('./repeat-loop-breaker.cjs');
const { handleHookEvent } = require('./sha-review-gate.cjs');

const mode = String(process.argv[2] || 'before').toLowerCase();

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  const payload = JSON.parse(raw);

  if (mode === 'before') {
    const res = evaluatePreTool(payload);
    if (res.blocked) {
      process.stderr.write(`[POTETO-ANTIGRAVITY ${res.code}] ${res.reason}\n`);
      process.exit(2);
    }
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const event = mode === 'subagent-stop' ? 'SubagentStop' : 'PostToolUse';
  handleHookEvent(payload, { event });
  process.stdout.write('{}\n');
  process.exit(0);
} catch (err) {
  if (mode === 'before') {
    process.stderr.write(`[POTETO-ANTIGRAVITY FAIL-CLOSED] ${err?.message || err}\n`);
    process.exit(2);
  }
  process.stdout.write('{}\n');
  process.exit(0);
}
