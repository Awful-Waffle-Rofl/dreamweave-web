#!/bin/bash
# acgl2-live-twin.sh - the live acgl2 check: serve THIS worktree with Vite (the dev server is the debug build, so acgl2 is installed) and
# run the pixel-twin tool against it. perf-pixel-twin has an ACGL2 arm (acDebug.setAcgl2 flipped live against the three.js frame inside one
# page task), so one run shows acgl2 drawing in the real client, the toggle both ways, and the OFF-vs-ACGL2 pixel difference. The sim
# manager's own page is a PLAYER build (no acgl2), so the job must be submitted with --no-page and serve its own page, which is what this does.
#
#   sim submit --class batch --no-page --budget 40m --source worktree:<abs path> --repo dreamweave-web --label acgl2-live-twin \
#     --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh [perf-pixel-twin args...]
#   (add --account simb01 only for a scenario whose prep sends @god; the default scenario needs @teleloc, i.e. an account with that access)
#
# With no arguments it runs the Holtburg census spot: --scenario a9b4-census --require-acgl2 --frames 6 --span-ms 24000 --settle-ms 8000
# --save-every 1 --label acgl2-live --runs-dir runs-acgl2. Arguments replace that default wholesale. Arguments starting with -- go to perf-pixel-twin;
# anything else is run as the command (for example: bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-probe.ts --label p), with AC_BASE set. Output: <runs-dir>/<label>/pixel-twin.json
# and the frame / diff PNGs. The last line is LIVE_EXIT=<code> (the tool's exit code: 0 identical and trusted, 4 a trusted sample differs,
# 3 untrusted; the ACGL2 vs OFF comparison is report-only and never changes the verdict). Exit 5: Vite did not come up. Exit 4: npm ci failed.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
if [ ! -x node_modules/.bin/vite ]; then
  if ! npm ci --no-audit --no-fund >/tmp/acgl2-live-twin-npmci.log 2>&1; then tail -n 20 /tmp/acgl2-live-twin-npmci.log; exit 4; fi
fi
if [ $# -eq 0 ]; then
  set -- --scenario a9b4-census --require-acgl2 --frames 6 --span-ms 24000 --settle-ms 8000 --save-every 1 --label acgl2-live --runs-dir runs-acgl2
fi
PORT=3231
while ss -ltn 2>/dev/null | grep -q ":$PORT "; do PORT=$((PORT + 1)); done
ACJS_VITE_NO_RELOAD=1 VITE_ACJS_EDITION=dreamweave NODE_OPTIONS=--max-old-space-size=2048 node node_modules/.bin/vite --port "$PORT" --strictPort >/tmp/acgl2-live-twin-vite.log 2>&1 &
VP=$!
up=0
for _ in $(seq 1 60); do
  if curl -sf "http://localhost:$PORT/" >/dev/null 2>&1; then up=1; break; fi
  if ! kill -0 "$VP" 2>/dev/null; then break; fi
  sleep 2
done
if [ "$up" != 1 ]; then echo "vite did not come up on $PORT"; tail -n 20 /tmp/acgl2-live-twin-vite.log; kill "$VP" 2>/dev/null; exit 5; fi
echo "serving this worktree on http://localhost:$PORT/ (vite pid $VP)"
if [ "${1#--}" != "$1" ]; then set -- npx tsx tools/perf-pixel-twin.ts "$@"; fi
AC_BASE="http://localhost:$PORT/" "$@"
rc=$?
kill "$VP" 2>/dev/null
echo "LIVE_EXIT=$rc"
exit "$rc"
