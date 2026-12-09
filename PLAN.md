# neon-mac-mini-factory: plan

A software factory that turns GitHub issues and prompts into pull requests and reviews every pull request. The factory's brain runs on Neon. Its coding agents run on a Mac mini that acts as a sandbox, and every agent run is a live Rex tab you can watch from a laptop.

Background reading:

- [Build your first software factory on Neon](https://neon.com/blog/build-your-first-software-factory)
- [Building a software factory on Neon](https://neon.com/blog/building-a-software-factory-on-neon)
- [Software factory starter prompt](https://neon.com/docs/ai/software-factory-starter-prompt)
- [Software factory Function template](https://neon.com/functions/templates/software-factory)

## Services

| Service      | Used for                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------- |
| **Neon**     | Functions (the manager), Postgres (the job list), AI Gateway (models)                                    |
| **GitHub**   | The public demo app repo, issues, pull requests, the `tony-factory-bot` account, and Actions for CI only |
| **Mac mini** | The worker, the agents, and Rex                                                                          |

Not used: Sentry, Freestyle, Vercel. Vercel may come back later for previews.

## Architecture

```
   GitHub                         Neon                              Mac mini (sandbox)
 ┌─────────────┐        ┌───────────────────────────┐       ┌──────────────────────────────┐
 │ issues, PRs │───────▶│ Function (trusted manager)│       │ Rex session "factory"        │
 │             │◀───────│  /tick: find work, check  │       │  tab: worker + dashboard     │
 │ CI (Actions)│        │   and publish results     │       │  tab per job: agent(s)       │
 └─────────────┘        │  /mcp: start_task, list,  │       │                              │
                        │   get                     │       │ worker: claim job, clone,    │
 You (MCP) ────────────▶│                           │       │  run agent, save result      │
                        │ Postgres: jobs, events  ◀─┼──────▶│                              │
                        └───────────────────────────┘       │ agents ──▶ AI Gateway        │
                                                            └──────────────────────────────┘
                                                                      ▲
                                                          Laptop: Rex over Tailscale
```

## Trust split

The Function is trusted. The Mac mini is an untrusted sandbox: anything on it can be read by an agent.

|                      | Function (trusted)           | Mac mini (untrusted)                                                 |
| -------------------- | ---------------------------- | -------------------------------------------------------------------- |
| Runs agents          | No                           | Yes                                                                  |
| Writes to GitHub     | Yes, the only part that does | No                                                                   |
| GitHub token         | Yes (`tony-factory-bot`)     | None. The demo repo is public, so cloning needs no token.            |
| Neon API key (later) | Yes                          | No                                                                   |
| Database             | Project owner                | `factory_worker`: can only call the worker functions and read a view |
| Holds                | Rules, limits, kill switch   | `factory_worker` login, and an AI Gateway token or ChatGPT login     |

## Assembly lines

| Trigger                                 | Agents (on the Mac mini)                         | Published by the Function |
| --------------------------------------- | ------------------------------------------------ | ------------------------- |
| `start_task` over MCP                   | 1 builder                                        | Pull request              |
| GitHub issue (from people who can push) | 1 builder                                        | Pull request closing it   |
| Pull request opened or updated          | 3 read-only reviewers: security, UX, engineering | 3 comments                |

A new commit on a pull request gets a new job key, such as `review:4@abc1234`, so it's reviewed again.

## Job flow

1. **Function** finds new work each minute and adds a job, such as `issue:12`.
2. **Worker** calls `claim_job`, gets a lease, clones the repo into a fresh folder and opens a Rex tab.
3. **Agent** works in the tab. You can watch it and type to steer it.
4. **Worker** calls `finish_job` with the result (a diff and summary, or review texts), then calls the Function's `/tick`.
5. **Function** runs the rule checks (no `.github/workflows/` changes, size limit, allowed files), then opens the pull request or posts the comments.
6. **CI** runs typecheck, build and a format check on the pull request.
7. **A person** reviews and merges.

Statuses: `queued` → `running` → `finished` (result saved) → `publishing` → `done`, or `failed` / `cancelled`. A job whose lease runs out goes back to `queued` until it runs out of attempts.

## Checks before merge

| Check        | Where          | Who or what                                     |
| ------------ | -------------- | ----------------------------------------------- |
| Rule check   | Function       | Code, no AI                                     |
| Agent review | Mac mini       | 3 Pi reviewers                                  |
| CI           | GitHub Actions | Typecheck, build, format. Read-only, no secrets |
| Final review | GitHub         | A person                                        |

## Agents

- Pi by default. `PI_AUTH` picks how it pays: `gateway` (AI Gateway credits), `chatgpt` (a ChatGPT plan), or `apikey`.
- Optional adapters: Claude Code (Claude subscription) and Codex.
- Agent and model can be set per job kind, for example a cheaper model for reviewers.
- Reviewers get read-only tools and ignore the repository's own `.pi` settings.
- A small Pi extension writes the final answer to `result.json` and closes Pi when the run settles.

## Limits

Stored in the `settings` table so they hold across workers:

- At most 3 running jobs (`max_running`)
- 30 minutes per job (`max_job_minutes`)
- 2 attempts per job (`max_attempts` on each job)
- 90-second leases, renewed every 30 seconds (`lease_seconds`)
- Results up to 2 MB (`max_result_bytes`)
- `paused` is the kill switch: no new jobs are claimed while it's on

## Rex

- The same Rex app as the laptop, running as the `factory` user, which logs in automatically.
- One `factory` session: a worker tab split into logs and a job dashboard, and one tab per job (3 panes for reviews).
- Finished tabs close after 24 hours.
- The laptop connects over Tailscale.
- Secrets never go through Rex's `--env`, because Rex saves those values with the tab.

## Mac mini

- By hand: an `admin` account with no Apple ID, FileVault off (so it recovers from power cuts on its own), Remote Login on, an HDMI dummy plug.
- `mac/admin-setup.sh` (with sudo, from the admin account): creates the `factory` user with automatic login, sets power and firewall settings, and installs Apple's command line tools.
- `mac/bootstrap.sh` (safe to rerun, as `factory`): installs Node and Pi, sets up the worker and auto-start, and runs `doctor.sh`. Rex.app is installed by hand.
- `mac/send-secrets.sh` (on the laptop): writes the Mac's `worker.env` over SSH, with its own AI Gateway credential.
- `mac/update.sh`, `mac/doctor.sh`, `mac/reset.sh`, `mac/uninstall.sh`.
- npm uses the public registry (`registry.npmjs.org`). Lockfiles that point at a private proxy hang in CI, and the demo app's CI fails fast on them.

### Dotfiles on the Mac mini (revisit later)

- Tony's public dotfiles repo is fine to clone. Link everything except `.gitconfig`.
- Its committed `.gitconfig` turns on commit signing with `~/.ssh/id_ed25519` and sets Tony's name and email. The `factory` user has no such key, so an agent's `git commit` would fail, and commits would show Tony's name.
- Its `.zshrc` installs Starship with `curl ... | sh` when it's missing. Harmless, and the worker doesn't use the shell.

### SSH hardening (revisit later)

- Over IPv4 the Mac mini has a private address (`192.168.1.x`), so only the home network can reach SSH.
- It also has public IPv6 addresses (`2600:1700:...`, AT&T). Only the router's IPv6 firewall blocks the internet. Check that "Reflexive ACL" (block inbound IPv6) is on at `http://192.168.1.254` > Firewall.
- Anyone on the home Wi-Fi can try SSH. Today only the passwords protect it.
- Screen Sharing (port 5900) is the same: home network only over IPv4, and the router's IPv6 firewall is what blocks the internet.
- Ideas: SSH keys only (add the laptop's key, turn off password logins), limit Remote Login to `admin` and `factory`. Access from outside home already works through Rex (a shell, and Screen Sharing through `rex forward`; see the README), so SSH can stay home-only.

### Tailscale reach from the Mac mini (revisit later)

The Mac mini may be able to reach your other machines through Tailscale. Not tested yet.

- Tailscale's default access rules let every device on the tailnet reach every other device.
- Rex on the Mac mini signed in to Tailscale as Tony (`tonytadang@gmail.com`), so it counts as one of his own devices.
- The laptops' Rex servers are on the tailnet and accept Tony's own devices. A Rex connection gives full terminal control.
- Agents run as `factory` on the Mac mini, where `rex` is installed. A prompt injection in an issue, or a bad npm package, could use it to reach a laptop.
- First, check whether the Mac mini can reach a laptop's Rex today.
- Fix ideas, strongest first:
  1. Tag the Mac mini (`tag:factory`) and add a Tailscale ACL: laptops can reach it, it can reach nothing. Test that Rex still accepts the laptop's connection to a tagged device.
  2. Turn off incoming Rex Tailscale on the laptops, so they only connect out.
  3. Keep `rex` off the agents' `PATH`. A partial fix only.

## Repositories

1. [`thisistonydang/factory-demo-app`](https://github.com/thisistonydang/factory-demo-app) (public): Neon's `realtime/with-tanstack` example (TanStack Start, npm, Neon Auth, Realtime) with CI.
2. `neon-mac-mini-factory` (this repo): the Function, worker, agent adapters, Pi extension, migrations, and Mac scripts.

## Accounts and secrets

| Secret                                                | Where                             |
| ----------------------------------------------------- | --------------------------------- |
| `tony-factory-bot` classic token, `public_repo` scope | Neon Function only                |
| `FACTORY_TOKEN` (MCP bearer token)                    | Neon Function and your MCP client |
| AI Gateway token                                      | Mac mini, given to agents         |
| `factory_worker` database URL                         | Mac mini                          |

The bot token expires after 90 days. A GitHub App could replace the bot account later, with short-lived tokens and no manual renewal.

## Neon

- Org: Tony Dang (`org-jolly-paper-54728796`)
- Project: `neon-mac-mini-factory` (`rough-smoke-40118189`), `aws-us-east-2`
- AI Gateway credits are on the org.

## Build phases

| #     | What                                                                                 | Done when                                              |
| ----- | ------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| 1     | Bot account, demo app repo with CI, Neon project, AI Gateway credits, tables         | CI passes and the tables exist                         |
| 2     | Function: tick, MCP, rule checks, publishing                                         | An issue creates a job                                 |
| 3     | Worker and Pi, on the laptop with the laptop's Rex                                   | `start_task` opens a tab and a pull request appears    |
| 4     | Issues and reviews                                                                   | An issue becomes a pull request with 3 review comments |
| 5     | Mac scripts, tested on a spare macOS user first                                      | `doctor.sh` passes                                     |
| 6     | The Mac mini, connected from the laptop through Rex over Tailscale                   | A job can be watched live from the laptop              |
| 7     | Claude Code and Codex adapters                                                       | The same job works with each                           |
| Later | Database branch per job, schema diff, Vercel previews, a "fix CI" line, Vitest tests | –                                                      |

## Still to check while building

- The Pi extension can save the result and close Pi (`agent_settled`, `ctx.shutdown()`).
- ~~Rex comes back cleanly after automatic login.~~ Checked on 2026-12-09: after a power cut, the Mac mini restarted, logged in, and Rex brought back the factory session with the worker running.
- Anyone holding the `factory_worker` login can act as any worker id. That's acceptable with one Mac mini; with several, give each its own role.
