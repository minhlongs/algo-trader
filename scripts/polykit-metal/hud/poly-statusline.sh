#!/bin/sh
# poly-statusline.sh — Zero-lag POSIX /bin/sh Consumer for PolyKit 1-Tab Quant Cockpit `statusLine`.
# Reads pre-rendered multi-line hud.ansi + gw-hud.txt with mtime STALE detection (<20ms, 0 SQLite locks).

STATE_DIR="${POLYKIT_STATE_DIR:-${HOME}/.local/share/polykit-metal/state}"
HUD_FILE="${STATE_DIR}/hud.ansi"
GW_FILE="${STATE_DIR}/gw-hud.txt"
NOW_TS="$(date +%s 2>/dev/null || echo 0)"
RED="$(printf '\033[31m')"; YEL="$(printf '\033[33m')"; GRN="$(printf '\033[32m')"; RST="$(printf '\033[0m')"
file_mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0; }
CTX_PCT=""
if [ ! -t 0 ]; then
  STDIN_RAW="$(cat 2>/dev/null || true)"
  case "$STDIN_RAW" in
    *used_percentage*)
      CTX_PCT="$(printf '%s' "$STDIN_RAW" | sed -n 's/.*"used_percentage"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1)" ;;
  esac
fi
GW_SEG=""
if [ -r "$GW_FILE" ]; then
  GW_MTIME="$(file_mtime "$GW_FILE")"
  if [ "$NOW_TS" -gt 0 ] && [ "$GW_MTIME" -gt 0 ] && [ $((NOW_TS - GW_MTIME)) -gt 600 ]; then
    GW_SEG=" | ${YEL}GW STALE${RST}"
  else
    IFS= read -r GW_VAL < "$GW_FILE" || true
    [ -n "$GW_VAL" ] && GW_SEG=" | ${GW_VAL}"
  fi
fi

CTX_SEG=""
if [ -n "$CTX_PCT" ]; then
  CTX_PCT="${CTX_PCT#"${CTX_PCT%%[!0]*}"}"
  case "$CTX_PCT" in '') CTX_PCT=0 ;; *[!0-9]*|????*) CTX_PCT="" ;; esac
fi
if [ -n "$CTX_PCT" ]; then
  FILLED=$(( (CTX_PCT + 5) / 10 ))
  [ "$FILLED" -gt 10 ] && FILLED=10; [ "$FILLED" -lt 0 ] && FILLED=0
  BAR=""; i=0
  while [ "$i" -lt 10 ]; do
    if [ "$i" -lt "$FILLED" ]; then BAR="${BAR}#"; else BAR="${BAR}-"; fi
    i=$((i + 1))
  done
  if [ "$CTX_PCT" -ge 85 ]; then CCOL="$RED"; elif [ "$CTX_PCT" -ge 70 ]; then CCOL="$YEL"; else CCOL="$GRN"; fi
  CTX_SEG=" | Ctx ${CCOL}[${BAR}] ${CTX_PCT}%${RST}"
fi

TERM_ROWS="${POLYKIT_HUD_LINES:-${LINES:-}}"
if [ -z "$TERM_ROWS" ] && [ -r /dev/tty ]; then
  TERM_ROWS="$(stty size </dev/tty 2>/dev/null | cut -d' ' -f1 || true)"
fi
case "$TERM_ROWS" in ''|*[!0-9]*) TERM_ROWS=40 ;; esac

if [ -r "$HUD_FILE" ]; then
  HUD_MTIME="$(file_mtime "$HUD_FILE")"
  STALE_SEG=""
  if [ "$NOW_TS" -gt 0 ] && [ "$HUD_MTIME" -gt 0 ] && [ $((NOW_TS - HUD_MTIME)) -gt 300 ]; then
    STALE_SEG=" | ${RED}STALE $(((NOW_TS - HUD_MTIME) / 60))m${RST}"
  fi
  FIRST=""; LAST=""; MID=""; COUNT=0
  while IFS= read -r LINE || [ -n "$LINE" ]; do
    COUNT=$((COUNT + 1))
    if [ "$COUNT" -eq 1 ]; then FIRST="$LINE"
    else
      [ -n "$LAST" ] && MID="${MID}${LAST}
"
      LAST="$LINE"
    fi
  done < "$HUD_FILE"
  if [ "$COUNT" -le 1 ]; then
    printf '%s%s%s%s\n' "$FIRST" "$GW_SEG" "$CTX_SEG" "$STALE_SEG"
  elif [ "$TERM_ROWS" -lt 26 ] || [ -z "$MID" ]; then
    printf '%s\n%s%s%s%s\n' "$FIRST" "$LAST" "$GW_SEG" "$CTX_SEG" "$STALE_SEG"
  else
    printf '%s\n%s%s%s%s%s\n' "$FIRST" "$MID" "$LAST" "$GW_SEG" "$CTX_SEG" "$STALE_SEG"
  fi
else
  printf '\033[1;36m[POLYKIT]\033[0m Metal HUD initializing%s%s\n' "$GW_SEG" "$CTX_SEG"
fi
