#!/bin/bash
# acgl2-milestone.sh - the IN-JOB half of the milestone A/B (docs/acgl2-milestone.md). It serves a build with Vite and runs one milestone tool against it. Submit it with
# tools/acgl2-milestone-run.sh (the one command); the modes are:
#
#   bash tools/acgl2-milestone.sh shots-ref  [-- <shots args>]   serve the pinned three.js reference (ab-parent.tgz staged in this tree, or `git archive` of --parent <rev>, default fdf0e334)
#                                                              and take every milestone shot with --driver three into runs-acgl2/milestone-ref
#   bash tools/acgl2-milestone.sh shots-cand [-- <shots args>]   serve THIS tree and take every shot with --driver acgl2 into runs-acgl2/milestone-cand
#   bash tools/acgl2-milestone.sh perf <scenario> [-- <verify-ab tool args>]
#                                                              the interleaved perf A/B of that scene, reference (three) against this tree, label milestone-perf-<scenario>
#                                                              (tools/acgl2-verify-ab.sh; needs two accounts: submit with --accounts 2)
#
# The last line is MILESTONE_EXIT=<code of the tool>. Exit 2 usage or no reference tree, 5 Vite did not come up, 6 npm ci failed. `-e` is left off ON PURPOSE (the tool's non-zero exit must reach the
# cleanup and the MILESTONE_EXIT line). Vite and the tool are children of this script, killed by PID when it exits for any reason; the unpacked reference lives in a mktemp directory removed on exit.
# Never reads or logs `location.search` (the sim URL carries a password).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
MODE="${1:-}"; [ $# -gt 0 ] && shift
PARENT_REV="fdf0e334"
SCENE=""
case "$MODE" in
  shots-ref|shots-cand) ;;
  perf) SCENE="${1:-}"; [ -z "$SCENE" ] && { echo "perf needs a scenario name"; exit 2; }; shift ;;
  *) echo "usage: acgl2-milestone.sh shots-ref|shots-cand|perf <scenario> [-- tool args]"; exit 2 ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --parent) PARENT_REV="${2:-}"; shift 2 ;;
    --) shift; break ;;
    *) echo "unknown argument: $1 (options first, then -- and the tool's arguments)"; exit 2 ;;
  esac
done
WORK=$(mktemp -d "${TMPDIR:-/tmp}/acgl2-milestone.XXXXXX") || exit 2
VP=""; TP=""
cleanup() {
  [ -n "$TP" ] && kill "$TP" 2>/dev/null
  [ -n "$VP" ] && kill "$VP" 2>/dev/null
  case "$WORK" in "${TMPDIR:-/tmp}"/acgl2-milestone.*) rm -rf "$WORK" ;; esac
  return 0
}
trap cleanup EXIT
trap 'exit 143' INT TERM

if [ "$MODE" = perf ]; then
  # acgl2-verify-ab.sh stages the reference itself (ab-parent.tgz, else git archive) and serves both builds.
  # With no .git in the job (another PC) the staged tarball is matched by the FULL sha, which ab-parent.sha holds.
  PSHA=$(head -c 40 ab-parent.sha 2>/dev/null); [ -z "$PSHA" ] && PSHA="$PARENT_REV"
  bash tools/acgl2-verify-ab.sh --parent "$PSHA" -- --mode perf --parent-driver three --scenario "$SCENE" --label "milestone-perf-$SCENE" --runs-dir runs-acgl2 --reps "${ACGL2_MILESTONE_REPS:-32}" --pin-clock "$@"
  rc=$?
  echo "MILESTONE_EXIT=$rc"
  exit "$rc"
fi

free_port() { local p=$1; while ss -ltn 2>/dev/null | grep -q ":$p "; do p=$((p + 1)); done; echo "$p"; }
if [ "$MODE" = shots-ref ]; then
  TREE="$WORK/ref"
  mkdir -p "$TREE" || exit 2
  if [ -f ab-parent.tgz ]; then
    tar -xzf ab-parent.tgz -C "$TREE" || { echo "could not unpack ab-parent.tgz"; exit 2; }
    SHA=$(head -c 40 ab-parent.sha 2>/dev/null || echo unknown)
  elif [ -e .git ]; then
    SHA=$(git rev-parse --verify "$PARENT_REV^{commit}" 2>/dev/null) || { echo "unknown revision: $PARENT_REV"; exit 2; }
    git archive "$SHA" | tar -x -C "$TREE" || { echo "git archive of $SHA failed"; exit 2; }
  else
    echo "no staged ab-parent.tgz and no .git here: stage the reference (tools/acgl2-milestone-run.sh does it)"; exit 2
  fi
  DRIVER=three; OUT="runs-acgl2/milestone-ref"; SIDE="ref-$(printf '%.8s' "$SHA")"
else
  TREE="."
  SHA="${ACGL2_MILESTONE_SHA:-}"
  [ -z "$SHA" ] && [ -e .git ] && SHA=$(git rev-parse HEAD 2>/dev/null)
  [ -z "$SHA" ] && SHA=unknown
  DRIVER=acgl2; OUT="runs-acgl2/milestone-cand"; SIDE="cand-$(printf '%.8s' "$SHA")"
fi
# A reference tree is never shared with the candidate's node_modules (the @ac/* workspaces would resolve to the wrong tree); a tree without Vite gets its own npm ci.
if [ ! -x "$TREE/node_modules/.bin/vite" ]; then
  if ! (cd "$TREE" && npm ci --no-audit --no-fund >"$WORK/npmci.log" 2>&1); then tail -n 20 "$WORK/npmci.log"; exit 6; fi
fi
PORT=$(free_port 3231)
(cd "$TREE" && ACJS_VITE_NO_RELOAD=1 VITE_ACJS_EDITION=dreamweave NODE_OPTIONS=--max-old-space-size=2048 exec node node_modules/.bin/vite --port "$PORT" --strictPort) >"$WORK/vite.log" 2>&1 &
VP=$!
up=0
for _ in $(seq 1 90); do
  if curl -sf --max-time 5 "http://localhost:$PORT/" >/dev/null 2>&1; then up=1; break; fi
  if ! kill -0 "$VP" 2>/dev/null; then break; fi
  sleep 2
done
if [ "$up" != 1 ]; then echo "vite did not come up on $PORT"; tail -n 20 "$WORK/vite.log"; exit 5; fi
echo "serving $MODE ($SHA) on port $PORT"
ACGL2_MILESTONE_SHA="$SHA" AC_BASE="http://localhost:$PORT/" npx tsx "${ACGL2_MILESTONE_TOOL:-tools/acgl2-milestone-shots.ts}" --driver "$DRIVER" --side "$SIDE" --out "$OUT" "$@" &
TP=$!
wait "$TP"
rc=$?
echo "MILESTONE_EXIT=$rc"
exit "$rc"
