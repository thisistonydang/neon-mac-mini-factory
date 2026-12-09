#!/bin/bash
# Removes the worker from this user: auto-start, the Rex session, the job folders, and
# (after asking) ~/.factory with the secrets. It leaves Node, Pi, Rex, and this repo.

set -euo pipefail
. "$(dirname "$0")/lib.sh"

confirm "Remove the factory worker from $(whoami)@$(hostname -s)?" || exit 1
credential="$(sed -n 's/^# AI Gateway credential \([^ ]*\) (\([^)]*\)).*/\1 (\2)/p' "$WORKER_ENV" 2>/dev/null | head -n 1)"

step "Auto-start"
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
ok "removed"

step "Worker"
if session_exists; then rex kill "$SESSION" >/dev/null; fi
pids="$(worker_pids) $(dashboard_pids)"
# shellcheck disable=SC2086
[ -z "${pids// /}" ] || kill -TERM $pids 2>/dev/null || true
ok "stopped, and the $SESSION session is closed"

step "Files"
rm -rf "$JOBS_DIR"
ok "deleted $JOBS_DIR"
if confirm "Delete $FACTORY_DIR too? It holds the worker's secrets and Pi settings."; then
  rm -rf "$FACTORY_DIR"
  ok "deleted $FACTORY_DIR"
else
  warn "kept $FACTORY_DIR"
fi

cat <<EOF

Done. Two things are left for you:
  - Revoke this Mac's AI Gateway credential on your laptop: neon credentials revoke <id>
    ${credential:+This Mac used: $credential}
  - To remove the user as well, from the admin account: sudo sysadminctl -deleteUser $(whoami)
EOF
