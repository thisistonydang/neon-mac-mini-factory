# Admin setup by hand

What `admin-setup.sh` does, done in System Settings instead, with only the steps the factory needs. Do all of it in the Mac's admin account. The `factory` user is a standard user and can't change these settings.

Tested on the Mac mini on 2026-12-11, after a factory reset. Setting names can differ between macOS versions.

## Steps

| #   | What                                                                                                                                                                | Where in System Settings |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 1   | Check that **FileVault** is off. Automatic login doesn't work with it on.                                                                                           | Privacy & Security       |
| 2   | Turn on **Remote Login** (SSH). `send-secrets.sh` needs it. "All users" and full disk access for remote users can stay at their defaults.                           | General > Sharing        |
| 3   | Turn on **Screen Sharing**, for all users (or add `factory`), so you can log in to it as `factory`.                                                                 | General > Sharing        |
| 4   | Optional: change the **Local hostname** (at the bottom). This Mac uses `mac-mini.local`.                                                                            | General > Sharing        |
| 5   | Install [Rex](https://www.superlogical.com/rex) in Applications.                                                                                                    | –                        |
| 6   | Create the **`factory`** user: Add User, **Standard** (not Administrator), full name `Factory`, account name `factory`, a new password.                             | Users & Groups           |
| 7   | Set **Automatically log in as** to Factory.                                                                                                                         | Users & Groups           |
| 8   | **Energy:** Low Power Mode off, Prevent automatic sleeping when the display is off **on**, Wake for network access **on**, Start up when power is connected **on**. | Energy                   |
| 9   | Optional: turn on the **Firewall**. Stealth mode (under Options) stops the Mac answering ping; SSH and Screen Sharing still work.                                   | Network > Firewall       |
| 10  | Install Apple's **command line tools** (for git): `xcode-select --install` in Terminal. Installing Homebrew also installs them. Check with `xcode-select -p`.       | Terminal                 |

Then restart. The Mac logs in as `factory` on its own, which shows that automatic login works. Carry on with step 3 of [Mac mini setup](../README.md#mac-mini-setup).

## Skipped on purpose

The script also does these. The factory works without them.

- **Disk sleep and Power Nap off** (`sudo pmset -a disksleep 0 powernap 0`). The Mac mini's SSD doesn't spin, and Power Nap only runs while the Mac sleeps, which it doesn't.
- **Display off after 10 minutes** (Lock Screen > Turn display off when inactive). The macOS default is fine.
- **Restart after a freeze** (`sudo systemsetup -setrestartfreeze on`, Terminal only). Freezes are rare; unplugging the Mac restarts it.

## Extras on this Mac

Not needed by the factory: Homebrew and Chrome, in the admin account, for using the Mac by hand. Don't sign in to Chrome or install personal tools as `factory`, because the agents run there.
