#!/bin/bash
# Type-check a commit on the sim queue and record the pass for tools/githooks/pre-push (owner 2026-12-12).
#
# usage: bash tools/sim-tsc.sh [<rev>]          default HEAD; run it in the BACKGROUND (it waits on the queue)
#
# Runs `npm ci` and `npx tsc -b` (the hook's own check) on whichever machine the queue grants, from the
# committed tree (--source commit:<sha>), so a worktree with no node_modules never installs locally. On a
# pass it writes acjs-gate/tsc/<root tree> (tools/lib/deploy-gate.sh tsc_stamp); the pre-push hook then
# skips its local `tsc -b` for any pushed commit with that exact tree. Commit first: uncommitted changes
# are not checked and do not get a stamp. --offload lets the queue overflow the job to a GitHub Actions runner
# (sim's github machine) when that returns sooner. tsc needs no client dats. The commit is pushed to a public
# refs/sim/* ref only after the local privacy scan passes, so an unpushed commit can become public early; the run
# log (tsc and npm ci output) is public too.
#
# Exit codes: the job's (0 = pass and stamped), 21 = the queue gave no machine within the wait (run
# `npx tsc -b` locally instead), 2 = usage. SIM_TSC_BIN overrides the `sim` command (tests).
set -uo pipefail
REPO="$(git rev-parse --show-toplevel)" || exit 2
# The library next to this script, not the current repo's copy (which may predate tsc_stamp).
# shellcheck source=lib/deploy-gate.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/deploy-gate.sh"

rev="${1:-HEAD}"
sha="$(git -C "$REPO" rev-parse -q --verify "$rev^{commit}")" || { echo "sim-tsc: no such commit: $rev" >&2; exit 2; }
if tsc_stamped "$REPO" "$sha"; then
  echo "sim-tsc: ${sha:0:12} already has a sim-queue tsc -b pass for its tree"
  exit 0
fi

SIM="${SIM_TSC_BIN:-sim}"
JOB='if [ ! -x node_modules/.bin/tsc ]; then log=$(mktemp); npm ci --no-audit --no-fund >"$log" 2>&1 || { tail -20 "$log"; echo NPM_CI_FAILED; exit 4; }; fi; npx tsc -b; rc=$?; echo TSC_EXIT=$rc; exit $rc'
timeout -k 30 "${SIM_TSC_CEILING:-50m}" "$SIM" run --class work --caps node --offload --budget 20m --max-wait 25m \
  --source "commit:$sha" --repo dreamweave-web --label "tsc-${sha:0:9}" -- bash -c "$JOB"
rc=$?
case "$rc" in
  0) tsc_stamp "$REPO" "$sha" || { echo "sim-tsc: tsc -b passed but the pass could not be recorded" >&2; exit 1; }
     echo "sim-tsc: PASS, recorded for ${sha:0:12}; the pre-push hook will take it" ;;
  21) echo "sim-tsc: the queue gave no machine in time; nothing recorded (run npx tsc -b locally, or try again)" >&2 ;;
  124|137) echo "sim-tsc: timed out (the job's 20m run budget or the ${SIM_TSC_CEILING:-50m} ceiling); nothing recorded" >&2 ;;
  *) echo "sim-tsc: tsc -b did not pass on the queue (exit $rc); nothing recorded" >&2 ;;
esac
exit "$rc"
