#!/bin/bash
# H8 (?animquantum) check job: the unit tests for the pose quantum and the A/B harness change, then the whole-tree type check (errors in the files
# this branch touches are listed). Run on the sim queue (--class work --caps node). Exit 0 = tests passed and no type error in a touched file.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
export NODE_OPTIONS=--max-old-space-size=4500
[ -d node_modules ] || timeout -k 30 600 npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 || { echo "npm ci failed"; exit 6; }
timeout -k 30 600 npx vitest run tests/verify-anim-quantum.ts tests/verify-anim-quantum-consumer.ts tests/verify-acgl2-ab-uncapped.ts tests/verify-anim-pose-blend.ts tests/verify-animation-system.ts
vt=$?
echo "VITEST_EXIT=$vt"
log=$(mktemp "${TMPDIR:-/tmp}/h8-tsc.XXXXXX")
timeout -k 30 900 npx tsc -b >"$log" 2>&1
echo "TSC_EXIT=$? total_error_lines=$(grep -c 'error TS' "$log")"
touched=$(grep -E 'error TS' "$log" | grep -E 'AnimatedEntity|ServerObjectManager|renderer/src/main|acgl2-ab|verify-anim-quantum|verify-acgl2-ab' | head -20)
if [ -n "$touched" ]; then echo "TYPE ERRORS IN TOUCHED FILES:"; echo "$touched"; tc=1; else echo "no type errors in touched files"; tc=0; fi
rm -f "$log"
[ "$vt" -eq 0 ] && [ "$tc" -eq 0 ]
