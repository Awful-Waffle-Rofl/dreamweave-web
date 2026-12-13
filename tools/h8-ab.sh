#!/bin/bash
# H8 (?animquantum) A/B: three, acgl2, acgl2 + animation quantum, acgl2 + quantum + no pose blend, interleaved in ONE job over the crowd (High and
# Classic) and the town square. The page clock advances per frame (--advance-ms) because a frozen clock steps no animation, so the knob would show
# nothing. Run under the live twin:
#   sim submit --class batch --no-page --budget 60m --mem 5 --source worktree:<abs path> --repo dreamweave-web --label h8-ab \
#     --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh bash tools/h8-ab.sh <reps> <advance-ms> <scenario>...
# Prints one table per scenario; the files land in runs-acgl2/h8-<scenario>/uncapped.json.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
reps="${1:?reps}"; adv="${2:?advance-ms}"; shift 2
rc=0
for scn in "$@"; do
  echo "STEP=h8-$scn START $(date -u +%H:%M:%S)"
  step=0
  npx tsx tools/acgl2-ab-uncapped.ts --scenario "$scn" --label "h8-$scn" --reps "$reps" --chunk 100 \
    --arms three,acgl2,acgl2-aq,acgl2-aq-npb --advance-ms "$adv" --verdict-gpu || step=$?
  [ "$step" -ne 0 ] && rc=$step
  echo "STEP=h8-$scn EXIT=$step END $(date -u +%H:%M:%S)"
done
echo "BATCH_DONE h8"
exit $rc
