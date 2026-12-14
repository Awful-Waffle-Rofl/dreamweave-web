#!/bin/bash
# acgl2-verify-ab.sh - the live wrapper of tools/acgl2-verify-ab.ts: serve a PARENT tree and THIS (candidate) tree with two Vite servers, then run the tool against both.
#
#   bash tools/acgl2-verify-ab.sh --parent <rev> [--parent-dir <dir>] -- <tool args: --mode perf --scenario eastham-square --label verify-eastham ...>
#
# The parent tree, first match wins:
#   --candidate-is-parent  serve the parent tree on the second port too (an A/A of the parent: both sides identical, for calibrating the pixel and perf noise)
#   --parent-is-candidate  serve THIS tree on both ports (an A/A of the candidate tree; no parent tree is needed)
#   --parent-dir <dir>   an existing tree of the parent with its package.json (its node_modules is used when present, else `npm ci` runs there)
#   ab-parent.tgz        in this tree's root, staged by tools/acgl2-verify-stage.sh <rev> (with ab-parent.sha): the way a sim job on another PC gets it, because a synced tree has no .git
#   --parent <rev>       `git archive` of the rev from this tree's .git (a sim job on the main PC runs in place, so .git is there)
# The parent is unpacked into a fresh mktemp directory, never into the repo, and `npm ci` runs there (node_modules is never shared between trees: the @ac/* workspaces would resolve to
# the wrong tree). Both Vite servers and the tool are children of this script, killed by PID when it exits for any reason (including a SIGTERM from a sim budget); the mktemp directory is removed.
# Sim: `sim submit --class batch --no-page --account simb01 --account simb02 --mem 5 --budget 60m --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 -- bash tools/acgl2-verify-ab.sh ...`
# (perf needs two accounts; `--machine midrange1` is allowed for this perf A/B and for nothing else). The last line is LIVE_EXIT=<tool exit code> (0 pass, 4 candidate worse, 3 not judged).
# Exit 2: usage or no parent tree. 5: a Vite did not come up. 6: npm ci failed. `-e` is left off ON PURPOSE: the tool's non-zero exit must reach `rc=$?` and the cleanup.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
PARENT_REV=""
PARENT_DIR=""
CAND_IS_PARENT=0
PARENT_IS_CAND=0
while [ $# -gt 0 ]; do
  case "$1" in
    --parent) PARENT_REV="${2:-}"; shift 2 ;;
    --parent-dir) PARENT_DIR="${2:-}"; shift 2 ;;
    --candidate-is-parent) CAND_IS_PARENT=1; shift ;;
    --parent-is-candidate) PARENT_IS_CAND=1; shift ;;
    --) shift; break ;;
    *) echo "unknown wrapper argument: $1 (wrapper options come first, then -- and the tool's)"; exit 2 ;;
  esac
done
if [ "$CAND_IS_PARENT" = 1 ] && [ "$PARENT_IS_CAND" = 1 ]; then echo "--candidate-is-parent and --parent-is-candidate exclude each other"; exit 2; fi
if [ "$PARENT_IS_CAND" != 1 ] && [ -z "$PARENT_REV" ] && [ -z "$PARENT_DIR" ] && [ ! -f ab-parent.tgz ]; then echo "need --parent <rev>, --parent-dir <dir> or a staged ab-parent.tgz"; exit 2; fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/acgl2-verify.XXXXXX") || exit 2
VP1=""; VP2=""; TP=""
cleanup() {
  [ -n "$TP" ] && kill "$TP" 2>/dev/null
  [ -n "$VP1" ] && kill "$VP1" 2>/dev/null
  [ -n "$VP2" ] && kill "$VP2" 2>/dev/null
  case "$WORK" in "${TMPDIR:-/tmp}"/acgl2-verify.*) rm -rf "$WORK" ;; esac
  return 0
}
trap cleanup EXIT
trap 'exit 143' INT TERM
PARENT_SHA="unknown"
if [ "$PARENT_IS_CAND" = 1 ]; then
  PTREE="."
  PARENT_SHA="${ACGL2_VERIFY_CANDIDATE_SHA:-worktree}"
elif [ -n "$PARENT_DIR" ]; then
  PTREE="$PARENT_DIR"
  [ -f "$PTREE/package.json" ] || { echo "--parent-dir has no package.json"; exit 2; }
  PARENT_SHA="${PARENT_REV:-dir}"
