#!/bin/bash
# Gets the newest code from GitHub and restarts the worker gently: running jobs finish
# first, then it starts again with the new code.
#
#   mac/update.sh

set -euo pipefail
. "$(dirname "$0")/lib.sh"
cd "$REPO_DIR"

step "Code"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "$REPO_DIR has local changes. Commit or undo them first."
branch="$(git rev-parse --abbrev-ref HEAD)"
before="$(git rev-parse HEAD)"
lock_before="$(git rev-parse HEAD:package-lock.json)"
git fetch --quiet origin "$branch"
git merge --ff-only --quiet "origin/$branch"
after="$(git rev-parse HEAD)"
if [ "$before" = "$after" ]; then
  ok "already up to date ($(git log -1 --format='%h %s'))"
else
  ok "$(git log -1 --format='%h %s')"
  git log --oneline "$before..$after" | sed 's/^/        /'
fi

step "Packages"
if [ "$lock_before" != "$(git rev-parse HEAD:package-lock.json)" ] || [ ! -d node_modules ]; then
  npm ci --no-audit --no-fund --loglevel=error
  ok "installed"
else
  ok "unchanged"
fi

step "Restart"
if [ "$before" = "$after" ]; then
  ok "nothing new, no restart"
  exit 0
fi
pids="$(worker_pids)"
if [ -n "$pids" ]; then
  touch "$FACTORY_DIR/restart"
  # shellcheck disable=SC2086
  kill -INT $pids
  ok "the worker restarts once its running jobs finish"
else
  warn "the worker isn't running. mac/start.sh starts it."
fi
pids="$(dashboard_pids)"
# shellcheck disable=SC2086
[ -z "$pids" ] || kill -TERM $pids
ok "the dashboard restarts in 5 seconds"
