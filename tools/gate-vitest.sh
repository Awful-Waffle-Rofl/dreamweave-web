#!/bin/bash
# Run vitest on the sim queue with the result cache (owner-approved 2026-12-14). Run it on the machine that holds the cache store
# (the main PC); sim machines keep no state. See tools/lib/gate-cache.mjs for what makes a cached pass reusable.
#
# usage: bash tools/gate-vitest.sh [options] -- <vitest filters...>        blocking: queue, run, record, print the verdict
#        bash tools/gate-vitest.sh [options] --submit -- <filters...>      queue only; prints "JOB <id>" and "PLAN <file>"
#        bash tools/gate-vitest.sh --record <job id>                       after a --submit job ended: store its passes, print the summary
#   --rev SHA        the commit to test (default HEAD; committed content only, like sim-tsc.sh)
#   --set NAME       wide = the lander's batch set minus the milestone files; milestone = the slow real-dat files, always run fresh
#                    (--no-cache is implied; tools/gate-cache/sets.json)
#   --no-cache       run every file (the lander's one uncached wide run per batch); passes are still recorded
#   --no-record      do not store anything from this run
#   --pre CMD        a shell command run in the same job first (boundary check, selftests); it runs under `set -e`, and ANY failure in it
#                    fails the job (the exit code becomes its status) even when vitest passes; vitest still runs so its passes are recorded
#   --label L  --budget DUR  --max-wait DUR  --mem GB    sim options (defaults: gate-vt, 45m, 30m, 7)
# Output ends with:  CACHE hits=N runs=M uncacheable=K   (hits = skipped on a cached pass; runs = files that ran, uncacheable included)
# Exit: the job's (vitest's) exit code; 21 = the queue gave no machine; 2 = usage. The cache never changes a verdict: a missing
# esbuild, a corrupt store or any planner error means every file runs.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
REPO="$PWD"
SIM="${SIM_VT_BIN:-sim}"
GC=(node "$REPO/tools/gate-cache.mjs")
rev=HEAD; set_name=""; nocache=0; norecord=0; pre=""; label="gate-vt"; budget=45m; maxwait=30m; mem=7; submit=0; record_job=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rev) rev="$2"; shift 2 ;;
    --set) set_name="$2"; shift 2 ;;
    --no-cache) nocache=1; shift ;;
    --no-record) norecord=1; shift ;;
    --pre) pre="$2"; shift 2 ;;
    --label) label="$2"; shift 2 ;;
    --budget) budget="$2"; shift 2 ;;
    --max-wait) maxwait="$2"; shift 2 ;;
    --mem) mem="$2"; shift 2 ;;
    --submit) submit=1; shift ;;
    --record) record_job="$2"; shift 2 ;;
    --) shift; break ;;
    *) echo "gate-vitest: unknown option $1 (filters go after --)" >&2; exit 2 ;;
  esac