else
  PTREE="$WORK/parent"
  mkdir -p "$PTREE" || exit 2
  if [ -f ab-parent.tgz ]; then
    tar -xzf ab-parent.tgz -C "$PTREE" || { echo "could not unpack ab-parent.tgz"; exit 2; }
    [ -f ab-parent.sha ] && PARENT_SHA=$(head -c 40 ab-parent.sha)
    if [ -n "$PARENT_REV" ]; then
      # The staged tree must be the revision --parent names, or the run compares the wrong parent and labels it with the name asked for.
      [ -f ab-parent.sha ] || { echo "ab-parent.tgz has no ab-parent.sha: re-stage with tools/acgl2-verify-stage.sh $PARENT_REV"; exit 2; }
      if [ -e .git ]; then WANT=$(git rev-parse --verify "$PARENT_REV^{commit}" 2>/dev/null) || { echo "unknown revision: $PARENT_REV"; exit 2; }
      else WANT="$PARENT_REV"; fi
      [ "$WANT" = "$PARENT_SHA" ] || { echo "ab-parent.tgz is $PARENT_SHA but --parent $PARENT_REV is $WANT: re-stage with tools/acgl2-verify-stage.sh (with no .git here, pass --parent as the full sha)"; exit 2; }
    fi
  elif [ -n "$PARENT_REV" ] && [ -e .git ]; then
    PARENT_SHA=$(git rev-parse --verify "$PARENT_REV^{commit}" 2>/dev/null) || { echo "unknown revision: $PARENT_REV"; exit 2; }
    git archive "$PARENT_SHA" | tar -x -C "$PTREE" || { echo "git archive of $PARENT_SHA failed"; exit 2; }
  else
    echo "no .git here and no staged ab-parent.tgz: stage the parent with tools/acgl2-verify-stage.sh <rev> before the job"; exit 2
  fi
fi
CAND_SHA="${ACGL2_VERIFY_CANDIDATE_SHA:-worktree}"
if [ "$CAND_IS_PARENT" = 1 ]; then CTREE="$PTREE"; CAND_SHA="$PARENT_SHA"; else CTREE="."; [ -z "${ACGL2_VERIFY_CANDIDATE_SHA:-}" ] && [ -e .git ] && CAND_SHA=$(git rev-parse HEAD 2>/dev/null || echo worktree); fi
for T in "$PTREE" "$CTREE"; do
  if [ ! -x "$T/node_modules/.bin/vite" ]; then
    if ! (cd "$T" && npm ci --no-audit --no-fund >"$WORK/npmci-$(basename "$T").log" 2>&1); then tail -n 20 "$WORK"/npmci-*.log; exit 6; fi
  fi
done
free_port() { local p=$1; while ss -ltn 2>/dev/null | grep -q ":$p "; do p=$((p + 1)); done; echo "$p"; }
P1=$(free_port 3231)
P2=$(free_port $((P1 + 1)))
(cd "$PTREE" && ACJS_VITE_NO_RELOAD=1 VITE_ACJS_EDITION=dreamweave NODE_OPTIONS=--max-old-space-size=2048 exec node node_modules/.bin/vite --port "$P1" --strictPort) >"$WORK/vite-parent.log" 2>&1 &
VP1=$!
(cd "$CTREE" && ACJS_VITE_NO_RELOAD=1 VITE_ACJS_EDITION=dreamweave NODE_OPTIONS=--max-old-space-size=2048 exec node node_modules/.bin/vite --port "$P2" --strictPort) >"$WORK/vite-candidate.log" 2>&1 &
VP2=$!
for pair in "$P1:$VP1:parent" "$P2:$VP2:candidate"; do
  port=${pair%%:*}; rest=${pair#*:}; pid=${rest%%:*}; name=${rest#*:}
  up=0
  for _ in $(seq 1 90); do
    if curl -sf --max-time 5 "http://localhost:$port/" >/dev/null 2>&1; then up=1; break; fi
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 2
  done
  if [ "$up" != 1 ]; then echo "vite ($name) did not come up on $port"; tail -n 20 "$WORK/vite-$name.log"; exit 5; fi
done
echo "serving parent ($PARENT_SHA) on port $P1 and candidate ($CAND_SHA) on port $P2"
AC_BASE_PARENT="http://localhost:$P1/" AC_BASE_CANDIDATE="http://localhost:$P2/" AC_BASE="http://localhost:$P2/" ACGL2_VERIFY_PARENT_SHA="$PARENT_SHA" ACGL2_VERIFY_CANDIDATE_SHA="$CAND_SHA" npx tsx tools/acgl2-verify-ab.ts "$@" &
TP=$!
wait "$TP"
rc=$?
echo "LIVE_EXIT=$rc"
exit "$rc"
