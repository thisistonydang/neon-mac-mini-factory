// One job, from claim to result: clone the repo, run the agents in Rex panes,
// keep the lease, collect what they did, and hand it back.

import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Pool } from "pg";

import type { WorkerEnv } from "../env.ts";
import { folderKey } from "./cleanup.ts";
import { capture, closeTab, openTab, splitPane, type Pane } from "./rex.ts";

const exec = promisify(execFile);

export type ClaimedJob = {
  key: string;
  kind: "change" | "review";
  title: string;
  ref: string;
  data: {
    agents: { name: string; prompt: string }[];
    pull?: number;
    base_branch?: string;
  };
  harness: string;
  model: string | null;
  attempts: number;
};

export type Context = {
  env: WorkerEnv;
  pool: Pool;
  workerId: string;
  session: string;
  jobsDir: string;
  agentDir: string;
  piBin: string;
  extension: string;
  path: string;
  log: (message: string) => void;
};

type AgentResult = {
  ok: boolean;
  text: string;
  stop_reason: string | null;
  error: string | null;
};

const POLL_MS = 3_000;
const RENEW_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    maxBuffer: 200_000_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

/** A script that runs one agent with a clean environment, then records its exit code. */
export function agentScript(
  ctx: Context,
  job: ClaimedJob,
  dir: string,
  repo: string,
  name: string,
): string {
  const reviewer = job.kind === "review";
  const model = job.model ?? ctx.env.AGENT_MODEL;
  const args = [
    ctx.piBin,
    "--agent-dir",
    ctx.agentDir,
    "--session-dir",
    join(dir, "sessions"),
    "--no-mcp",
    "--no-skills",
    "--no-extensions",
    "--no-prompt-templates",
    "--no-approve",
    // Reviewers read the change but don't edit, and ignore the branch's AGENTS.md.
    ...(reviewer
      ? ["--tools", "read,grep,find,ls,bash", "--no-context-files"]
      : []),
    "-e",
    ctx.extension,
    "--model",
    `neon/${model}`,
    "--name",
    `${job.key} ${name}`,
  ].map(shellQuote);
  return `#!/bin/sh
# neon-mac-mini-factory: runs the ${name} agent for job ${job.key}. Written by the worker.
cd ${shellQuote(repo)} || exit 1
token=$(cat ${shellQuote(join(dir, "gateway-token"))})
env -i HOME=${shellQuote(process.env.HOME ?? "")} PATH=${shellQuote(ctx.path)} \\
  TERM="\${TERM:-xterm-256color}" COLORTERM="\${COLORTERM:-}" LANG=en_US.UTF-8 \\
  NEON_AI_GATEWAY_TOKEN="$token" FACTORY_RESULT_FILE=${shellQuote(join(dir, `${name}.result.json`))} \\
  ${args.join(" ")} -- "$(cat ${shellQuote(join(dir, `${name}.prompt.md`))})"
echo $? > ${shellQuote(join(dir, `${name}.exit`))}
`;
}

async function prepare(
  ctx: Context,
  job: ClaimedJob,
  dir: string,
  repo: string,
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await git(dir, [
    "clone",
    "--quiet",
    "--no-tags",
    `https://github.com/${ctx.env.FACTORY_REPO}.git`,
    repo,
  ]);
  // Reviews and fixes work on a pull request's head, which may not be on any branch we cloned.
  if (job.data.pull) {
    await git(repo, [
      "fetch",
      "--quiet",
      "origin",
      `pull/${job.data.pull}/head`,
    ]);
  }
  await git(repo, ["checkout", "--quiet", "--detach", job.ref]);
  const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
  if (head !== job.ref)
    throw new Error(`checked out ${head}, expected ${job.ref}`);
  // The worker has no GitHub token, but this laptop might. The agent's changes go back
  // through the Function, never through git push.
  await git(repo, [
    "remote",
    "set-url",
    "--push",
    "origin",
    "no-push://disabled",
  ]);

  const tokenFile = join(dir, "gateway-token");
  await writeFile(tokenFile, ctx.env.NEON_AI_GATEWAY_TOKEN, { mode: 0o600 });
  for (const agent of job.data.agents) {
    await writeFile(join(dir, `${agent.name}.prompt.md`), agent.prompt, {
      mode: 0o600,
    });
    const script = join(dir, `${agent.name}.sh`);
    await writeFile(script, agentScript(ctx, job, dir, repo, agent.name), {
      mode: 0o700,
    });
    await chmod(script, 0o700);
  }
}

/** Every changed file against the job's commit, with contents, as the Function expects. */
async function collectChange(
  ctx: Context,
  job: ClaimedJob,
  repo: string,
  summary: string,
) {
  const lockfile = join(repo, "package-lock.json");
  const from = ctx.env.LOCKFILE_REGISTRY_REWRITE;
  if (from && existsSync(lockfile)) {
    const text = await readFile(lockfile, "utf8");
    if (text.includes(from))
      await writeFile(
        lockfile,
        text.replaceAll(from, "https://registry.npmjs.org/"),
      );
  }

  await git(repo, ["add", "-A"]);
  // ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0" for each file.
  const fields = (
    await git(repo, [
      "diff",
      "--cached",
      "--raw",
      "-z",
      "--no-renames",
      job.ref,
    ])
  ).split("\0");
  if (fields.at(-1) === "") fields.pop();
  const files = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i].slice(1).split(" ");
    const path = fields[i + 1];
    if (status === "D") {
      files.push({ path, status: "D", mode: oldMode });
    } else {
      const content = await readFile(join(repo, path));
      files.push({
        path,
        status: status === "A" ? "A" : "M",
        mode: newMode,
        content_base64: content.toString("base64"),
      });
    }
  }
  return { summary, base: job.ref, files };
}

