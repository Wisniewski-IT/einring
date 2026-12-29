#!/usr/bin/env bash
# Session-start notice — prints reminders only; performs no git writes.
# Updates are deliberate: the pull-on-open automation was removed in favour of
# the /git-fix skill run on request.
set -u

repo=${DEVIN_PROJECT_DIR:-$(pwd)}
cd "$repo" || exit 0

echo "session-start: run /git-fix to pull updates and fix git issues; run /wit-structure-check regularly to validate the repository structure." >&2

if git rev-parse --verify -q origin/main >/dev/null && git rev-parse --verify -q origin/wip >/dev/null; then
  pending=$(git rev-list --count origin/main..origin/wip 2>/dev/null || echo 0)
  if [ "$pending" -gt 0 ] 2>/dev/null; then
    echo "session-start: warning: origin/wip contains $pending commit(s) not yet released to origin/main (release path: wip -> work -> main)." >&2
  fi
fi

exit 0
