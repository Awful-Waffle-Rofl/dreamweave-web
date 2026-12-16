#!/bin/bash
# sim job command for tools/dc-golden-gen.ts: finds the client dats on whichever machine runs it, runs the generator and
# prints GEN_EXIT=<code>.
# usage: DC_GEN_SHA=<sha of the pre-move commit> bash tools/dc-golden-gen.sh
# Exit codes: 3 = no dats, 4 = npm ci failed, otherwise the generator's.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
dats=""
for d in "${ACJS_DAT_DIR:-}" "/mnt/c/Turbine/Asheron's Call" "$HOME/ace-dats"; do
  if [ -n "$d" ] && [ -f "$d/client_portal.dat" ]; then dats="$d"; break; fi
done
if [ -z "$dats" ]; then echo "no dats"; exit 3; fi
export ACJS_DAT_DIR="$dats"
if [ ! -x node_modules/.bin/tsx ]; then
  log="$(mktemp "${TMPDIR:-/tmp}/dc-golden-npmci.XXXXXX")"
  if ! npm ci --no-audit --no-fund >"$log" 2>&1; then tail -20 "$log"; exit 4; fi
fi
DC_GEN_SHA="${DC_GEN_SHA:?set DC_GEN_SHA}" npx tsx tools/dc-golden-gen.ts
r=$?
echo GEN_EXIT=$r
exit $r
