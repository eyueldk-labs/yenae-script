#!/bin/bash
# Did every check pass on this commit of main? For the release workflow's gate:
#
#   GH_TOKEN=... GITHUB_REPOSITORY=<owner>/<name> scripts/checks-passed.sh <commit>
#
# A push starts only the checks whose files it changed. So a check's newest run on main up to this commit counts, if none
# of the files that start it changed since. Needs the whole history, and `gh`.
set -euo pipefail

commit=$1
git merge-base --is-ancestor "$commit" origin/main || { echo "$commit is not on main."; exit 1; }

for check in ci shell update remote; do
  file=.github/workflows/$check.yml
  # The push trigger's filter, as patterns for git, whose * also matches slashes.
  push=$(sed -n '/^  push:/,/^  [a-z_]*:$/p' "$file")
  ignored=$(sed -n 's/^    paths-ignore: //p' <<< "$push")
  started=$(sed -n 's/^    paths: //p' <<< "$push")
  if [ -n "$ignored" ]; then
    mapfile -t files < <(jq -r '.[] | ":(exclude)" + .' <<< "$ignored")
    files=(. "${files[@]}")
  else
    mapfile -t files < <(jq -r '.[]' <<< "$started")
  fi
  if [ "${#files[@]}" = 0 ]; then echo "Can't read which files start $check."; exit 1; fi

  runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$check.yml/runs?branch=main&per_page=100" \
    --jq '.workflow_runs[] | select(.event != "pull_request") | "\(.head_sha) \(.status) \(.conclusion)"')
  tested=
  while read -r sha state; do
    if git merge-base --is-ancestor "$sha" "$commit" 2> /dev/null; then tested=$sha; break; fi
  done <<< "$runs"
  if [ -z "$tested" ]; then echo "$check: no run found up to this commit."; exit 1; fi
  echo "$check: $state on ${tested::7}"
  if [ "$state" != "completed success" ]; then exit 1; fi
  if ! git diff --quiet "$tested" "$commit" -- "${files[@]}"; then echo "$check has not run since its files changed."; exit 1; fi
done
echo "Every check passed on $commit."
