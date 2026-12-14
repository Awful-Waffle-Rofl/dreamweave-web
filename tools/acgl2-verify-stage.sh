#!/bin/bash
# acgl2-verify-stage.sh <rev> - stage the PARENT tree for a sim job (tools/acgl2-verify-ab.sh): writes ab-parent.tgz (git archive of <rev>) and ab-parent.sha into this tree's root.
# A synced worktree has no .git, so the job cannot archive the parent itself on another PC; the tarball travels with the tree (it is untracked and not ignored, so the sync sends it).
# Delete both files after the job ends (`rm ab-parent.tgz ab-parent.sha`), and never commit them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
REV="${1:?usage: tools/acgl2-verify-stage.sh <rev>}"
SHA=$(git rev-parse --verify "$REV^{commit}")
git archive --format=tar.gz -o ab-parent.tgz "$SHA"
printf '%s\n' "$SHA" > ab-parent.sha
echo "staged $SHA: $(du -h ab-parent.tgz | cut -f1)"
