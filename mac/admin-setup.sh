#!/bin/bash
# One-time setup of the Mac mini, from the admin account. Safe to rerun.
#
#   curl -fsSL https://raw.githubusercontent.com/thisistonydang/neon-mac-mini-factory/main/mac/admin-setup.sh -o admin-setup.sh
#   sudo bash admin-setup.sh
#
# It creates the "factory" user (not an admin) with automatic login, keeps the Mac awake
# and restarting on its own, turns on the firewall, and installs Apple's command line
# tools for git. It doesn't use lib.sh, because it runs before the repo is cloned.

set -euo pipefail

USER_NAME="${FACTORY_USER:-factory}"

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
warn() { printf '  warn  %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

[ "$(uname)" = Darwin ] || die "this is for macOS"
[ "$(id -u)" -eq 0 ] || die "run it with sudo: sudo bash $0"

step "The $USER_NAME user"
if id "$USER_NAME" >/dev/null 2>&1; then
  ok "$USER_NAME exists"
else
  echo "Choose a password for $USER_NAME. You need it to log in over SSH. Keep it in your password manager."
  sysadminctl -addUser "$USER_NAME" -fullName "Factory" -shell /bin/zsh -password -
  id "$USER_NAME" >/dev/null 2>&1 || die "couldn't create $USER_NAME"
  ok "created $USER_NAME (a standard user, not an admin)"
fi

step "Automatic login"
if fdesetup status | grep -q "FileVault is On"; then
  warn "FileVault is on, so macOS can't log in on its own after a restart. Turn it off in System Settings > Privacy & Security, then rerun."
else
  # Automatic login needs both the user name and the saved password in /etc/kcpassword.
  autologin_on() {
    [ "$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null || true)" = "$USER_NAME" ] &&
      [ -f /etc/kcpassword ]
  }
  if ! autologin_on; then
    echo "Enter the $USER_NAME password again, to turn on automatic login."
    sysadminctl -autologin set -userName "$USER_NAME" -password - || true
  fi
  if autologin_on; then
    ok "$USER_NAME logs in automatically"
  else
    warn "automatic login didn't turn on. Maybe the password had a typo. Rerun this script, or turn it on in"
    warn "System Settings > Users & Groups > Automatically log in as > $USER_NAME."
  fi
fi

step "Power"
# Never sleep, turn the screen off after 10 minutes, start again after a power cut.
pmset -a sleep 0 disksleep 0 displaysleep 10 powernap 0 womp 1 autorestart 1
systemsetup -setrestartfreeze on >/dev/null 2>&1 || warn "couldn't set restart after a freeze"
ok "never sleeps, restarts after a power cut"

step "Firewall"
/usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate on >/dev/null
/usr/libexec/ApplicationFirewall/socketfilterfw --setstealthmode on >/dev/null
ok "on, in stealth mode"

step "Remote Login (SSH)"
if systemsetup -getremotelogin 2>/dev/null | grep -q ": On"; then
  ok "on"
else
  warn "off or unknown. Turn it on in System Settings > General > Sharing > Remote Login."
fi

step "Apple's command line tools (git)"
if xcode-select -p >/dev/null 2>&1; then
  ok "installed"
else
  # Ask Software Update for the tools without the pop-up window.
  marker=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
  touch "$marker"
  label="$(softwareupdate -l 2>/dev/null | sed -n 's/^\* Label: \(Command Line Tools.*\)$/\1/p' | sort -V | tail -n 1)"
  if [ -n "$label" ]; then
    softwareupdate -i "$label" --verbose || true
  fi
  rm -f "$marker"
  if xcode-select -p >/dev/null 2>&1; then
    ok "installed $label"
  else
    # Some macOS versions don't offer them to softwareupdate. Apple's installer window still works.
    xcode-select --install >/dev/null 2>&1 || true
    warn "Software Update didn't install them, so an installer window opened on the Mac's screen."
    warn "Click Install there (use Screen Sharing if you're not at the Mac), wait for it, then rerun this script."
  fi
fi

step "Rex"
if [ -d /Applications/Rex.app ]; then
  ok "Rex.app is installed"
else
  warn "Rex.app is missing. Install it in /Applications before the next step."
fi

cat <<EOF

Next, as the $USER_NAME user (log in on the Mac, or restart and it logs in on its own).
The first login shows macOS's setup screens for a new user once. Skip the Apple ID.
  1. Open Rex.app once and sign in.
  2. In Terminal:
       git clone https://github.com/thisistonydang/neon-mac-mini-factory.git ~/neon-mac-mini-factory
       ~/neon-mac-mini-factory/mac/bootstrap.sh
EOF
