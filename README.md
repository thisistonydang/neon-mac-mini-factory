# neon-mac-mini-factory

A software factory on [Neon](https://neon.com) that runs its coding agents on a Mac mini. It turns GitHub issues and prompts into pull requests and reviews every pull request. Each agent run is a live [Rex](https://www.superlogical.com/rex) tab.

It works on [`thisistonydang/factory-demo-app`](https://github.com/thisistonydang/factory-demo-app). See [PLAN.md](PLAN.md) for the design.

> Work in progress. So far this repo has the database schema.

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
