#!/bin/bash
# Run the vsync-free acgl2 A/B (tools/acgl2-ab-uncapped.ts) over a list of scenarios in one go. Run it under tools/acgl2-live-twin.sh (it needs
# the debug Vite page): bash tools/acgl2-live-twin.sh bash tools/acgl2-ab-uncapped.sh <label-prefix> <reps> <scenario>...  (reps is rounded up to a whole Williams square, see acgl2-ab-uncapped.ts)
# Prints one table per scenario; the files land in runs-acgl2/<label-prefix>-<scenario>/uncapped.json.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
prefix="${1:?label prefix}"; reps="${2:?reps}"; shift 2
rc=0
for scn in "$@"; do
  echo "STEP=ab-$scn START $(date -u +%H:%M:%S)"
  step=0
  npx tsx tools/acgl2-ab-uncapped.ts --scenario "$scn" --label "$prefix-$scn" --reps "$reps" --chunk 100 || step=$?
  [ "$step" -ne 0 ] && rc=$step
  echo "STEP=ab-$scn EXIT=$step END $(date -u +%H:%M:%S)"
done
echo "BATCH_DONE ab"
exit $rc
