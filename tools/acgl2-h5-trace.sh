#!/bin/bash
# acgl2-h5-trace.sh - record perf-trace runs of the three.js arm and the acgl2 arm of one or more scenarios in ONE sim job (hypothesis H5: where the GPU goes).
#
#   sim submit --class batch --no-page --budget 40m --mem 5 --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 --label h5-trace -- \
#     bash tools/acgl2-live-twin.sh bash tools/acgl2-h5-trace.sh <scenario> [<scenario> ...]
#
# Per scenario the order is three, acgl2, acgl2, three (ABBA, so a drift in the machine does not favour one arm). The acgl2 arm is `--param acgl2=1`
# H5_ORDER="three acgl2" shortens the order. (the page must be a debug build: acgl2-live-twin.sh serves one). Extra perf-trace flags ride in H5_TRACE_ARGS (for example H5_TRACE_ARGS="--seconds 5").
# Writes runs-acgl2/h5-<scenario>-<arm>-<n>/ (trace.json.gz, trace-run.json, summary.json, summary.md). The last lines are one TRACE_EXIT= line per run.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
[ $# -ge 1 ] || { echo "usage: acgl2-h5-trace.sh <scenario> [<scenario> ...]"; exit 64; }
RUNS=runs-acgl2
n=0
for scn in "$@"; do
  i=0
  for arm in ${H5_ORDER:-three acgl2 acgl2 three}; do
    i=$((i + 1))
    label="${H5_LABEL_PREFIX:-h5-}${scn}-${arm}-${i}"
    extra=()
    [ "$arm" = acgl2 ] && extra=(--param acgl2=1)
    # shellcheck disable=SC2086
    npx tsx tools/perf-trace.ts --scenario "$scn" --seconds 8 --label "$label" --runs-dir "$RUNS" ${H5_TRACE_ARGS:-} "${extra[@]}"
    rc=$?
    echo "TRACE_EXIT ${label}=${rc}"
    n=$((n + 1))
  done
done
echo "TRACES_DONE=${n}"
