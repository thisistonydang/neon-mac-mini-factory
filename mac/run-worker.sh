#!/bin/bash
# Runs the worker in its Rex pane and starts it again when it crashes.
#
# Ctrl+C stops the worker gently: no new jobs, running jobs finish. After that the pane
# waits for Enter. update.sh restarts it by leaving a "restart" file and sending Ctrl+C.

set -uo pipefail
. "$(dirname "$0")/lib.sh"
cd "$REPO_DIR" || exit 1

RESTART_FILE="$FACTORY_DIR/restart"
delay=5

# Ctrl+C goes to the worker, which decides what to do. This loop keeps running.
trap ':' INT

while :; do
  rm -f "$RESTART_FILE"
  started=$(date +%s)
  node "$REPO_DIR/worker/worker.ts"
  code=$?

  if [ -f "$RESTART_FILE" ]; then
    echo "Restarting the worker with the new code."
    delay=5
    continue
  fi
  if [ "$code" -eq 0 ]; then
    trap - INT
    echo
    echo "The worker stopped. Press Enter to start it again."
    read -r _
    trap ':' INT
    continue
  fi

  # A crash. Wait longer each time, up to a minute, and start over after 5 good minutes.
  [ $(($(date +%s) - started)) -gt 300 ] && delay=5
  echo "The worker exited with code $code. Starting again in $delay seconds."
  sleep "$delay"
  delay=$((delay * 2))
  [ "$delay" -gt 60 ] && delay=60
done
