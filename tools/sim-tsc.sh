#!/bin/bash
# Type-check a commit on the sim queue and record the pass for tools/githooks/pre-push (owner 2026-12-12).
#
# usage: bash tools/sim-tsc.sh [--no-cache] [<rev>]    default HEAD; run it in the BACKGROUND (it waits on the queue)
#
# Gate cache (owner-approved 2026-12-14, tools/lib/gate-cache.mjs): before queueing, the commit's tsc INPUTS are hashed (every tracked
# TypeScript file, tsconfig, package.json, package-lock.json and the .json files TypeScript imports). A pass recorded for the same
# inputs counts again: the stamp is recorded for this commit's tree without a job ("sim-tsc: CACHE HIT"), so a merge that changes no
# TypeScript input costs nothing. A pass on the queue records the inputs for later. --no-cache (or SIM_TSC_NO_CACHE=1) ignores recorded
# passes AND the incremental build info below: a cold `tsc -b`, the lander's authoritative run. The job also reuses a tsbuildinfo that the
# machine kept from its last pass (ACJS_TSC_CACHE_DIR, default ~/.cache/acjs-gate/tsc) so an incremental check only revisits what changed.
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
# tsc -b on this tree runs out of the default node heap (exit 134), so the job passes --max-old-space-size to node
# (SIM_TSC_HEAP_MB, default 6144) and asks the queue for SIM_TSC_MEM_GB (default 6: the measured tsc -b peak is 4.3 GiB, times 1.25, rounded up) of free memory on the machine.
set -uo pipefail
REPO="$(git rev-parse --show-toplevel)" || exit 2
# The library next to this script, not the current repo's copy (which may predate tsc_stamp).
# shellcheck source=lib/deploy-gate.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/deploy-gate.sh"

NO_CACHE="${SIM_TSC_NO_CACHE:-0}"
if [ "${1:-}" = "--no-cache" ]; then NO_CACHE=1; shift; fi
rev="${1:-HEAD}"
sha="$(git -C "$REPO" rev-parse -q --verify "$rev^{commit}")" || { echo "sim-tsc: no such commit: $rev" >&2; exit 2; }
if tsc_stamped "$REPO" "$sha"; then
  echo "sim-tsc: ${sha:0:12} already has a sim-queue tsc -b pass for its tree"
  exit 0
fi

# Input-hash cache: a miss or any error here just means the job runs.
GC_KEY=""
if command -v node >/dev/null 2>&1 && [ -f "$(dirname "${BASH_SOURCE[0]}")/gate-cache.mjs" ]; then
  gc_out="$(node "$(dirname "${BASH_SOURCE[0]}")/gate-cache.mjs" tsc-check "$sha" --repo "$REPO" 2>/dev/null)"; gc_rc=$?
  GC_KEY="$(printf '%s\n' "$gc_out" | sed -n 's/^KEY //p')"
  if [ "$gc_rc" = 0 ] && [ -n "$GC_KEY" ] && [ "$NO_CACHE" != 1 ]; then
    if tsc_stamp "$REPO" "$sha"; then echo "sim-tsc: CACHE HIT: tsc inputs ${GC_KEY:0:12} already passed; PASS recorded for ${sha:0:12} without a job; the pre-push hook will take it"; exit 0; fi
  fi
fi

SIM="${SIM_TSC_BIN:-sim}"
HEAP_MB="${SIM_TSC_HEAP_MB:-6144}"
MEM_GB="${SIM_TSC_MEM_GB:-6}"
# The job reuses the tsbuildinfo its machine kept from the last pass (a per-machine folder outside the job tree: job directories differ per
# sha, and a pulled-back file would need a channel into the next job, which sim does not have). Its mtime is set old so tsc -b always
# re-derives what changed from file hashes instead of trusting timestamps. Measured on the queue: tools/lib/gate-cache.mjs header.
JOB='NOCACHE='"$NO_CACHE"'; CD="${ACJS_TSC_CACHE_DIR:-$HOME/.cache/acjs-gate/tsc}"; BI=dist/tsconfig.tsbuildinfo; if [ ! -x node_modules/.bin/tsc ]; then log=$(mktemp); npm ci --no-audit --no-fund >"$log" 2>&1 || { tail -20 "$log"; echo NPM_CI_FAILED; exit 4; }; fi; FORCE=; if [ "$NOCACHE" = 1 ]; then FORCE=--force; echo TSC_INCREMENTAL=off; elif [ -f "$CD/tsconfig.tsbuildinfo" ]; then mkdir -p dist && cp "$CD/tsconfig.tsbuildinfo" "$BI" && touch -d 2000-01-01 "$BI" && echo TSC_INCREMENTAL=reused; else echo TSC_INCREMENTAL=cold; fi; node --max-old-space-size='"$HEAP_MB"' node_modules/.bin/tsc -b $FORCE; rc=$?; if [ "$rc" = 0 ] && [ "$NOCACHE" != 1 ] && [ -f "$BI" ]; then mkdir -p "$CD" && cp "$BI" "$CD/.bi.$$" && mv -f "$CD/.bi.$$" "$CD/tsconfig.tsbuildinfo"; fi; echo TSC_EXIT=$rc; exit $rc'
timeout -k 30 "${SIM_TSC_CEILING:-50m}" "$SIM" run --class work --caps node --offload --mem "$MEM_GB" --budget 20m --max-wait 25m \
  --source "commit:$sha" --repo dreamweave-web --label "tsc-${sha:0:9}" -- bash -c "$JOB"
rc=$?
case "$rc" in
  0) tsc_stamp "$REPO" "$sha" || { echo "sim-tsc: tsc -b passed but the pass could not be recorded" >&2; exit 1; }
     if [ -n "$GC_KEY" ]; then node "$(dirname "${BASH_SOURCE[0]}")/gate-cache.mjs" tsc-record "$sha" --repo "$REPO" >/dev/null 2>&1 || true; fi
     echo "sim-tsc: PASS, recorded for ${sha:0:12}; the pre-push hook will take it" ;;
  21) echo "sim-tsc: the queue gave no machine in time; nothing recorded (run npx tsc -b locally, or try again)" >&2 ;;
  124|137) echo "sim-tsc: timed out (the job's 20m run budget or the ${SIM_TSC_CEILING:-50m} ceiling); nothing recorded" >&2 ;;
  *) echo "sim-tsc: tsc -b did not pass on the queue (exit $rc); nothing recorded" >&2 ;;
esac
exit "$rc"
