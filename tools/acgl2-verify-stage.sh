#!/bin/bash
# acgl2-verify-stage.sh <rev> - stage the PARENT tree for a sim job (tools/acgl2-verify-ab.sh): writes ab-parent.tgz (git archive of <rev>) and ab-parent.sha into this tree's root.
# A synced worktree has no .git, so the job cannot archive the parent itself on another PC; the tarball has to travel with the tree. It is gitignored (.gitignore: ab-parent.tgz, ab-parent.sha), and a `--source worktree:` sync did NOT carry it (sim job 20261214065132-10a2d2 exited 2, "need --parent"): submit with a `--source commit:<sha>` whose commit force-adds both files (a scratch commit made with `git commit-tree`, never pushed), or run the job where .git is present and pass `--parent <rev>`.
# Delete both files after the job ends (`rm ab-parent.tgz ab-parent.sha`), and never commit them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
REV="${1:?usage: tools/acgl2-verify-stage.sh <rev>}"
SHA=$(git rev-parse --verify "$REV^{commit}")
git archive --format=tar.gz -o ab-parent.tgz "$SHA"
printf '%s\n' "$SHA" > ab-parent.sha
echo "staged $SHA: $(du -h ab-parent.tgz | cut -f1)"
