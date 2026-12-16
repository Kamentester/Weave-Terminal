#!/usr/bin/env bash
set -uo pipefail

# Hermetic test launcher: runs the suite in disposable state and fails if any
# non-allowlisted repository content changes. The audit runs even when tests
# fail, so a test failure cannot hide a repository mutation.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
SNAPSHOT_SCRIPT="$REPO_ROOT/scripts/hermetic-snapshot.sh"
BEFORE_SNAPSHOT=$(mktemp)
AFTER_SNAPSHOT=$(mktemp)
ISOLATED_HOME=$(mktemp -d)
ISOLATED_CACHE=$(mktemp -d)
ISOLATED_CONFIG=$(mktemp -d)

cleanup() {
  rm -r "$ISOLATED_HOME" "$ISOLATED_CACHE" "$ISOLATED_CONFIG" 2>/dev/null || true
  rm -f "$BEFORE_SNAPSHOT" "$AFTER_SNAPSHOT"
}
trap cleanup EXIT

"$SNAPSHOT_SCRIPT" "$REPO_ROOT" "$BEFORE_SNAPSHOT"

export HOME="$ISOLATED_HOME"
export XDG_CACHE_HOME="$ISOLATED_CACHE"
export XDG_CONFIG_HOME="$ISOLATED_CONFIG"
unset WEAVE_STATE_ROOT

if [[ -n "${HERMETIC_TEST_COMMAND:-}" ]]; then
  bash -c "$HERMETIC_TEST_COMMAND"
elif [[ "${TEST_SHUFFLE:-0}" == "1" ]]; then
  echo "Running tests in shuffled order..."
  npm test -- --test-shuffle
else
  echo "Running tests in normal order..."
  npm test
fi
test_status=$?

"$SNAPSHOT_SCRIPT" "$REPO_ROOT" "$AFTER_SNAPSHOT"
audit_status=0
if ! cmp -s "$BEFORE_SNAPSHOT" "$AFTER_SNAPSHOT"; then
  audit_status=1
  echo "ERROR: repository content changed during test run"
  diff -u "$BEFORE_SNAPSHOT" "$AFTER_SNAPSHOT" || true
else
  echo "✓ Hermetic audit passed: no repository mutations detected"
fi

if (( test_status != 0 )); then
  echo "ERROR: test suite failed (exit $test_status)"
fi
if (( audit_status != 0 )); then
  echo "ERROR: hermetic audit failed (exit $audit_status)"
fi

if (( test_status != 0 || audit_status != 0 )); then
  exit 1
fi
