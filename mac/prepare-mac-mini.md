# Prepare a Mac mini for the factory

These steps take a fresh Mac mini to the point where it logs in as a `factory` user on its own, opens Rex, and can be reached from your laptop through Rex. Everything is done by hand in System Settings, so you see each change. Then [Mac mini setup](../README.md#mac-mini-setup) installs the factory itself.

## What you need

- **Rex on your laptop.** Install [Rex](https://www.superlogical.com/rex) there first, if you don't have it.
- **A keyboard for the Mac mini** during setup. A mouse is optional, but setup is a pain without one.

## 1. macOS setup screens

Go through the setup screens the way you like, with two rules:

- Create an **admin account** with any name.
- **Don't sign in with an Apple ID.** That also keeps Find My off. See [Why each setting](#why-each-setting).

## 2. Settings, as the admin account

Do all of this in the admin account. The `factory` user you create later is a standard user and can't change these settings.

| What                                                                                                                                                                                           | Where in System Settings |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Check that **FileVault** is off. If it's on, click Turn Off.                                                                                                                                   | Privacy & Security       |
| Turn on **Remote Login** (SSH). The defaults are fine.                                                                                                                                         | General > Sharing        |
| Turn on **Screen Sharing**. In its ⓘ, check that Allow access for is **All users** (or add `factory` later).                                                                                   | General > Sharing        |
| Optional: change the **Local hostname** (at the bottom), for example to `mac-mini`. Either way, note it. Later steps call the part before `.local` `<mac>`.                                    | General > Sharing        |
| **Energy:** Low Power Mode off, **Prevent automatic sleeping when the display is off** on, **Wake for network access** on, **Start up when power is connected** on.                            | Energy                   |
| Optional: turn on the **Firewall**. Stealth mode (under Options) stops the Mac answering ping. SSH and Screen Sharing work either way.                                                         | Network > Firewall       |
| Install Apple's **command line tools** (for git): run `xcode-select --install` in Terminal and click Install. Installing Homebrew (optional) also installs them. Check with `xcode-select -p`. | Terminal                 |

## 3. Install Rex

Download [Rex](https://www.superlogical.com/rex) and drag it into Applications. Use the same build as your laptop.

## 4. Create the `factory` user

1. In **Users & Groups**, click **Add User**.
2. Choose **Standard** (not Administrator), full name `Factory`, account name `factory`, and a new password.
3. Set **Automatically log in as** to **Factory**. This only works with FileVault off.
4. Restart. The Mac logs in as `factory` on its own, with no password. The first time, macOS shows its setup screens for the new user once. Skip the Apple ID.

## 5. Rex, as `factory`

On the Mac mini, open Rex, then in **Rex > Settings**:

1. **General > Startup:** turn on **Open Rex at login**.
2. **Server > Tailscale:** turn on **Serve over Tailscale**. Optional: set **Preferred Hostname**, for example `mac-mini`.
3. **Server > Tailscale > Sign in to Tailscale:** sign in with the same Tailscale account as your laptop.
4. **Server > Pair from Another Device** shows the Mac's address, like `https://mac-mini.<tailnet>.ts.net`.

Right after signing in, the address can take a minute or two to work while Tailscale issues its certificate.

## 6. Connect from your laptop

You don't need the Tailscale app. Rex has Tailscale built in.

1. **Once:** in the Rex app, open **Settings > Developer**, turn on **Developer Mode**, and under **Experimental Features** turn on **Connect through this server's Tailscale**.
2. **Save the Mac mini as a host:**

   ```bash
   rex hosts add mac-mini https://<mac>.<tailnet>.ts.net
   ```

3. **Open a shell on it:** in the Rex app, switch to the `mac-mini` host and open a tab. It runs as `factory`.
4. **Screen Sharing** goes through a Rex tunnel. Make a session on the Mac mini to hold the tunnel once, then start the tunnel in a laptop tab and leave it running:

   ```bash
   rex -S mac-mini new me
   rex -S mac-mini forward new -s me -L 5901:localhost:5900
   ```

   In another tab, run `open vnc://localhost:5901`, and log in as `factory`. Press Ctrl+C in the tunnel's tab when you're done. Port 5901 keeps the tunnel apart from your laptop's own Screen Sharing on 5900.

**SSH** (`ssh factory@<mac>.local`) also works, but only on your home network. Away from home, use a Rex tab.

## 7. Check

1. Restart the Mac mini (Apple menu > Restart).
2. It logs in as `factory` on its own, and Rex opens.
3. From your laptop, `rex -S mac-mini ls` lists the Mac mini's sessions, and Screen Sharing works through the tunnel.

The Mac mini is ready. Continue with step 2 of [Mac mini setup](../README.md#mac-mini-setup): clone this repo and run `mac/bootstrap.sh`.

## After a factory reset

Before you sign in to Tailscale again (step 5), remove the Mac's old device in the [Tailscale admin console](https://login.tailscale.com/admin/machines). Otherwise the new one gets a `-1` at the end of its name, and the laptop's saved host stops working. If the address changes anyway, run `rex hosts remove mac-mini` and add it again.

## Why each setting

| Setting                                | Why                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FileVault off                          | With FileVault on, macOS turns off automatic login and waits for a password after every restart, so the factory stays down after a power cut until someone unlocks it. The cost: anyone who steals the Mac can read its disk. It only holds the AI Gateway key and the `factory_worker` database login, and you can revoke both. |
| No Apple ID                            | The agents run untrusted code (npm packages, agent mistakes). Without an Apple ID, there's no iCloud data on the Mac for them to reach, and no Activation Lock to deal with after a wipe.                                                                                                                                        |
| Remote Login (SSH)                     | `mac/send-secrets.sh` writes the Mac's secrets over SSH, straight from your laptop.                                                                                                                                                                                                                                              |
| Screen Sharing                         | To see the screen and click through pop-ups without a monitor.                                                                                                                                                                                                                                                                   |
| Energy settings                        | The Mac never sleeps, so jobs keep running, and it turns back on after a power cut.                                                                                                                                                                                                                                              |
| Command line tools                     | git, to clone repos.                                                                                                                                                                                                                                                                                                             |
| Separate `factory` user (not an admin) | The agents run as `factory`. They can't use sudo, change Applications or Homebrew, or read the admin account's private files. If something goes wrong, the damage stays in `factory`'s home folder. Automatic login also gives a logged-in session to anyone at the Mac, so it should be the standard user.                      |
| Open Rex at login                      | After a restart, Rex comes back, and with it the factory's Rex session and the connection from your laptop.                                                                                                                                                                                                                      |
