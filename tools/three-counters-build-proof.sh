#!/usr/bin/env bash
# Proves (1) the default build differs from BASE_REF's only by the inert three-texonly patch, and (2) the three-counters transform changes nothing unless
# ACJS_THREE_COUNTERS=1 is set, and that setting it makes a different build.
#
#   bash tools/three-counters-build-proof.sh [BASE_REF]      (BASE_REF default origin/main; run from any worktree with node_modules)
#
# The three-texonly patch (tools/lib/three-texonly.ts) is compiled into EVERY build, so a plain "base == default" no longer holds. Four production builds of
# THIS worktree, same inputs (ACJS_BUILD_ID, edition and URL-override flags pinned, so build-id.txt is stable), each into its own folder under $PROOF_DIR
# (default /tmp/three-counters-proof):
#   base      the BASE_REF's vite.config.ts unchanged (no knowledge of either plugin), ACJS_THREE_COUNTERS unset
#   patched   the BASE_REF's vite.config.ts plus ONLY threeTexOnlyPlugin() (a wrapper config appends it), ACJS_THREE_COUNTERS unset
#   default   this branch's vite.config.ts, ACJS_THREE_COUNTERS unset
#   counters  this branch's vite.config.ts, ACJS_THREE_COUNTERS=1
# It hashes every file of each output (sorted path + sha256 of the content, then one sha256 over that list) and checks
#   patched == default  (this branch's config differs from BASE_REF's only by the texonly plugin, and the counters plugin and its import change nothing
#                        when the variable is unset), with the texonly flag names present in both and absent from base, so base != default only by the patch,
#   default != counters, with __threeCounters present only in the counters build.
# Exit 0 proven; 1 a check failed; 2 a build failed. Every build runs under timeout and at low priority.
set -u
BASE_REF=${1:-origin/main}
PROOF_DIR=${PROOF_DIR:-/tmp/three-counters-proof}
BUDGET=${BUILD_BUDGET_SECS:-1200}
ROOT=$(git rev-parse --show-toplevel) || exit 2
cd "$ROOT" || exit 2
BASE_CFG="$ROOT/vite.config.base-proof.ts"
PATCHED_CFG="$ROOT/vite.config.base-patched-proof.ts"
trap 'rm -f "$BASE_CFG" "$PATCHED_CFG"' EXIT
git show "$BASE_REF:vite.config.ts" > "$BASE_CFG" || { echo "cannot read vite.config.ts at $BASE_REF"; exit 2; }
# BASE_REF's config with exactly one thing added: the texonly build plugin.
cat > "$PATCHED_CFG" <<'CFG'
import type { ConfigEnv, UserConfig, UserConfigFnObject } from 'vite';
import base from './vite.config.base-proof.ts';
import { threeTexOnlyPlugin } from './tools/lib/three-texonly.ts';

export default (env: ConfigEnv): UserConfig => {
  const cfg = (base as UserConfigFnObject)(env);
  return { ...cfg, plugins: [...(cfg.plugins ?? []), threeTexOnlyPlugin()] };
};
CFG
rm -rf "$PROOF_DIR"; mkdir -p "$PROOF_DIR"

build() { # name config [env assignments...]
  local name=$1 cfg=$2; shift 2
  echo "[proof] building $name"
  env -u ACJS_THREE_COUNTERS ACJS_BUILD_ID=three-counters-proof VITE_ACJS_EDITION=dreamweave VITE_ACJS_URL_OVERRIDES=1 "$@" \
    timeout -k 30 "$BUDGET" nice -n 19 npx vite build --config "$cfg" --outDir "$PROOF_DIR/$name" --emptyOutDir > "$PROOF_DIR/$name.log" 2>&1
  local rc=$?
  if [ $rc -ne 0 ] || [ ! -f "$PROOF_DIR/$name/index.html" ]; then echo "[proof] $name build FAILED (exit $rc), see $PROOF_DIR/$name.log"; tail -15 "$PROOF_DIR/$name.log"; exit 2; fi
}
tree_hash() { (cd "$PROOF_DIR/$1" && find . -type f | LC_ALL=C sort | while read -r f; do printf '%s %s\n' "$f" "$(sha256sum < "$f" | cut -d' ' -f1)"; done) > "$PROOF_DIR/$1.files"; sha256sum < "$PROOF_DIR/$1.files" | cut -d' ' -f1; }

build base "$BASE_CFG"
build patched "$PATCHED_CFG"
build default "$ROOT/vite.config.ts"
build counters "$ROOT/vite.config.ts" ACJS_THREE_COUNTERS=1

H_BASE=$(tree_hash base); H_PATCHED=$(tree_hash patched); H_DEFAULT=$(tree_hash default); H_COUNTERS=$(tree_hash counters)
echo "[proof] files: base $(wc -l < "$PROOF_DIR/base.files"), patched $(wc -l < "$PROOF_DIR/patched.files"), default $(wc -l < "$PROOF_DIR/default.files"), counters $(wc -l < "$PROOF_DIR/counters.files")"
echo "[proof] base     $H_BASE   (vite.config.ts of $BASE_REF, variable unset)"
echo "[proof] patched  $H_PATCHED   ($BASE_REF vite.config.ts plus threeTexOnlyPlugin only, variable unset)"
echo "[proof] default  $H_DEFAULT   (this branch, variable unset)"
echo "[proof] counters $H_COUNTERS   (this branch, ACJS_THREE_COUNTERS=1)"
fail=0
if [ "$H_PATCHED" = "$H_DEFAULT" ]; then echo "[proof] OK   patched == default: the default build differs from $BASE_REF only by the texonly patch"; else echo "[proof] FAIL patched != default"; diff "$PROOF_DIR/patched.files" "$PROOF_DIR/default.files" | head -20; fail=1; fi
t_base=$(grep -rl "textureOnlySwitch" "$PROOF_DIR/base" --include='*.js' | wc -l)
t_default=$(grep -rl "textureOnlySwitch" "$PROOF_DIR/default" --include='*.js' | wc -l)
if [ "$H_BASE" != "$H_DEFAULT" ] && [ "$t_base" -eq 0 ] && [ "$t_default" -ge 1 ]; then echo "[proof] OK   base != default, and textureOnlySwitch is in $t_default default-build chunk(s) and in none of the base build"; else echo "[proof] FAIL texonly chunks: base $t_base, default $t_default (or base == default)"; fail=1; fi
if [ "$H_DEFAULT" != "$H_COUNTERS" ]; then echo "[proof] OK   default != counters: the variable changes the output"; else echo "[proof] FAIL the counters build is identical to the default"; fail=1; fi
n_default=$(grep -rl "__threeCounters" "$PROOF_DIR/default" --include='*.js' | wc -l)
n_counters=$(grep -rl "__threeCounters" "$PROOF_DIR/counters" --include='*.js' | wc -l)
if [ "$n_default" -eq 0 ] && [ "$n_counters" -ge 1 ]; then echo "[proof] OK   __threeCounters appears in $n_counters counters-build chunk(s) and in none of the default build"; else echo "[proof] FAIL __threeCounters chunks: default $n_default, counters $n_counters"; fail=1; fi
exit $fail
