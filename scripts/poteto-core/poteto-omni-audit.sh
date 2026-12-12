#!/usr/bin/env bash
# poteto-omni-audit — Fleet-safe read-only OmniRoute hygiene audit.
# Requires POTETO_OMNI_SSH_HOST (never hardcodes a personal host).
set -euo pipefail

SSH_HOST="${POTETO_OMNI_SSH_HOST:-}"
SSH_PORT="${POTETO_OMNI_SSH_PORT:-2222}"
OMNI_DB_REL="${POTETO_OMNI_DB_PATH:-~/omniroute-zunef/storage.sqlite}"
OMNI_SRC_REL="${POTETO_OMNI_SRC_DIR:-~/omniroute-next}"

if [ -z "$SSH_HOST" ]; then
  printf '{"ok": false, "skipped": true, "reason": "Set POTETO_OMNI_SSH_HOST (e.g. export POTETO_OMNI_SSH_HOST=omni-host) to run remote OmniRoute audit."}\n'
  exit 0
fi

ssh -p "$SSH_PORT" -o ConnectTimeout=8 "$SSH_HOST" "OMNI_DB_REL='$OMNI_DB_REL' OMNI_SRC_REL='$OMNI_SRC_REL' python3 - << 'PY'
import json, os, sqlite3, sys

issues = []
db_path = os.path.expanduser(os.environ['OMNI_DB_REL'])
if not os.path.exists(db_path):
    print(json.dumps({'ok': False, 'issues': [f'Missing {db_path}']}))
    sys.exit(2)

con = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
rows = con.execute('SELECT name, data FROM combos WHERE name IN (?, ?)', ('claude-haiku-5-5', 'qwen4-code')).fetchall()
combos = {name: json.loads(data) for name, data in rows}
con.close()

haiku = combos.get('claude-haiku-5-5', {})
haiku_models = [m.get('model', '') if isinstance(m, dict) else str(m) for m in haiku.get('models', [])]
if haiku_models and 'qwen4' in haiku_models[0].lower():
    issues.append(f'claude-haiku-5-5 Model #1 steals Colab GPU: {haiku_models[0]}')

qcode = combos.get('qwen4-code', {})
if not qcode.get('context_cache_protection'):
    issues.append('qwen4-code combo missing context_cache_protection=1')

src_root = os.path.expanduser(os.environ['OMNI_SRC_REL'])
for rel in ('open-sse/services/combo/targetTimeoutRunner.ts', 'open-sse/services/combo/executeTargetGates.ts'):
    p = os.path.join(src_root, rel)
    if os.path.exists(p):
        txt = open(p, encoding='utf-8').read()
        if 'qwen4' not in txt.lower() and 'colab' not in txt.lower():
            issues.append(f'{rel} missing qwen4/colab Zunef-exclusion guard')

print(json.dumps({
    'ok': len(issues) == 0,
    'haikuFirstModel': haiku_models[0] if haiku_models else None,
    'qwen4CodeCacheProtection': bool(qcode.get('context_cache_protection')),
    'issues': issues,
}, indent=2))
sys.exit(0 if not issues else 2)
PY"
