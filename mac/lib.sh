# Shared by the mac/ scripts. Source it, don't run it.
# Written for the bash that ships with macOS (3.2), which is what launchd runs.

FACTORY_DIR="$HOME/.factory"
WORKER_ENV="$FACTORY_DIR/worker.env"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LAUNCH_LABEL="com.neon.mac-mini-factory"
PLIST="$HOME/Library/LaunchAgents/$LAUNCH_LABEL.plist"
REX_BIN_DIR="$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS"

# launchd and Rex panes start with a bare PATH, so every script sets the same one:
# mise's Node, Pi, Rex, then the system.
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$HOME/.pi/agent/bin:$REX_BIN_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# A setting from worker.env, without loading the file into the shell.
env_value() {
  [ -f "$WORKER_ENV" ] || return 0
  sed -n "s/^$1=//p" "$WORKER_ENV" | tail -n 1
}

JOBS_DIR="$(env_value JOBS_DIR)"
JOBS_DIR="${JOBS_DIR:-$HOME/factory-jobs}"
SESSION="$(env_value REX_SESSION)"
SESSION="${SESSION:-factory}"

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
warn() { printf '  warn  %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}
confirm() {
  local answer
  read -r -p "$1 [y/N] " answer
  case "$answer" in [yY]*) return 0 ;; *) return 1 ;; esac
}

# True when the factory's Rex session exists.
session_exists() {
  local json
  json="$(rex ls --json 2>/dev/null)" || return 1
  node -e 'process.exit(JSON.parse(process.argv[1]).sessions.some((s) => s.label === process.argv[2]) ? 0 : 1)' \
    "$json" "$SESSION"
}

# The loop in the worker pane. It keeps running while the worker is stopped with Ctrl+C.
worker_loop_pids() { pgrep -u "$(id -u)" -f "mac/run-worker.sh" || true; }
worker_pids() { pgrep -u "$(id -u)" -f "worker/worker.ts" || true; }
dashboard_pids() { pgrep -u "$(id -u)" -f "worker/dashboard.ts" || true; }