done
# the milestone set exists to re-check real dats from scratch: it never takes a cached pass (it still records its own passes)
[ "$set_name" = milestone ] && nocache=1
common="$(git rev-parse --git-common-dir)"; case "$common" in /*) ;; *) common="$REPO/$common" ;; esac
CACHE="${ACJS_GATE_CACHE_DIR:-$common/acjs-gate/cache}"
PLANS="$CACHE/plans"; mkdir -p "$PLANS"

record() { # job id: pull the results, store the passes, print the summary
  local job="$1" plan="$PLANS/$1.json" art res
  [ -f "$plan" ] || { echo "gate-vitest: no plan for job $job (looked for $plan)" >&2; return 2; }
  art="$("$SIM" artifacts "$job" 2>&1)"
  res="$(printf '%s\n' "$art" | grep -o '[^ ]*results\.json' | head -1)"
  if [ -z "$res" ] || [ ! -f "$res" ]; then
    echo "gate-vitest: no results.json pulled for $job; nothing recorded" >&2
    echo "CACHE hits=$(node -p "require('$plan').counts.hits") runs=? uncacheable=?"
    return 0
  fi
  local extra=""; [ "$(node -p "require('$plan').noRecord ? 1 : 0")" = 1 ] && extra="--no-record"
  "${GC[@]}" record --plan "$plan" --results "$res" $extra
}

if [ -n "$record_job" ]; then record "$record_job"; exit $?; fi
[ $# -gt 0 ] || [ -n "$set_name" ] || { echo "usage: bash tools/gate-vitest.sh [options] -- <vitest filters...>" >&2; exit 2; }

sha="$(git rev-parse -q --verify "$rev^{commit}")" || { echo "gate-vitest: no such commit: $rev" >&2; exit 2; }
plan="$PLANS/plan-${sha:0:9}-$$.json"
planargs=(plan --rev "$sha" --out "$plan" --repo "$REPO")
[ -n "$set_name" ] && planargs+=(--set "$set_name")
[ "$nocache" = 1 ] && planargs+=(--no-cache)
"${GC[@]}" "${planargs[@]}" -- "$@" || { echo "gate-vitest: the planner failed; running everything uncached" >&2; plan=""; }

[ -n "$plan" ] && [ ! -f "$plan" ] && { echo "gate-vitest: the planner exited 0 but wrote no plan; running everything uncached" >&2; plan=""; }
skipgz=""; major=""
if [ -n "$plan" ] && [ -f "$plan.skipgz" ]; then skipgz="$(cat "$plan.skipgz")"; major="$(node -p "require('$plan').nodeMajor")"; fi
# the filters the job runs: the set's filters (or the milestone files) when --set is used, else the ones given
if [ -z "$plan" ] && [ -n "$set_name" ]; then echo "gate-vitest: --set needs the planner (it expands the set); fix the planner error above and rerun" >&2; exit 2; fi
if [ -n "$plan" ]; then mapfile -t vfilters < <(node -p "require('$plan').filters.join('\n')"); else vfilters=("$@"); fi
vargs=(--cache-trace)
[ -n "$major" ] && vargs+=(--cache-major "$major")
[ -n "$skipgz" ] && vargs+=(--cache-skip-gz "$skipgz")
q() { printf '%q ' "$@"; }
# the job's exit status is the --pre status when that failed, else vitest's: a red boundary check must never read green
pre_part=""; [ -n "$pre" ] && pre_part="( set -e; $pre ); p=\$?; echo PRE_EXIT=\$p; "
tail_part="; r=\$?; if [ \"\${p:-0}\" -ne 0 ]; then r=\$p; fi; echo VT_EXIT=\$r; exit \$r"
if [ -n "$plan" ]; then
  job_cmd="${pre_part}bash tools/sim-vitest.sh $(q "${vargs[@]}") -- $(q "${vfilters[@]}")${tail_part}"
else
  # an unplanned run (planner failed) keeps the plain command: no tracer, nothing to record
  job_cmd="${pre_part}bash tools/sim-vitest.sh $(q "${vfilters[@]}")${tail_part}"
fi

# --no-offload: the GitHub machine has no client dats, so sim-vitest.sh would stop there (exit 3) and the job would only start over locally.
job="$("$SIM" submit --class work --caps node --no-offload --mem "$mem" --budget "$budget" --source "commit:$sha" --repo dreamweave-web --label "$label" \
  --pull .gate-cache-out/results.json -- bash -c "$job_cmd")" || { echo "gate-vitest: sim submit failed" >&2; exit 2; }
job="$(printf '%s' "$job" | tail -1)"
if [ -n "$plan" ]; then
  mv "$plan" "$PLANS/$job.json"; [ -f "$plan.skipgz" ] && mv "$plan.skipgz" "$PLANS/$job.json.skipgz"
  if [ "$norecord" = 1 ]; then node -e "const f='$PLANS/$job.json';const p=require(f);p.noRecord=true;require('fs').writeFileSync(f,JSON.stringify(p))"; fi
fi
echo "JOB $job"; echo "PLAN $PLANS/$job.json"
if [ "$submit" = 1 ]; then exit 0; fi
timeout -k 30 "${SIM_VT_CEILING:-3h}" "$SIM" wait "$job" --max-wait "$maxwait"
rc=$?
if [ "$rc" = 21 ]; then echo "gate-vitest: the queue gave no machine in time" >&2; exit 21; fi
[ -n "$plan" ] && record "$job"
exit "$rc"
