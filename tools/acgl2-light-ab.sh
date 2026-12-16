#!/bin/bash
# acgl2-light-ab.sh - the IN-JOB half of the indoor / dungeon lighting A/B (tools/acgl2-light-shots.ts). It serves the pinned pre-acgl2 reference (fdf0e334: light-ref.tgz staged in this
# tree - a name .gitignore does not list, or the sim sync drops it - or `git archive` of it when .git is here) and THIS tree with Vite, runs the shots tool against each in turn (one login each) and leaves both result sets under runs-acgl2.
#
#   sim submit --class batch --no-page --mem 5 --budget 60m --source commit:<scratch commit with ab-parent.tgz> --repo dreamweave-web --label light-ab \
#     --pull runs-acgl2 -- bash -c 'bash tools/acgl2-light-ab.sh [shots args]; r=$?; echo LIGHT_EXIT=$r; exit $r'
#
# Shots args (after the script's own options) go to both runs: `--presets high,classic --sets door,dungeon --only <pose ids>`. Script options: `--sides ref,cand` (default both).
# Output: runs-acgl2/light-ref and runs-acgl2/light-cand. The last line is LIGHT_AB_EXIT=<worst tool exit>. Exit 2 usage / no reference, 5 Vite did not come up, 6 npm ci failed.
# `-e` is left off ON PURPOSE (a tool's non-zero exit must reach the cleanup and the exit line). Vite and the tools are children killed by PID on exit; the unpacked reference lives in a mktemp
# directory removed on exit. Never reads or logs `location.search`.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
SIDES="ref,cand"
PARENT_REV="fdf0e334"
while [ $# -gt 0 ]; do
  case "$1" in
    --sides) SIDES="${2:-}"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
WORK=$(mktemp -d "${TMPDIR:-/tmp}/acgl2-light-ab.XXXXXX") || exit 2
PIDS=()
cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
  case "$WORK" in "${TMPDIR:-/tmp}"/acgl2-light-ab.*) rm -rf "$WORK" ;; esac
  return 0
}
trap cleanup EXIT
trap 'exit 143' INT TERM
free_port() { local p=$1; while ss -ltn 2>/dev/null | grep -q ":$p "; do p=$((p + 1)); done; echo "$p"; }
SERVE_PORT=""
serve() { # tree dir -> sets SERVE_PORT (a global: a $(...) subshell would lose the PIDS entry that cleanup kills)
  local tree=$1 port log
  if [ ! -x "$tree/node_modules/.bin/vite" ]; then
    if ! (cd "$tree" && npm ci --no-audit --no-fund >"$WORK/npmci.$$.log" 2>&1); then tail -n 20 "$WORK/npmci.$$.log" >&2; return 6; fi
  fi
  port=$(free_port 3231)
  log="$WORK/vite.$port.log"
  (cd "$tree" && ACJS_VITE_NO_RELOAD=1 VITE_ACJS_EDITION=dreamweave NODE_OPTIONS=--max-old-space-size=2048 exec node node_modules/.bin/vite --port "$port" --strictPort) >"$log" 2>&1 &
  PIDS+=("$!")
  local up=0
  for _ in $(seq 1 90); do
    if curl -sf --max-time 5 "http://localhost:$port/" >/dev/null 2>&1; then up=1; break; fi
    sleep 2
  done
  if [ "$up" != 1 ]; then echo "vite did not come up on $port" >&2; tail -n 20 "$log" >&2; return 5; fi
  SERVE_PORT=$port
}
WORST=0
runside() { # side tree driver out
  serve "$2" || { WORST=$?; echo "side $1: could not serve"; return; }
  echo "serving $1 on port $SERVE_PORT"
  AC_BASE="http://localhost:$SERVE_PORT/" npx tsx tools/acgl2-light-shots.ts --driver "$3" --out "$4" "${@:5}"
  local rc=$?
  echo "SIDE_EXIT $1=$rc"
  [ "$rc" -gt "$WORST" ] && WORST=$rc
}
if [[ ",$SIDES," == *,ref,* ]]; then
  TREE="$WORK/ref"; mkdir -p "$TREE" || exit 2
  if [ -f light-ref.tgz ]; then tar -xzf light-ref.tgz -C "$TREE" || { echo "could not unpack light-ref.tgz"; exit 2; }
  elif [ -e .git ]; then
    SHA=$(git rev-parse --verify "$PARENT_REV^{commit}" 2>/dev/null) || { echo "unknown revision: $PARENT_REV"; exit 2; }
    git archive "$SHA" | tar -x -C "$TREE" || { echo "git archive of $SHA failed"; exit 2; }
  else echo "no staged light-ref.tgz and no .git here"; exit 2; fi
  runside ref "$TREE" three runs-acgl2/light-ref "$@"
fi
if [[ ",$SIDES," == *,cand,* ]]; then runside cand . acgl2 runs-acgl2/light-cand "$@"; fi
echo "LIGHT_AB_EXIT=$WORST"
exit "$WORST"
