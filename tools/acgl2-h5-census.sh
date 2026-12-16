#!/bin/bash
# acgl2-h5-census.sh - WebGL calls per frame (tools/gl-call-census.ts) of the three.js arm and the acgl2 arm of one scenario in ONE sim job (H5).
#
#   sim submit --class batch --no-page --budget 30m --mem 5 --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 --label h5-census -- \
#     bash tools/acgl2-live-twin.sh bash tools/acgl2-h5-census.sh <scenario>
#
# Order three, acgl2 (the acgl2 arm is `--param acgl2=1`). Writes runs-acgl2/h5-census-<scenario>-<arm>/gl-census-*.json and prints the table. One CENSUS_EXIT= line per arm.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
[ $# -eq 1 ] || { echo "usage: acgl2-h5-census.sh <scenario>"; exit 64; }
scn=$1
for arm in three acgl2; do
  extra=()
  [ "$arm" = acgl2 ] && extra=(--param acgl2=1)
  npx tsx tools/gl-call-census.ts --scenario "$scn" --frames 120 --out-dir "runs-acgl2/h5-census-${scn}-${arm}" "${extra[@]}"
  echo "CENSUS_EXIT ${arm}=$?"
done
