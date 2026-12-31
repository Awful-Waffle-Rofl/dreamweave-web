#!/bin/bash
# Break one thing at a time in a copy of the tree and see the tests fail.
set -u
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
tar --exclude=./node_modules --exclude=./.git --exclude='./runs*' -cf - . | tar -xf - -C "$D"; ln -s "$PWD/node_modules" "$D/node_modules"; cd "$D" || exit 2
F=packages/acgl2/src/far/FarScenery.ts; I=packages/acgl2/src/index.ts; P=packages/acgl2/src/programPlan.ts
m() { # name file python-from python-to tests...
  local n=$1 f=$2 a=$3 b=$4; shift 4; cp "$f" "$D/keep"
  python3 - "$f" "$a" "$b" <<'PY' || { echo "MUT $n NOT-APPLIED"; return; }
import sys
f,a,b=sys.argv[1:]; s=open(f).read(); assert s.count(a)==1,(s.count(a),a); open(f,'w').write(s.replace(a,b,1))
PY
  timeout -k 10 100 npx vitest run "$@" > "$D/out" 2>&1; local c=$?
  echo "MUT $n vitest=$c $(grep -a 'Tests ' "$D/out" | sed 's/\x1b\[[0-9;]*m//g' | tr -s ' ') :: $(grep -a '×' "$D/out" | sed 's/\x1b\[[0-9;]*m//g' | head -3 | cut -c1-110 | tr '\n' '|')"
  cp "$D/keep" "$f"; touch "$f"
}
FT=tests/verify-acgl2-far-scenery.ts
m canvas-keeps-idle-count $F 'this.bakeIdle = 0; // made' '// made' $FT
m no-wait-for-pictures $F 'if (m.rec !== null) { ready = false; break; } if (ready) b.born' 'if (false) { ready = false; break; } if (ready) b.born' $FT
m wait-forever $F 'const PICTURE_WAIT_MS = 3000;' 'const PICTURE_WAIT_MS = Infinity;' $FT
m sector-takes-the-last-values $F 'cache.uniform4fv(l.born, s.fade); allIn = false;' 'cache.uniform4fv(l.born, s.fade);' $FT
