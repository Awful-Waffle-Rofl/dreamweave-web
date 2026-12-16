#!/bin/bash
# Run tools/draw-census.ts on whichever machine runs it, finding the client dats there (the census needs dat/ at the repo root).
#
# usage: bash tools/sim-draw-census.sh <draw-census args...>      e.g. --acgl2 --check
#
# Meant as the command of a `sim run` job (see tools/sim-vitest.sh for the pattern). Exit codes: 7 = no dats found, 4 = npm ci
# failed; otherwise draw-census's own (2 bad args, 3 check found a rise, 4 calibration, 5 budget refusal, 6 acgl2 baseline refused for dropped blocks). The last line printed is CENSUS_EXIT=<code>.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

dats=""
for d in "${ACJS_DAT_DIR:-}" "/mnt/c/Turbine/Asheron's Call" "$HOME/ace-dats"; do
  if [ -n "$d" ] && [ -f "$d/client_portal.dat" ]; then dats="$d"; break; fi
done
if [ -z "$dats" ]; then
  echo "no dats (looked in \$ACJS_DAT_DIR, /mnt/c/Turbine/Asheron's Call, \$HOME/ace-dats)"
  exit 7
fi
echo "DATS=$dats"
# The census opens dat/client_portal.dat and dat/client_cell_1.dat under the repo root.
if [ -L dat ] || [ -e dat ]; then
  if [ -L dat ]; then ln -sfn "$dats" dat; fi
else
  ln -s "$dats" dat
fi

if [ ! -x node_modules/.bin/tsx ]; then
  log="$(mktemp "${TMPDIR:-/tmp}/sim-npmci.XXXXXX")"
  trap 'rm -f "$log"' EXIT
  if ! npm ci --no-audit --no-fund >"$log" 2>&1; then tail -20 "$log"; exit 4; fi
fi

export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=3072}"
npx tsx tools/draw-census.ts "$@"
rc=$?
echo "CENSUS_EXIT=$rc"
exit "$rc"
