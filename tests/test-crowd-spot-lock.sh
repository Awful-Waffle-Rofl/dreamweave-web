#!/bin/bash
# Self-test of tools/crowd-spot-lock.sh (local, no sim): bash tests/test-crowd-spot-lock.sh
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
H=tools/crowd-spot-lock.sh
export CROWD_SPOT_LOCK_DIR; CROWD_SPOT_LOCK_DIR=$(mktemp -d)
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }

out=$(bash $H -- echo env CROWD_SPOT={spot} x {spot} 2>/dev/null)
check "substring substitution" "$out" "env CROWD_SPOT=0 x 0"
out=$(bash $H -- bash -c 'echo $CROWD_SPOT' 2>/dev/null)
check "env exported" "$out" "0"
bash $H -- bash -c 'exit 7' 2>/dev/null; check "exit code passthrough" "$?" "7"
bash $H --spots 5 -- true 2>/dev/null; check "spots > 4 is a usage error" "$?" "2"
bash $H 2>/dev/null; check "no command is a usage error" "$?" "2"
bash $H --first x -- true 2>/dev/null; check "bad number is a usage error" "$?" "2"

# two holders take spots 0 and 1; with --spots 2 a third finds none
bash $H --spots 2 -- sleep 6 2>/dev/null & p1=$!
sleep 0.5
bash $H --spots 2 -- sleep 6 2>/dev/null & p2=$!
sleep 0.5
bash $H --spots 2 --wait 0 -- true 2>/dev/null; check "75 when no spot is free" "$?" "75"
out=$(bash $H --first 1 --spots 3 -- echo '{spot}' 2>/dev/null); check "next free spot after two held" "$out" "2"
wait "$p1" "$p2"

# an orphaned grandchild must not keep the spot locked
PIDF=$CROWD_SPOT_LOCK_DIR/orphan.pid
bash $H --spots 1 -- bash -c 'sleep 20 & echo $! > "$0"' "$PIDF" >/dev/null 2>&1
bash $H --spots 1 --wait 0 -- true 2>/dev/null; check "orphan does not hold the lock" "$?" "0"
kill "$(cat "$PIDF")" 2>/dev/null || true
exit $fail
