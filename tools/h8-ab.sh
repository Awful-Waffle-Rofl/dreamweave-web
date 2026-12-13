#!/bin/bash
# H8/H14 (?animquantum) A/B: three, acgl2 (30 Hz limb posing, the default), acgl2-noaq (every-frame posing), interleaved in ONE job over the crowd (High and
# Classic) and the town square. The page clock runs live (--time live) because a frozen clock steps no animation, so the knob would show
# nothing. Run under the live twin:
#   sim submit --class batch --no-page --budget 60m --mem 5 --source worktree:<abs path> --repo dreamweave-web --label h8-ab \
#     --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh bash tools/h8-ab.sh <reps> <scenario>...
# Prints one table per scenario; the files land in runs-acgl2/h8-<scenario>/uncapped.json.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
reps="${1:?reps}"; shift
rc=0
for scn in "$@"; do
  echo "STEP=h8-$scn START $(date -u +%H:%M:%S)"
  step=0
  npx tsx tools/acgl2-ab-uncapped.ts --scenario "$scn" --label "h8-$scn" --reps "$reps" --chunk 100 \
    --arms three,acgl2,acgl2-noaq --time live --verdict-gpu || step=$?
  [ "$step" -ne 0 ] && rc=$step
  echo "STEP=h8-$scn EXIT=$step END $(date -u +%H:%M:%S)"
done
echo "BATCH_DONE h8"
exit $rc
