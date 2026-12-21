#!/bin/bash
# boot-timeline.sh - serve THIS worktree on the PLAIN dev edition (what `npm run test-play` serves: no VITE_ACJS_EDITION, dats from dat/)
# and run tools/boot-timeline.ts against it. The sim manager's own page is a player build, so submit with --no-page:
#
#   sim submit --class batch --no-page --budget 25m --source commit:<sha> --repo dreamweave-web --label boot-timeline \
#     --pull runs-boot-timeline -- bash tools/boot-timeline.sh [--runs 4]
#
# The dats are found IN-COMMAND ($ACJS_DAT_DIR, ~/ace-dats, /mnt/c/Turbine/Asheron's Call; exit 3 when none holds client_portal.dat).
# Vite and the tool are children killed by PID on exit; the dat link made here is removed on exit. The last line is LIVE_EXIT=<code>.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
LOGDIR=$(mktemp -d "${TMPDIR:-/tmp}/boot-timeline.XXXXXX") || exit 2
VP=""; TP=""; LINKED=0
cleanup() {
  [ -n "$TP" ] && kill "$TP" 2>/dev/null
  [ -n "$VP" ] && kill "$VP" 2>/dev/null
  [ "$LINKED" = 1 ] && rm -f dat
  return 0
}
trap cleanup EXIT
trap 'exit 143' INT TERM
if [ ! -x node_modules/.bin/vite ]; then
  if ! npm ci --no-audit --no-fund >"$LOGDIR/npmci.log" 2>&1; then tail -n 20 "$LOGDIR/npmci.log"; exit 6; fi
fi
if [ ! -e dat/client_portal.dat ]; then
  found=""
  for d in "${ACJS_DAT_DIR:-}" "$HOME/ace-dats" "/mnt/c/Turbine/Asheron's Call"; do
    if [ -n "$d" ] && [ -f "$d/client_portal.dat" ]; then found="$d"; break; fi
  done
  if [ -z "$found" ]; then echo "no folder with client_portal.dat on this machine"; exit 3; fi
  [ -L dat ] && rm -f dat
  ln -sfn "$found" dat && LINKED=1
fi
PORT=3241
while ss -ltn 2>/dev/null | grep -q ":$PORT "; do PORT=$((PORT + 1)); done
# BOOT_EDITION=dreamweave serves the DreamWeave edition (what `npm run test-play` serves since the edition change); unset = the plain dev edition.
if [ -n "${BOOT_EDITION:-}" ] && [ "$BOOT_EDITION" = dreamweave ] && [ -z "${AC_DW_FILES_DIR:-}" ]; then
  for d in "${ACJS_DAT_DIR:-}" "$HOME/ace-dats" "/mnt/c/Turbine/Asheron's Call"; do
    if [ -n "$d" ] && [ -f "$d/client_portal.dat" ]; then export AC_DW_FILES_DIR="$d"; break; fi
  done
fi
( export ACJS_VITE_NO_RELOAD=1 NODE_OPTIONS=--max-old-space-size=2048; [ -n "${BOOT_EDITION:-}" ] && export VITE_ACJS_EDITION="$BOOT_EDITION"; exec node node_modules/.bin/vite --port "$PORT" --strictPort >"$LOGDIR/vite.log" 2>&1 ) &
VP=$!
up=0
for _ in $(seq 1 60); do
  if curl -sf --max-time 5 "http://localhost:$PORT/" >/dev/null 2>&1; then up=1; break; fi
  if ! kill -0 "$VP" 2>/dev/null; then break; fi
  sleep 2
done
if [ "$up" != 1 ]; then echo "vite did not come up on $PORT"; tail -n 20 "$LOGDIR/vite.log"; exit 5; fi
echo "serving this worktree (edition ${BOOT_EDITION:-plain}) on http://localhost:$PORT/ (vite pid $VP)"
AC_BASE="http://localhost:$PORT/" npx tsx tools/boot-timeline.ts "$@" &
TP=$!
wait "$TP"
rc=$?
echo "LIVE_EXIT=$rc"
exit "$rc"
