#!/bin/bash
# Opens the factory's Rex session: the worker on the left, the dashboard on the right.
# launchd runs this at login and every 5 minutes. It does nothing when the session is up.

set -uo pipefail
. "$(dirname "$0")/lib.sh"

stamp() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

# The rex command starts the Rex server if it isn't running yet. Give it a minute.
for _ in $(seq 1 30); do
  rex ls --json >/dev/null 2>&1 && break
  sleep 2
done
rex ls --json >/dev/null 2>&1 || {
  stamp "Rex isn't answering"
  exit 1
}

if session_exists; then
  if [ -n "$(worker_loop_pids)" ]; then
    exit 0
  fi
  # After a restart, Rex can bring back the session without its programs. Start it fresh.
  stamp "the $SESSION session has no worker, opening it again"
  rex kill "$SESSION" >/dev/null || {
    stamp "couldn't close the $SESSION session"
    exit 1
  }
fi
if [ ! -f "$WORKER_ENV" ]; then
  stamp "no $WORKER_ENV yet, not starting"
  exit 0
fi

created="$(rex new "$SESSION" --window worker -c "$REPO_DIR" --keep-open --shell=none --json \
  -- /bin/bash "$REPO_DIR/mac/run-worker.sh")" || {
  stamp "couldn't create the $SESSION session"
  exit 1
}
block="$(node -e 'console.log(JSON.parse(process.argv[1]).initial_windows[0].block_ids[0])' "$created")"
rex split -s "$SESSION" -b "$block" --split=right --ratio 45 --label dashboard -c "$REPO_DIR" \
  --focus=false --keep-open --shell=none -- /bin/bash "$REPO_DIR/mac/run-dashboard.sh" >/dev/null ||
  stamp "couldn't open the dashboard pane"
stamp "started the $SESSION session"
