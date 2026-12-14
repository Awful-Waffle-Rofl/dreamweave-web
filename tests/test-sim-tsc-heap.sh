#!/bin/bash
# Self-test of the heap/memory flags in tools/sim-tsc.sh (local, no sim): bash tests/test-sim-tsc-heap.sh
# A fake SIM_TSC_BIN records its arguments and fails (exit 9), so no stamp is ever written.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
cat > "$T/fakesim" <<'F'
#!/bin/bash
printf '%s\n' "$@" > "$SIM_TSC_ARGS"
exit 9
F
chmod +x "$T/fakesim"
export SIM_TSC_BIN="$T/fakesim" SIM_TSC_ARGS="$T/args"
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }
has() { grep -qF -- "$2" "$SIM_TSC_ARGS"; }

# a throwaway commit whose tree has no stamp
R="$T/repo"; git init -q "$R"; git -C "$R" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m t
run() { (cd "$R" && env "$@" bash "$OLDPWD/tools/sim-tsc.sh" HEAD >/dev/null 2>&1); echo $?; }

check "fake sim exit passes through" "$(run X=1)" "9"
check "default --mem 6" "$(grep -x -A0 -- '--mem' "$SIM_TSC_ARGS" >/dev/null && grep -x -A1 -- '--mem' "$SIM_TSC_ARGS" | tail -1)" "6"
has x "--max-old-space-size=6144" && check "default heap flag" 1 1 || check "default heap flag" missing present
run SIM_TSC_HEAP_MB=4096 SIM_TSC_MEM_GB=5 >/dev/null
check "override --mem" "$(grep -x -A1 -- '--mem' "$SIM_TSC_ARGS" | tail -1)" "5"
has x "--max-old-space-size=4096" && check "override heap flag" 1 1 || check "override heap flag" missing present
exit $fail
