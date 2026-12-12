#!/bin/bash
# Sets up the worker for the user that runs it (the "factory" user on the Mac mini).
# Safe to rerun. Prepare the Mac first (mac/prepare-mac-mini.md), then clone this repo and run:
#
#   ~/neon-mac-mini-factory/mac/bootstrap.sh
#
# It installs Node (with mise) and Pi, installs the repo's packages, makes the folders,
# sets up auto-start at login, and runs doctor.sh. Secrets come from your laptop with
# mac/send-secrets.sh.

set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ "$(id -u)" -ne 0 ] || die "run this as the factory user, not with sudo"

step "git"
xcode-select -p >/dev/null 2>&1 || die "Apple's command line tools are missing. Run: xcode-select --install"
ok "$(git --version)"

step "Node"
if node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  ok "node $(node --version)"
else
  if ! command -v mise >/dev/null 2>&1; then
    curl -fsSL https://mise.run | sh
  fi
  mise use -g node@24
  hash -r
  ok "node $(node --version), from mise"
fi

step "Pi"
if command -v pi >/dev/null 2>&1; then
  ok "pi is installed"
else
  # Pi's installer asks a few questions. The defaults are fine.
  curl -fsSL https://pi.dev/install.sh | sh
  hash -r
  command -v pi >/dev/null 2>&1 || die "Pi didn't install"
  ok "pi is installed"
fi

step "Rex"
command -v rex >/dev/null 2>&1 || die "the rex command is missing. Open Rex.app once as this user, then rerun."
ok "$(rex version | head -n 1)"

step "Packages"
(cd "$REPO_DIR" && npm ci --no-audit --no-fund --loglevel=error)
ok "npm ci in $REPO_DIR"

step "Folders"
mkdir -p "$FACTORY_DIR/logs" "$JOBS_DIR"
chmod 700 "$FACTORY_DIR" "$JOBS_DIR"
ok "$FACTORY_DIR and $JOBS_DIR"
if [ -f "$WORKER_ENV" ]; then
  chmod 600 "$WORKER_ENV"
  ok "worker.env is there"
else
  warn "no worker.env yet. On your laptop, run: mac/send-secrets.sh <ssh target of this Mac>"
fi

step "Auto-start"
mkdir -p "$(dirname "$PLIST")"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LAUNCH_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$REPO_DIR/mac/start.sh</string>
  </array>
  <!-- At login, then every 5 minutes. start.sh does nothing when the session is up. -->
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>StandardOutPath</key>
  <string>$FACTORY_DIR/logs/start.log</string>
  <key>StandardErrorPath</key>
  <string>$FACTORY_DIR/logs/start.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
ok "starts at login and checks every 5 minutes ($PLIST)"

step "Doctor"
exec "$REPO_DIR/mac/doctor.sh"
