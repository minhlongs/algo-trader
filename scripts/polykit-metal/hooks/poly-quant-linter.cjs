#!/usr/bin/env node
'use strict';
process.removeAllListeners('warning');

/**
 * poly-quant-linter.cjs — Clean-Room Quant Behavior Linter for Stop Relay (<=180 LOC).
 *
 * Audits assistant turn outputs deterministically (0 LLM calls):
 *   L1_OPEN_QUESTION  (block, <=1 retry): catches open questions ending a cycle
 *   L2_MISSING_SUMMARY (advisory): expects >=3 of Chiến Thế, Quân Lệnh, Scorecard, NextMode
 *   L3_IGNORED_THU_QUAN (advisory): packet flagged Thu Quân without close-early or [HOLD
 *   L4_ZERO_STREAK     (advisory): consecutiveZeroTradeTurns >= 20 suggests shadow probe
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_JSONL_BYTES = 512 * 1024;
const OPEN_QUESTION_PHRASE_RE = /b[aạ]n c[oó] mu[oố]n|anh c[oó] mu[oố]n|should I|do you want|would you like/i;
const SUMMARY_LABELS = ['Chiến Thế', 'Quân Lệnh', 'Scorecard', 'NextMode'];

function hasOpenQuestion(lastMessage) {
  const tail = String(lastMessage || '').slice(-400);
  if (!tail) return false;
  if (OPEN_QUESTION_PHRASE_RE.test(tail)) return true;
  const cleanedLines = tail
    .replace(/https?:\/\/\S+/g, '')
    .replace(/`[^`\n]*\?[^`\n]*`/g, '')
    .replace(/"[^"\n]*\?[^"\n]*"/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = cleanedLines[cleanedLines.length - 1] || '';
  return /(?:^|[.!?\s])[^\n?]{3,}\?$/.test(lastLine);
}

function lintCycle({ lastMessage = '', handoff = null, packetText = '', lintRetries = 0 } = {}) {
  const msg = String(lastMessage || '');
  const pkt = String(packetText || '');
  const findings = [];

  if (hasOpenQuestion(msg)) {
    findings.push({
      code: 'L1_OPEN_QUESTION',
      severity: 'block',
      note: 'Do not end with an open question; execute RecommendedNextMode automatically and finish with `poly-ledger handoff --write`.',
    });
  }

  const labelHits = SUMMARY_LABELS.filter((lbl) => msg.toLowerCase().includes(lbl.toLowerCase())).length;
  if (msg.trim().length > 0 && labelHits < 3) {
    findings.push({
      code: 'L2_MISSING_SUMMARY',
      severity: 'advisory',
      note: 'Emit the 4-line summary (`Chiến Thế`, `Quân Lệnh`, `Scorecard`, `NextMode`).',
    });
  }

  if (/^Thu Quân\b/im.test(pkt) && !/\bclose-early\b/i.test(msg) && !/\[HOLD\b/i.test(msg)) {
    findings.push({
      code: 'L3_IGNORED_THU_QUAN',
      severity: 'advisory',
      note: 'Packet flagged `Thu Quân` targets — close losers (`close-early`) or log `[HOLD <id>: reason]`.',
    });
  }

  if (Number(handoff?.consecutiveZeroTradeTurns ?? 0) >= 20) {
    findings.push({
      code: 'L4_ZERO_STREAK',
      severity: 'advisory',
      note: 'run one $0-risk shadow probe (`add --mode shadow --size 25`) on the best non-vetoed candidate to keep learning',
    });
  }

  const blocking = findings.find((f) => f.severity === 'block');
  const blockReason =
    blocking && Number(lintRetries || 0) < 1
      ? `[POLYKIT LINT — ${blocking.code}] ${blocking.note}`
      : null;

  return { findings, blockReason };
}

function appendLintRecord(stateDir, record) {
  if (!stateDir) return;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // Non-fatal
  }
  const filePath = path.join(stateDir, 'quant-linter.jsonl');
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > MAX_JSONL_BYTES) {
      fs.renameSync(filePath, `${filePath}.1`);
    }
  } catch {
    // Non-fatal rotation error
  }
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal
  }
}

module.exports = { lintCycle, appendLintRecord, hasOpenQuestion };
