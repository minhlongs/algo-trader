/**
 * qk-alert.mjs — QuantKit alert dispatcher with cooldown dedup, 0600 Telegram config,
 * JSONL audit log, and best-effort macOS notification (zero external deps).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const ALERT_EVENTS = Object.freeze([
  'BUG_P0',
  'DAEMON_CRASH',
  'KILL_SWITCH',
  'RECONCILE_DRIFT',
  'DRAWDOWN_BREACH',
  'LICENSE_EXPIRY',
]);

function defaultStateDir(env = process.env) {
  return env.QUANTKIT_STATE_DIR || path.join(env.HOME || os.homedir(), '.local', 'share', 'quantkit');
}

function defaultConfigPath(env = process.env) {
  return env.QUANTKIT_ALERT_CONFIG || path.join(env.HOME || os.homedir(), '.config', 'quantkit', 'alert.json');
}

function sanitizeText(text) {
  return String(text ?? '')
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 500);
}

export function loadAlertConfig(configPath, env = process.env) {
  const target = path.resolve(configPath || defaultConfigPath(env));
  if (!fs.existsSync(target)) {
    return { ok: false, reason: 'missing', config: null };
  }
  const stat = fs.statSync(target);
  const permBits = stat.mode & 0o777;
  if ((permBits & 0o077) !== 0) {
    return {
      ok: false,
      reason: 'insecure_permissions',
      mode: permBits.toString(8).padStart(4, '0'),
      config: null,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    const token = typeof raw?.telegramBotToken === 'string' ? raw.telegramBotToken.trim() : '';
    const chatId = raw?.telegramChatId != null ? String(raw.telegramChatId).trim() : '';
    if (!token || !chatId) {
      return { ok: false, reason: 'invalid_config', config: null };
    }
    return { ok: true, reason: 'ok', config: { telegramBotToken: token, telegramChatId: chatId } };
  } catch {
    return { ok: false, reason: 'parse_error', config: null };
  }
}

function readAlertState(stateFile) {
  if (!fs.existsSync(stateFile)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAlertState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, stateFile);
}

export async function sendAlert({
  event,
  message = '',
  dedupKey = null,
  isTest = false,
  cooldownSec = 300,
  stateDir,
  configPath,
  fetchImpl = globalThis.fetch,
  execFileSyncImpl = execFileSync,
  env = process.env,
  platform = process.platform,
  nowMs = Date.now(),
} = {}) {
  if (!ALERT_EVENTS.includes(event)) {
    return { ok: false, reason: `unsupported_event:${event}`, deduplicated: false };
  }

  const dir = stateDir || defaultStateDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, 'alert-state.json');
  const logPath = path.join(dir, 'alerts.jsonl');

  const bypassCooldown = isTest || event === 'KILL_SWITCH';
  const state = readAlertState(stateFile);
  const safeKey = dedupKey ? sanitizeText(dedupKey).slice(0, 120) : null;
  const stateKey = safeKey ? `${event}:${safeKey}` : event;
  const lastMs = Number(state[stateKey] || 0);

  if (!bypassCooldown && lastMs > 0 && nowMs - lastMs < cooldownSec * 1000) {
    return {
      ok: true,
      deduplicated: true,
      event,
      dedupKey: safeKey,
      telegramSent: false,
      telegramStatus: 'deduplicated',
      osascriptSent: false,
      logPath,
    };
  }

  state[stateKey] = nowMs;
  writeAlertState(stateFile, state);

  const safeMsg = sanitizeText(message || `${event} triggered`);
  const record = {
    ts: new Date(nowMs).toISOString(),
    event,
    dedupKey: safeKey,
    message: safeMsg,
    isTest: Boolean(isTest),
    host: os.hostname(),
  };
  fs.appendFileSync(logPath, JSON.stringify(record) + '\n', { mode: 0o600 });

  let telegramSent = false;
  let telegramStatus = 'skipped';
  const cfgRes = loadAlertConfig(configPath, env);
  if (cfgRes.ok && typeof fetchImpl === 'function') {
    try {
      const url = `https://api.telegram.org/bot${cfgRes.config.telegramBotToken}/sendMessage`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: cfgRes.config.telegramChatId,
          text: `[QuantKit:${event}] ${safeMsg}`,
        }),
        signal: AbortSignal.timeout(5000),
      });
      telegramSent = Boolean(res?.ok);
      telegramStatus = telegramSent ? 'sent' : `http_${res?.status ?? 'error'}`;
    } catch {
      telegramSent = false;
      telegramStatus = 'network_error';
    }
  } else {
    telegramStatus = cfgRes.reason;
  }

  let osascriptSent = false;
  if (platform === 'darwin' && env.QK_ALERT_NO_OSASCRIPT !== '1') {
    const escaped = safeMsg.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    try {
      execFileSyncImpl(
        '/usr/bin/osascript',
        ['-e', `display notification "${escaped}" with title "QuantKit: ${event}"`],
        { stdio: 'ignore', timeout: 3000 },
      );
      osascriptSent = true;
    } catch {
      osascriptSent = false;
    }
  }

  return {
    ok: true,
    deduplicated: false,
    event,
    telegramSent,
    telegramStatus,
    osascriptSent,
    logPath,
  };
}
