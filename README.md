# neon-mac-mini-factory

A software factory on [Neon](https://neon.com) that runs its coding agents on a Mac mini. It turns GitHub issues and prompts into pull requests and reviews every pull request. Each agent run is a live [Rex](https://www.superlogical.com/rex) tab.

It works on [`thisistonydang/factory-demo-app`](https://github.com/thisistonydang/factory-demo-app). See [PLAN.md](PLAN.md) for the design.

> Work in progress. The database, the Function, and the worker work end to end. The Mac mini setup scripts come next.

## Set up

Requires Node 24 or later and the [Neon CLI](https://neon.com/docs/reference/neon-cli).

```bash
npm install
neon link          # writes .env.local with the database URLs
npm run migrate    # creates the tables, the worker role, and the worker functions
```

`npm run migrate -- --status` lists applied and pending migrations.

## Database

| Object                                               | Purpose                                                     |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| `settings`                                           | One row: the kill switch (`paused`) and limits              |
| `jobs`                                               | One row per piece of work                                   |
| `events`                                             | Append-only log of every decision                           |
| `jobs_dashboard`                                     | View of active jobs and the last 24 hours, for the Mac mini |
| `claim_job`, `renew_lease`, `finish_job`, `fail_job` | The only way the Mac mini changes jobs                      |
| `factory_worker` role                                | The Mac mini's login. No table access, only the above       |

## Worker

The worker runs on the Mac mini. It claims jobs, runs each one as [Pi](https://pi.dev) in its own Rex tab, and hands the result back. It has no GitHub token; the Function publishes everything.

It reads only `~/.factory/worker.env` (mode 600):

| Setting                                             | Purpose                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| `FACTORY_DATABASE_URL`                              | The `factory_worker` login                                        |
| `FACTORY_FUNCTION_URL`                              | The Function, asked to publish as soon as a job finishes          |
| `FACTORY_REPO`                                      | The public repo to clone, `owner/name`                            |
| `NEON_AI_GATEWAY_BASE_URL`, `NEON_AI_GATEWAY_TOKEN` | AI Gateway, with a credential scoped to `ai_gateway:invoke`       |
| `AGENT_MODEL`                                       | Default model, `claude-sonnet-5-5`                                |
| `MAX_JOBS`, `WORKER_ID`, `JOBS_DIR`, `REX_SESSION`  | Optional: 3, the hostname, `~/factory-jobs`, `factory`            |
| `LOCKFILE_REGISTRY_REWRITE`                         | Optional: a private npm registry to switch back to the public one |

```bash
rex new factory --window worker -- npm run worker
rex split -s factory --split=right -- npm run dashboard
```

Each job gets a folder in `~/factory-jobs/` and a fresh clone. Pi runs with a clean environment, its own config in `~/.factory/pi-agent`, no MCP servers, skills, or extensions except [`worker/pi-extension.ts`](worker/pi-extension.ts), which saves the final answer and closes Pi. Reviewers get no edit or write tools and ignore the branch's `AGENTS.md`. You can watch or type into any agent's tab.

## Review fixes

Each reviewer labels its findings `[blocking]` or `[minor]` and ends with `Verdict: blocking`, `minor`, or `clean`. When a review of a factory pull request (a `factory/` branch) has a blocking finding, the Function queues a fix job. The fix commits to the same pull request, which gets fresh reviews, and so on for up to `max_fix_rounds` rounds (default 2). Each review round is one pull request comment: the verdicts, the three reviews, and a "Next step" line that says whether a fix round is starting, the reviews are clean, or the loop stopped.

- **Rules:** put review rules in `.factory/review-rules.md` on the default branch of the target repo, such as "A missing confirmation dialog is minor." Reviewers get them in their prompt. Agents can't change files under `.factory/`.
- **One more round:** comment `/factory fix` on the pull request, with notes on the next lines if you like. Only people with push access can, and the round limit doesn't apply.
- **Settings:** the `set_fix_settings` MCP tool turns `auto_fix` off or changes `max_fix_rounds` (0 to 5).
- **Safety:** a fix only moves the branch forward from the commit it started from. If someone pushed in the meantime, the fix is dropped, never forced.

## Mac mini setup

The scripts in `mac/` set up a Mac to run the worker, keep it running, and clean up after it. These steps also work for setting up the Mac mini again after a factory reset.

**Before you start (or before a factory reset):**

- Keep the laptop's `~/.factory/worker.env`. `send-secrets.sh` copies the Mac's settings from it.
- Have the passwords for the Mac's admin account and for `factory` in your password manager, and the HDMI dummy plug.
- Check that you can download the Rex build you use (a preview build may be needed for Tailscale).
- While the Mac is down, new issues wait in the queue (up to 20). Nothing breaks.
- Revoke the Mac's old AI Gateway credential right before you wipe it. The reset deletes the Mac's copy, but the key itself keeps working until you revoke it. Find its id with `neon credentials list --project-id <project> --branch <branch>`, then run `neon credentials revoke <id> --project-id <project> --branch <branch>`. From then on, the Mac's agents can't call models (`doctor.sh` shows `AI Gateway answered 401`), so do this only when nobody needs the factory.

**Setup:**

1. **Set up macOS yourself**, with any admin account and computer name you like. Make sure that:
   - **FileVault is off.** Otherwise the Mac waits for a password after a power cut and the worker can't come back on its own. `admin-setup.sh` checks this.
   - **The admin account has no Apple ID**, and Find My is off, so the Mac isn't tied to anyone's iCloud.
   - **Remote Login (SSH) is on**, in System Settings > General > Sharing. `send-secrets.sh` needs it.
   - **Screen Sharing is on**, in the same place, so you can click through pop-ups without a monitor.
   - **An HDMI dummy plug is in**, if no monitor is attached, so macOS draws a full-size screen.
   - **[Rex](https://www.superlogical.com/rex) is in `/Applications`.**
   - You know the Mac's **local hostname** (System Settings > General > Sharing, at the bottom, like `Tonys-Mac-mini.local`). The steps below call the part before `.local` `<mac>`.
2. **As the admin account:** `sudo bash admin-setup.sh` (download it from this repo first), or do the same in System Settings with [admin-setup-by-hand.md](mac/admin-setup-by-hand.md). It creates the `factory` user (not an admin) with automatic login (on macOS 27 this step can fail; then set it in System Settings > Users & Groups > Automatically log in as), keeps the Mac awake and restarting after power cuts, turns on the firewall, and installs Apple's command line tools for git. If the tools ask you to click Install, use Screen Sharing.
3. **As `factory`:** restart, and the Mac logs in as `factory` on its own. The first time, macOS shows its new-user setup screens once (skip the Apple ID). Open Rex.app once and sign in. Then clone this repo to `~/neon-mac-mini-factory` and run `mac/bootstrap.sh`. It installs Node 24 (with mise) and Pi, runs `npm ci`, and turns on auto-start. Don't install your dotfiles or a `~/AGENTS.md` for `factory`.
4. **On your laptop:**
   - After a factory reset, the Mac has a new SSH identity, and SSH refuses to connect with "REMOTE HOST IDENTIFICATION HAS CHANGED". Forget the old one first: `ssh-keygen -R <mac>.local` and `ssh-keygen -R <the Mac's IP address>`.
   - Run `mac/send-secrets.sh factory@<mac>.local`. It creates an AI Gateway credential for that Mac and writes its `~/.factory/worker.env` over SSH, copying the other settings from the laptop's. The secrets are never printed. `--dry-run` shows the plan first. The worker id is the first part of the host name; pass a second argument to choose another, like `mac/send-secrets.sh factory@<mac>.local mac-mini`.
5. **On the Mac:** `mac/doctor.sh` checks everything and prints ok, warn, or FAIL for each item.
6. **Connect from the laptop:** follow [Reach the Mac mini from your laptop](#reach-the-mac-mini-from-your-laptop).

Day to day:

| Script             | What it does                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `mac/start.sh`     | Opens the `factory` Rex session (worker and dashboard). A LaunchAgent runs it at login and every 5 minutes; it does nothing when it's up.   |
| `mac/update.sh`    | Pulls the newest code, runs `npm ci` if the lockfile changed, and restarts the worker once its running jobs finish.                         |
| `mac/doctor.sh`    | Checks Mac settings, tools, the npm registry, `worker.env`, the database login, AI Gateway, the Function, and the Rex session.              |
| `mac/reset.sh`     | Closes the session and all job tabs, deletes the job folders, and starts fresh. Jobs it held go back to the queue when their lease expires. |
| `mac/uninstall.sh` | Removes auto-start, the session, the job folders and (after asking) `~/.factory`. Then revoke the Mac's AI Gateway credential.              |

The worker pane restarts the worker after a crash. Ctrl+C stops it gently (no new jobs, running jobs finish), and Enter starts it again. Once an hour the worker closes the tabs and deletes the folders of jobs that finished over a day ago.

### Reach the Mac mini from your laptop

Rex connects your laptop to the Mac mini over Tailscale, at home or away. You don't need the Tailscale app on either machine; Rex has Tailscale built in.

1. **On the Mac mini, once:** turn on Rex's Tailscale and sign in with the link it prints. After a factory reset, first remove the Mac's old device in the [Tailscale admin console](https://login.tailscale.com/admin/machines). Otherwise the new one gets a `-1` at the end of its name, and the laptop's saved host stops working.

   ```bash
   defaults write com.superlogical.rex rex.server.tailnet-enabled -bool true
   rex server tailscale on
   ```

2. **On your laptop, once:** in the Rex app, open Settings > Developer, turn on Developer Mode, and under Experimental Features turn on **Connect through this server's Tailscale**. Then save the Mac mini as a host:

   ```bash
   rex hosts add mac-mini https://<mac>.<tailnet>.ts.net
   ```

   If the Mac mini's Tailscale address changes (for example after a factory reset), remove the old host with `rex hosts remove mac-mini` and add it again.

3. **Watch jobs:** in the Rex app, switch to the `mac-mini` host and open the `factory` session. A new tab on that host is a shell on the Mac mini, so you can run `mac/doctor.sh` or `mac/update.sh` from anywhere.

**Screen Sharing** goes through a Rex tunnel. Leave this running in a laptop tab:

```bash
rex -S mac-mini forward new -s tony -L 5901:localhost:5900
```

Then run `open vnc://localhost:5901` and log in as `factory` or `admin`. Press Ctrl+C in the tunnel's tab when you're done.

- `-s` names a Rex session on the Mac mini to hold the tunnel. Use your own session, not `factory`.
- Local port 5901 keeps the tunnel apart from your laptop's own Screen Sharing on 5900.

**SSH** (`ssh factory@<mac>.local`) only works on the home network. Away from home, use a Rex tab on the `mac-mini` host instead.
