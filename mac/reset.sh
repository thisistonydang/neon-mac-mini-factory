#!/bin/bash
# For when things are stuck: stops the worker, closes the factory's Rex session with all
# its tabs, deletes the job folders, and starts fresh. The database isn't touched. Jobs
# this Mac was running go back to the queue on their own when their lease runs out.
#
#   mac/reset.sh        asks first
#   mac/reset.sh --yes

set -euo pipefail
. "$(dirname "$0")/lib.sh"

if [ "${1:-}" != "--yes" ]; then
  confirm "Stop the worker, close all '$SESSION' tabs and delete $JOBS_DIR?" || exit 1
fi

step "Stop"
if session_exists; then
  rex kill "$SESSION" >/dev/null
  ok "closed the $SESSION session"
else
  ok "no $SESSION session"
fi
sleep 1
pids="$(worker_pids) $(dashboard_pids)"
if [ -n "${pids// /}" ]; then
  # shellcheck disable=SC2086
  kill -TERM $pids 2>/dev/null || true
  ok "stopped leftover worker processes"
fi
rm -f "$FACTORY_DIR/restart"

step "Job folders"
if [ -d "$JOBS_DIR" ]; then
  count=0
  for dir in "$JOBS_DIR"/*; do
    [ -d "$dir" ] || continue
    # Only folders the worker makes, like issue-1-a1.
    case "$(basename "$dir")" in *-a[0-9]*) ;; *) continue ;; esac
    rm -rf "$dir"
    count=$((count + 1))
  done
  ok "deleted $count"
fi

step "Start"
"$REPO_DIR/mac/start.sh"
session_exists && ok "the $SESSION session is back" || die "couldn't start the session, see $FACTORY_DIR/logs/start.log"
