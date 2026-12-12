#!/bin/bash
# Checks that this Mac can run the factory, and prints ok, warn, or FAIL for each item.
# Exits 1 if anything failed. Warnings are fine on a laptop, but fix them on the Mac mini.
#
#   mac/doctor.sh

set -uo pipefail
. "$(dirname "$0")/lib.sh"

fails=0
fail() {
  bad "$*"
  fails=$((fails + 1))
}

step "Mac settings"
[ "$(pmset -g | awk '$1 == "sleep" { print $2 }')" = 0 ] && ok "never sleeps" || warn "the Mac can sleep (Energy settings, see mac/prepare-mac-mini.md)"
pmset -g | grep -q "autorestart.*1" && ok "restarts after a power cut" || warn "doesn't restart after a power cut (Energy settings, see mac/prepare-mac-mini.md)"
login_user="$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null || true)"
[ "$login_user" = "$(whoami)" ] && ok "$(whoami) logs in automatically" || warn "$(whoami) doesn't log in automatically (Users & Groups, see mac/prepare-mac-mini.md)"
fdesetup status 2>/dev/null | grep -q "FileVault is Off" && ok "FileVault is off" || warn "FileVault is on, so the Mac can't come back on its own after a restart"
/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>/dev/null | grep -qi enabled && ok "firewall is on" || ok "firewall is off (optional)"
free_gb="$(df -g "$HOME" | awk 'NR == 2 { print $4 }')"
if [ "${free_gb:-0}" -ge 20 ]; then ok "${free_gb} GB free"; elif [ "${free_gb:-0}" -ge 5 ]; then warn "only ${free_gb} GB free"; else fail "only ${free_gb} GB free"; fi

step "Tools"
command -v git >/dev/null 2>&1 && ok "$(git --version)" || fail "git is missing. Run: xcode-select --install"
if node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  ok "node $(node --version)"
else
  fail "Node 24 or newer is missing (bootstrap.sh)"
fi
command -v pi >/dev/null 2>&1 && ok "pi $(pi --version 2>/dev/null | head -n 1)" || fail "pi is missing (bootstrap.sh)"
command -v rex >/dev/null 2>&1 && ok "$(rex version 2>/dev/null | head -n 1)" || fail "rex is missing. Open Rex.app once as $(whoami)."
[ -d "$REPO_DIR/node_modules" ] && ok "packages are installed" || fail "packages are missing. Run: cd $REPO_DIR && npm ci"

step "npm registry"
registry="$(cd "$REPO_DIR" && npm config get registry 2>/dev/null)"
if [ "$registry" = "https://registry.npmjs.org/" ]; then
  ok "public registry"
elif [ -n "$(env_value LOCKFILE_REGISTRY_REWRITE)" ]; then
  warn "private registry $registry. The worker rewrites lockfiles to the public one (LOCKFILE_REGISTRY_REWRITE)."
else
  fail "npm uses $registry. Agents would write it into lockfiles, and CI would hang. Run: npm config delete registry"
fi

step "Connections"
(cd "$REPO_DIR" && node worker/doctor.ts) || fails=$((fails + 1))

step "Running"
if session_exists; then ok "the Rex session '$SESSION' is open"; else fail "no Rex session '$SESSION'. Run: mac/start.sh"; fi
[ -n "$(worker_pids)" ] && ok "the worker is running" || fail "the worker isn't running. Run: mac/start.sh, or mac/reset.sh"
if launchctl print "gui/$(id -u)/$LAUNCH_LABEL" >/dev/null 2>&1; then
  ok "auto-start is on"
else
  warn "auto-start is off (bootstrap.sh turns it on)"
fi

echo
if [ "$fails" -eq 0 ]; then
  echo "All checks passed."
else
  echo "$fails check(s) failed."
  exit 1
fi
