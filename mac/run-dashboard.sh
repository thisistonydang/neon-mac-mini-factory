#!/bin/bash
# Runs the job dashboard in its Rex pane, and starts it again if it stops.

set -uo pipefail
. "$(dirname "$0")/lib.sh"
cd "$REPO_DIR" || exit 1

while :; do
  node "$REPO_DIR/worker/dashboard.ts"
  echo "The dashboard stopped. Starting again in 5 seconds. Press Ctrl+C now to leave it off."
  sleep 5
done
