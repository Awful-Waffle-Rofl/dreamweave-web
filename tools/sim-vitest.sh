#!/bin/bash
# Run vitest (or tsc) on whichever machine runs it, finding the client dats there.
#
# usage: bash tools/sim-vitest.sh <vitest args...>      e.g. tests/verify-foo.ts (at least one path)
#        bash tools/sim-vitest.sh --tsc [args]          runs: npx tsc -p . --noEmit [args] (--tsc must be first). Submit it with `--mem 6`:
#                                                       node may use up to 6144 MB (SIM_TSC_HEAP_MB in the job's own environment changes that)
#        bash tools/sim-vitest.sh --cache-trace [--cache-major N] [--cache-skip-gz B64] -- <vitest args...>
#                                                       the gate cache's job side (tools/gate-vitest.sh builds this command): vitest with the
#                                                       read tracer, minus the files in the skip list (gzip+base64, one path per line), then
#                                                       .gate-cache-out/results.json for the client to pull back. If this machine's Node major
#                                                       is not N the skip list is dropped and everything runs.
#
# Meant as the command of a `sim run` job (see CLAUDE.md), so it must not assume one
# machine's layout. Exit codes: 3 = no dats found, 4 = npm ci failed; otherwise the
# exit code of vitest/tsc. The last line printed is VITEST_EXIT=<code> or TSC_EXIT=<code>.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

mode=vitest
cache=0; cache_major=""; skip_gz=""
if [ "${1:-}" = "--tsc" ]; then mode=tsc; shift; fi
while [ "$mode" = vitest ]; do
  case "${1:-}" in
    --cache-trace) cache=1; shift ;;
    --cache-major) cache_major="${2:-}"; shift 2 ;;
    --cache-skip-gz) skip_gz="${2:-}"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ "$mode" = vitest ] && [ $# -eq 0 ]; then
  echo "usage: bash tools/sim-vitest.sh <vitest args, at least one test path...> | --tsc [tsc args...]"
  exit 2
fi

# ACJS_DAT_DIR must name the folder that holds client_portal.dat itself.
dats=""
for d in "${ACJS_DAT_DIR:-}" "/mnt/c/Turbine/Asheron's Call" "$HOME/ace-dats"; do
  if [ -n "$d" ] && [ -f "$d/client_portal.dat" ]; then dats="$d"; break; fi
done
if [ -z "$dats" ] && [ "$mode" = vitest ]; then
  echo "no dats (looked in \$ACJS_DAT_DIR, /mnt/c/Turbine/Asheron's Call, \$HOME/ace-dats)"
  exit 3
fi
if [ -n "$dats" ]; then export ACJS_DAT_DIR="$dats"; fi
echo "DATS=${dats:-<none, not needed for --tsc>}"

if [ ! -x node_modules/.bin/vitest ]; then
  log="$(mktemp "${TMPDIR:-/tmp}/sim-npmci.XXXXXX")"
  trap 'rm -f "$log"' EXIT
  if ! npm ci --no-audit --no-fund >"$log" 2>&1; then tail -20 "$log"; exit 4; fi
fi

if [ "$mode" = tsc ]; then
  # Node's default heap is too small for this tree on some machines (exit 134), so ask for the size tools/sim-tsc.sh uses. A caller's own size wins.
  case "${NODE_OPTIONS:-}" in
    *max-old-space-size*|*max_old_space_size*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=${SIM_TSC_HEAP_MB:-6144}" ;;
  esac
  npx tsc -p . --noEmit "$@"
  rc=$?
  echo "TSC_EXIT=$rc"
else
  # Targeted runs only: skip the machine-wide suite lock (the job already holds a sim grant).
  export ACJS_TEST_LOCK=0
  if [ "$cache" = 1 ]; then
    out="$PWD/.gate-cache-out"; rm -rf "$out"; mkdir -p "$out"
    export ACJS_GATE_TRACE_DIR="$out/trace"
    export ACJS_GATE_UNHANDLED_FILE="$out/unhandled.json"
    # the ambient switches the tracer treats as inert are pinned, so a pass means the same on every machine
    export TZ=UTC LANG=C.UTF-8 LC_ALL=C.UTF-8; unset CI
    extra=()
    if [ -n "$skip_gz" ]; then
      if [ -n "$cache_major" ] && [ "$(node -p 'process.versions.node.split(".")[0]')" != "$cache_major" ]; then
        echo "CACHE node major differs from the plan's ($cache_major): the skip list is dropped, everything runs"
      elif printf '%s' "$skip_gz" | base64 -d 2>/dev/null | gunzip > "$out/skip.txt" 2>/dev/null && [ -s "$out/skip.txt" ]; then
        export ACJS_GATE_SKIP_FILE="$out/skip.txt"
        extra+=(--passWithNoTests)
        echo "CACHE skipping $(grep -c . "$out/skip.txt") file(s) with a cached pass or in a deferred set"
      else
        echo "CACHE skip list unreadable: everything runs"
      fi
    fi
    npx vitest run --config tools/gate-cache/vitest.cache.config.mjs --reporter=default --reporter=json --reporter=./tools/gate-cache/unhandled-reporter.mjs --outputFile.json="$out/vitest.json" ${extra[@]+"${extra[@]}"} "$@"
    rc=$?
    node tools/gate-cache/job-finish.mjs "$out/vitest.json" "$out/trace" "$out/results.json" "$rc" "$out/unhandled.json" || echo "CACHE job-finish failed: nothing to record"
  else
    npx vitest run "$@"
    rc=$?
  fi
  echo "VITEST_EXIT=$rc"
fi
exit "$rc"
