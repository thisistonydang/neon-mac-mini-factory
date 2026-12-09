// The worker: claims jobs from Neon and runs each one in its own Rex tab.
//
//   npm run worker
//
// It reads only ~/.factory/worker.env. It connects as factory_worker, which can read
// jobs_dashboard and call the four worker functions, nothing else. It has no
// GitHub token: the Function publishes everything.

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { config } from "dotenv";
import pg from "pg";

import { workerEnv } from "../env.ts";
import { verifyFullSsl } from "../lib/pg-url.ts";
import { cleanUp } from "./cleanup.ts";
import { runJob, type ClaimedJob, type Context } from "./job.ts";
import { ensureSession } from "./rex.ts";

const CLAIM_EVERY_MS = 5_000;
const CLEAN_EVERY_MS = 60 * 60 * 1000;

config({ path: join(homedir(), ".factory", "worker.env"), quiet: true });
const env = workerEnv();

const log = (message: string) =>
  console.log(`${new Date().toLocaleTimeString()}  ${message}`);

/** Pi's model list for the agents: Anthropic models through AI Gateway. */
async function writePiConfig(agentDir: string): Promise<void> {
  const model = (id: string, name: string, contextWindow: number) => ({
    id,
    name,
    reasoning: true,
    input: ["text", "image"],
    contextWindow,
    maxTokens: 64_000,
    compat: { forceAdaptiveThinking: true },
  });
  const models = [
    model("claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000),
    model("claude-opus-5-5", "Claude Opus 5.5", 1_000_000),
    model("claude-haiku-5-5", "Claude Haiku 5.5", 200_000),
  ];
  if (!models.some((m) => m.id === env.AGENT_MODEL))
    models.push(model(env.AGENT_MODEL, env.AGENT_MODEL, 200_000));
  const config = {
    providers: {
      neon: {
        baseUrl: `${env.NEON_AI_GATEWAY_BASE_URL.replace(/\/$/, "")}/anthropic`,
        api: "anthropic-messages",
        // Pi reads the token from the agent's environment when it calls the model.
        apiKey: "$NEON_AI_GATEWAY_TOKEN",
        models,
      },
    },
  };
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    { mode: 0o600 },
  );
}

async function main(): Promise<void> {
  const workerId = env.WORKER_ID ?? hostname();
  const jobsDir = env.JOBS_DIR ?? join(homedir(), "factory-jobs");
  const agentDir = join(homedir(), ".factory", "pi-agent");
  const here = dirname(fileURLToPath(import.meta.url));
  const piBin = (
    await promisify(execFile)("/bin/sh", ["-c", 'command -v "$0"', env.PI_BIN])
  ).stdout.trim();
  if (!piBin) throw new Error(`can't find Pi (${env.PI_BIN})`);

  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  await writePiConfig(agentDir);

  const pool = new pg.Pool({
    connectionString: verifyFullSsl(env.FACTORY_DATABASE_URL),
    max: env.MAX_JOBS + 1,
  });
  pool.on("error", (error) => log(`database: ${error.message}`));

  const ctx: Context = {
    env,
    pool,
    workerId,
    session: await ensureSession(env.REX_SESSION),
    jobsDir,
    agentDir,
    piBin,
    extension: join(here, "pi-extension.ts"),
    // What the agents can run: Node, Pi, git, and the usual system tools.
    path: [
      ...new Set([
        dirname(process.execPath),
        dirname(piBin),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ]),
    ].join(":"),
    log,
  };

  const running = new Set<string>();
  let stopping = false;
  const stop = () => {
    if (stopping || running.size === 0) process.exit(0);
    stopping = true;
    log(
      `stopping: no new jobs. Waiting for ${running.size} running job(s). Press Ctrl+C again to quit now.`,
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  log(
    `worker ${workerId} started: up to ${env.MAX_JOBS} jobs, repo ${env.FACTORY_REPO}, model ${env.AGENT_MODEL}`,
  );
  log(`jobs in ${jobsDir}, tabs in Rex session ${env.REX_SESSION}`);

  // Old job tabs and folders: once a minute after starting, then hourly.
  let nextCleanup = Date.now() + 60_000;
  const tidy = async () => {
    nextCleanup = Date.now() + CLEAN_EVERY_MS;
    try {
      const { tabs, folders } = await cleanUp(ctx.session, jobsDir, running);
      if (tabs || folders)
        log(
          `cleanup: closed ${tabs} tab(s), deleted ${folders} folder(s) older than a day`,
        );
    } catch (error) {
      log(`cleanup failed: ${error instanceof Error ? error.message : error}`);
    }
  };

  let lastError = "";
  while (!stopping) {
    if (Date.now() >= nextCleanup) await tidy();
    try {
      while (running.size < env.MAX_JOBS) {
        const { rows } = await pool.query<ClaimedJob>(
          "select * from claim_job($1)",
          [workerId],
        );
        const job = rows[0];
        if (!job) break;
        running.add(job.key);
        runJob(ctx, job)
          .catch((error) =>
            log(
              `${job.key}: worker error: ${error instanceof Error ? error.stack : error}`,
            ),
          )
          .finally(() => {
            running.delete(job.key);
            if (stopping && running.size === 0) process.exit(0);
          });
      }
      lastError = "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) log(`claim failed: ${message}`);
      lastError = message;
    }
    await new Promise((resolve) => setTimeout(resolve, CLAIM_EVERY_MS));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