async function readResult(
  dir: string,
  name: string,
): Promise<AgentResult | undefined> {
  const file = join(dir, `${name}.result.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(await readFile(file, "utf8")) as AgentResult;
}

const exited = (dir: string, name: string) =>
  existsSync(join(dir, `${name}.exit`));

async function fail(
  ctx: Context,
  job: ClaimedJob,
  error: string,
  tail?: string,
): Promise<void> {
  const { rows } = await ctx.pool.query<{ ok: boolean }>(
    "select fail_job($1, $2, $3, $4) as ok",
    [ctx.workerId, job.key, error, tail ?? null],
  );
  ctx.log(
    `${job.key}: failed (${error})${rows[0]?.ok ? "" : ", but the job was no longer ours"}`,
  );
}

export async function runJob(ctx: Context, job: ClaimedJob): Promise<void> {
  const dir = join(ctx.jobsDir, `${folderKey(job.key)}-a${job.attempts}`);
  const repo = join(dir, "repo");
  const names = job.data.agents.map((agent) => agent.name);
  ctx.log(
    `${job.key}: claimed (attempt ${job.attempts}), ${names.length} agent(s), ${dir}`,
  );

  if (job.harness !== "pi")
    return fail(ctx, job, `harness ${job.harness} isn't supported yet`);
  if (names.length === 0) return fail(ctx, job, "job has no agents");

  const panes: Pane[] = [];
  const tail = async () =>
    (await Promise.all(panes.map((pane) => capture(ctx.session, pane))))
      .join("\n---\n")
      .slice(-8000);

  try {
    await prepare(ctx, job, dir, repo);
    const [first, ...rest] = names;
    const firstPane = await openTab(
      ctx.session,
      job.key,
      repo,
      join(dir, `${first}.sh`),
    );
    panes.push(firstPane);
    for (const name of rest)
      panes.push(
        await splitPane(
          ctx.session,
          panes.at(-1)!,
          name,
          repo,
          join(dir, `${name}.sh`),
        ),
      );
  } catch (error) {
    return fail(
      ctx,
      job,
      `setup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  ctx.log(`${job.key}: agents started in Rex tab ${job.key}`);

  let lastRenew = Date.now();
  while (!names.every((name) => exited(dir, name))) {
    await sleep(POLL_MS);
    if (Date.now() - lastRenew < RENEW_MS) continue;
    lastRenew = Date.now();
    const { rows } = await ctx.pool.query<{ ok: boolean }>(
      "select renew_lease($1, $2, $3) as ok",
      [ctx.workerId, job.key, await tail()],
    );
    if (!rows[0]?.ok) {
      ctx.log(
        `${job.key}: lease lost (cancelled or over the time limit), closing the tab`,
      );
      await closeTab(ctx.session, panes[0].window);
      return fail(ctx, job, "stopped: cancelled or over the time limit");
    }
  }

  const results = new Map<string, AgentResult>();
  for (const name of names) {
    const result = await readResult(dir, name);
    if (!result?.ok) {
      const why = result
        ? `stop reason ${result.stop_reason}${result.error ? `: ${result.error}` : ""}`
        : "Pi exited without an answer";
      return fail(
        ctx,
        job,
        `${name} agent didn't finish: ${why}`,
        await tail(),
      );
    }
    results.set(name, result);
  }

  try {
    const result =
      job.kind === "review"
        ? {
            reviews: Object.fromEntries(
              [...results].map(([name, r]) => [name, r.text]),
            ),
          }
        : await collectChange(ctx, job, repo, results.get(names[0])!.text);
    const { rows } = await ctx.pool.query<{ ok: boolean }>(
      "select finish_job($1, $2, $3, $4) as ok",
      [ctx.workerId, job.key, result, await tail()],
    );
    if (!rows[0]?.ok)
      return ctx.log(`${job.key}: finished, but the job was no longer ours`);
    const files =
      "files" in result ? `, ${result.files.length} changed file(s)` : "";
    ctx.log(`${job.key}: finished${files}`);
  } catch (error) {
    return fail(
      ctx,
      job,
      `collecting the result failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Ask the Function to publish now instead of at its next tick. Its tick catches up if this fails.
  try {
    const response = await fetch(
      new URL("/publish", ctx.env.FACTORY_FUNCTION_URL),
      { method: "POST" },
    );
    ctx.log(
      `${job.key}: publish requested (${response.status}) ${(await response.text()).slice(0, 200)}`,
    );
  } catch (error) {
    ctx.log(
      `${job.key}: publish request failed, the next tick will publish it (${error})`,
    );
  }
}
