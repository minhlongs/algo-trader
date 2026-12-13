#!/bin/sh
# poly-statusline.sh — Zero-lag POSIX /bin/sh Consumer for PolyKit 1-Tab Quant Cockpit `statusLine`.
# Reads pre-rendered multi-line hud.ansi + gw-hud.txt (<15ms, 0 SQLite locks, 0 network calls, 0 LLM tokens).

STATE_DIR="${POLYKIT_STATE_DIR:-${TMPDIR:-/tmp}/polykit-metal-${USER:-op}}"
HUD_FILE="${STATE_DIR}/hud.ansi"
GW_FILE="${STATE_DIR}/gw-hud.txt"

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
  case "$CTX_PCT" in '') CTX_PCT=0 ;; *[!0-9]*|????*) CTX_PCT="" ;; esac
fi
if [ -n "$CTX_PCT" ]; then
  FILLED=$(( (CTX_PCT + 5) / 10 ))
  [ "$FILLED" -gt 10 ] && FILLED=10
  [ "$FILLED" -lt 0 ] && FILLED=0
  BAR=""; i=0
  while [ "$i" -lt 10 ]; do
    if [ "$i" -lt "$FILLED" ]; then BAR="${BAR}#"; else BAR="${BAR}-"; fi
    i=$((i + 1))
  done
  if [ "$CTX_PCT" -ge 85 ]; then CCOL="$(printf '\033[31m')"
  elif [ "$CTX_PCT" -ge 70 ]; then CCOL="$(printf '\033[33m')"
  else CCOL="$(printf '\033[32m')"; fi
  CTX_SEG=" | Ctx ${CCOL}[${BAR}] ${CTX_PCT}%$(printf '\033[0m')"
fi

TERM_ROWS="${POLYKIT_HUD_LINES:-${LINES:-}}"
if [ -z "$TERM_ROWS" ] && [ -r /dev/tty ]; then
  TERM_ROWS="$(stty size </dev/tty 2>/dev/null | cut -d' ' -f1 || true)"
fi
case "$TERM_ROWS" in ''|*[!0-9]*) TERM_ROWS=40 ;; esac

if [ -r "$HUD_FILE" ]; then
  FIRST=""; LAST=""; MID=""; COUNT=0
  while IFS= read -r LINE || [ -n "$LINE" ]; do
    COUNT=$((COUNT + 1))
    if [ "$COUNT" -eq 1 ]; then
      FIRST="$LINE"
    else
      [ -n "$LAST" ] && MID="${MID}${LAST}
"
      LAST="$LINE"
    fi
  done < "$HUD_FILE"
  if [ "$COUNT" -le 1 ]; then
    printf '%s%s%s\n' "$FIRST" "$GW_SEG" "$CTX_SEG"
  elif [ "$TERM_ROWS" -lt 26 ] || [ -z "$MID" ]; then
    printf '%s\n%s%s%s\n' "$FIRST" "$LAST" "$GW_SEG" "$CTX_SEG"
  else
    printf '%s\n%s%s%s%s\n' "$FIRST" "$MID" "$LAST" "$GW_SEG" "$CTX_SEG"
  fi
else
  printf '\033[1;36m[POLYKIT]\033[0m Metal HUD initializing%s%s\n' "$GW_SEG" "$CTX_SEG"
fi
