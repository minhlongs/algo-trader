#!/bin/sh
# poly-statusline.sh — Zero-lag POSIX /bin/sh Consumer for Claude Code `statusLine`.
# Reads pre-rendered hud.ansi + gw-hud.txt (<12ms, 0 SQLite locks, 0 network calls, 0 LLM tokens).

STATE_DIR="${POLYKIT_STATE_DIR:-${TMPDIR:-/tmp}/polykit-metal-${USER:-op}}"
HUD_FILE="${STATE_DIR}/hud.ansi"
GW_FILE="${STATE_DIR}/gw-hud.txt"

# Extract optional context_window.used_percentage from Claude Code stdin JSON without jq/node
CTX_PCT=""
if [ ! -t 0 ]; then
  STDIN_RAW="$(cat 2>/dev/null || true)"
  case "$STDIN_RAW" in
    *used_percentage*)
      CTX_PCT="$(printf '%s' "$STDIN_RAW" | sed -n 's/.*"used_percentage"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1)"
      ;;
  esac
fi

GW_SEG=""
if [ -r "$GW_FILE" ]; then
  IFS= read -r GW_VAL < "$GW_FILE" || true
  [ -n "$GW_VAL" ] && GW_SEG=" | ${GW_VAL}"
fi

CTX_SEG=""
if [ -n "$CTX_PCT" ]; then
  CTX_PCT="${CTX_PCT#"${CTX_PCT%%[!0]*}"}"
  case "$CTX_PCT" in
    '') CTX_PCT=0 ;;
    *[!0-9]*|????*) CTX_PCT="" ;;
  esac
fi
if [ -n "$CTX_PCT" ]; then
  FILLED=$(( (CTX_PCT + 5) / 10 ))
  [ "$FILLED" -gt 10 ] && FILLED=10
  [ "$FILLED" -lt 0 ] && FILLED=0
  BAR=""
  i=0
  while [ "$i" -lt 10 ]; do
    if [ "$i" -lt "$FILLED" ]; then BAR="${BAR}#"; else BAR="${BAR}-"; fi
    i=$((i + 1))
  done
  if [ "$CTX_PCT" -ge 85 ]; then
    CCOL="$(printf '\033[31m')"
  elif [ "$CTX_PCT" -ge 70 ]; then
    CCOL="$(printf '\033[33m')"
  else
    CCOL="$(printf '\033[32m')"
  fi
  CRST="$(printf '\033[0m')"
  CTX_SEG=" | Ctx ${CCOL}[${BAR}] ${CTX_PCT}%${CRST}"
fi

if [ -r "$HUD_FILE" ]; then
  L1=""
  L2=""
  { IFS= read -r L1 || true; IFS= read -r L2 || true; } < "$HUD_FILE"
  printf '%s\n%s%s%s\n' "$L1" "$L2" "$GW_SEG" "$CTX_SEG"
else
  printf '\033[1;36m[POLYKIT]\033[0m Metal HUD initializing%s%s\n' "$GW_SEG" "$CTX_SEG"
fi
