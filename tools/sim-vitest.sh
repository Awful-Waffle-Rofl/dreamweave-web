#!/bin/bash
# Run vitest (or tsc) on whichever machine runs it, finding the client dats there.
#
# usage: bash tools/sim-vitest.sh <vitest args...>      e.g. tests/verify-foo.ts (at least one path)
#        bash tools/sim-vitest.sh --tsc [args]          runs: npx tsc -p . --noEmit [args] (--tsc must be first)
#
# Meant as the command of a `sim run` job (see CLAUDE.md), so it must not assume one
# machine's layout. Exit codes: 3 = no dats found, 4 = npm ci failed; otherwise the
# exit code of vitest/tsc. The last line printed is VITEST_EXIT=<code> or TSC_EXIT=<code>.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

mode=vitest
if [ "${1:-}" = "--tsc" ]; then mode=tsc; shift; fi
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
  npx tsc -p . --noEmit "$@"
  rc=$?
  echo "TSC_EXIT=$rc"
else
  # Targeted runs only: skip the machine-wide suite lock (the job already holds a sim grant).
  export ACJS_TEST_LOCK=0
  npx vitest run "$@"
  rc=$?
  echo "VITEST_EXIT=$rc"
fi
exit "$rc"
