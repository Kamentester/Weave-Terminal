#!/usr/bin/env bash
set -euo pipefail

# Write a deterministic repository-content snapshot. The output includes the
# worktree diff, index diff, and hashes of untracked/ignored files that are not
# explicitly allowed build or OS artefacts. It is observational: no Git state
# is changed.

if [[ $# -ne 2 ]]; then
  echo "usage: hermetic-snapshot.sh <repo-root> <snapshot-file>" >&2
  exit 2
fi

REPO_ROOT=$1
SNAPSHOT=$2
cd "$REPO_ROOT"

allowed_path() {
  local path=$1
  case "$path" in
    dist|dist/*|node_modules|node_modules/*|.DS_Store|*/.DS_Store) return 0 ;;
    *) return 1 ;;
  esac
}

file_mode() {
  local path=$1
  stat -f '%Lp' -- "$path" 2>/dev/null || stat -c '%a' -- "$path" 2>/dev/null || printf 'unknown'
}

{
  printf '%s\n' '--- worktree ---'
  git diff --no-ext-diff --binary HEAD -- \
    ':(exclude,glob)dist/**' \
    ':(exclude,glob)node_modules/**' \
    ':(exclude,glob)**/.DS_Store'
  printf '%s\n' '--- index ---'
  git diff --no-ext-diff --cached --binary HEAD -- \
    ':(exclude,glob)dist/**' \
    ':(exclude,glob)node_modules/**' \
    ':(exclude,glob)**/.DS_Store'
  printf '%s\n' '--- untracked ---'
  while IFS= read -r -d '' path; do
    allowed_path "$path" && continue
    if [[ -L "$path" ]]; then
      printf 'symlink\t%s\t%s\n' "$(file_mode "$path")" "$path"
      printf 'target\t%s\n' "$(readlink -- "$path")"
    elif [[ -f "$path" ]]; then
      printf 'file\t%s\t%s\t' "$(file_mode "$path")" "$path"
      sha256sum -- "$path" 2>/dev/null || shasum -a 256 -- "$path"
    elif [[ -d "$path" ]]; then
      printf 'directory\t%s\n' "$path"
    else
      printf 'other\t%s\n' "$path"
    fi
  done < <(git ls-files --others --exclude-standard -z | LC_ALL=C sort -z)
} > "$SNAPSHOT"
