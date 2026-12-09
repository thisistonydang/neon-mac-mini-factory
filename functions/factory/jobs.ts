// Database access for the Function. The Function connects as the project owner,
// so it can do anything. The Mac mini goes through the worker functions instead.

import type { Pool, PoolClient } from "pg";

import type { Agent } from "./prompts.ts";

export type Status =
  | "queued"
  | "running"
  | "finished"
  | "publishing"
  | "done"
  | "failed"
  | "cancelled";

export type JobData = {
  agents: Agent[];
  issue?: number;
  pull?: number;
  base_branch?: string;
  // Fix jobs: the pull request's branch, and what started the fix.
  branch?: string;
  fix?: { trigger: "auto" | "comment"; round?: number; comment?: number };
};

export type Job = {
  key: string;
  kind: "change" | "review";
  source: "mcp" | "issue" | "pull";
  status: Status;
  title: string;
  prompt: string;
  ref: string;
  data: JobData;
  harness: "pi" | "claude" | "codex";
  model: string | null;
  attempts: number;
  max_attempts: number;
  claimed_by: string | null;
  lease_until: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  result: unknown;
  result_url: string | null;
  error: string | null;
  log_tail: string | null;
  created_at: Date;
  updated_at: Date;
};

export type NewJob = Pick<
  Job,
  | "key"
  | "kind"
  | "source"
  | "title"
  | "prompt"
  | "ref"
  | "data"
  | "harness"
  | "model"
>;

export type Settings = {
  paused: boolean;
  max_running: number;
  lease_seconds: number;
  max_job_minutes: number;
  max_result_bytes: number;
  auto_fix: boolean;
  max_fix_rounds: number;
};

const ACTOR = "function";

async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const value = await work(client);
    await client.query("commit");
    return value;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export function createJobs(pool: Pool, maxQueued: number) {
  async function event(
    key: string | null,
    kind: string,
    body: object = {},
    client: Pool | PoolClient = pool,
  ) {
    await client.query(
      "insert into events (job_key, kind, actor, body) values ($1, $2, $3, $4)",
      [key, kind, ACTOR, body],
    );
  }

  /**
   * Adds a queued job. Returns "created", "exists" when the key already has a job,
   * or "full" when the queue is at its limit. The lock stops overlapping ticks from
   * both seeing a free spot.
   */
  async function enqueue(job: NewJob): Promise<"created" | "exists" | "full"> {
    return transaction(pool, async (client) => {
      await client.query(
        "select pg_advisory_xact_lock(hashtext('neon-mac-mini-factory:enqueue'))",
      );
      const exists = await client.query("select 1 from jobs where key = $1", [
        job.key,
      ]);
      if (exists.rowCount) return "exists";
      const queued = await client.query<{ n: number }>(
        "select count(*)::int as n from jobs where status = 'queued'",
      );
      if (queued.rows[0].n >= maxQueued) return "full";
      await client.query(
        `insert into jobs (key, kind, source, title, prompt, ref, data, harness, model)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          job.key,
          job.kind,
          job.source,
          job.title,
          job.prompt,
          job.ref,
          job.data,
          job.harness,
          job.model,
        ],
      );
      await event(
        job.key,
        "queued",
        {
          source: job.source,
          ref: job.ref,
          harness: job.harness,
          model: job.model,
        },
        client,
      );
      return "created";
    });
  }

  /** Cancels queued reviews of older commits of the same pull request. */
  async function cancelStaleReviews(
    pull: number,
    keep: string,
  ): Promise<string[]> {
    const { rows } = await pool.query<{ key: string }>(
      `update jobs set status = 'cancelled', finished_at = now(), error = 'a newer commit was pushed'
        where kind = 'review' and status = 'queued' and (data->>'pull')::int = $1 and key <> $2
        returning key`,
      [pull, keep],
    );
    for (const { key } of rows)
      await event(key, "cancelled", { reason: "superseded", by: keep });
    return rows.map((row) => row.key);
  }

  /** Cancels queued fixes of older commits of the same pull request. */
  async function cancelStaleFixes(
    pull: number,
    head: string,
  ): Promise<string[]> {
    const { rows } = await pool.query<{ key: string }>(
      `update jobs set status = 'cancelled', finished_at = now(), error = 'a newer commit was pushed'
        where kind = 'change' and data ? 'fix' and status = 'queued'
          and (data->>'pull')::int = $1 and ref <> $2
        returning key`,
      [pull, head],
    );
    for (const { key } of rows)
      await event(key, "cancelled", { reason: "superseded", head });
    return rows.map((row) => row.key);
  }

  async function exists(key: string): Promise<boolean> {
    const { rows } = await pool.query("select 1 from jobs where key = $1", [
      key,
    ]);
    return rows.length > 0;
  }

  /**
   * A pull request's fix jobs so far: \`auto\` counts automatic rounds that weren't
   * cancelled, \`done\` counts fixes that committed, \`active\` is true while one is in flight.
   */
  async function fixCounts(pull: number) {
    const { rows } = await pool.query<{
      auto: number;
      done: number;
      active: boolean;
    }>(
      `select count(*) filter (where data->'fix'->>'trigger' = 'auto' and status <> 'cancelled')::int as auto,
              count(*) filter (where status = 'done'
                               and case when jsonb_typeof(result->'files') = 'array'
                                    then jsonb_array_length(result->'files') > 0 end)::int as done,
              bool_or(status in ('queued', 'running', 'finished', 'publishing')) as active
         from jobs
        where kind = 'change' and data ? 'fix' and (data->>'pull')::int = $1`,
      [pull],
    );
    const row = rows[0];
    return {
      auto: row?.auto ?? 0,
      done: row?.done ?? 0,
      active: row?.active ?? false,
    };
  }

  /** The newest published review of a pull request, if any. */
  async function latestReview(pull: number): Promise<Job | undefined> {
    const { rows } = await pool.query<Job>(
      `select * from jobs
        where kind = 'review' and status = 'done' and (data->>'pull')::int = $1
        order by finished_at desc nulls last limit 1`,
      [pull],
    );
    return rows[0];
  }

  /** Takes one finished job for publishing. Only one caller gets each job, even when ticks overlap. */
  async function takeFinished(): Promise<Job | undefined> {
    const { rows } = await pool.query<Job>(
      `update jobs set status = 'publishing'
        where key = (select key from jobs where status = 'finished' order by finished_at
                     limit 1 for update skip locked)
        returning *`,
    );
    if (rows[0]) await event(rows[0].key, "publishing");
    return rows[0];
  }

  async function markDone(
    key: string,
    url: string | null,
    body: object = {},
  ): Promise<void> {
    await pool.query(
      `update jobs set status = 'done', result_url = $2, error = null where key = $1`,
      [key, url],
    );
    await event(key, "done", { url, ...body });
  }

  async function markFailed(
    key: string,
    error: string,
    stage: string,
  ): Promise<void> {
    await pool.query(
      `update jobs set status = 'failed', error = $2 where key = $1`,
      [key, error.slice(0, 4000)],
    );
    await event(key, "failed", { stage, error: error.slice(0, 500) });
  }

  /** A Function can be stopped mid-publish. Jobs stuck there for 15 minutes fail. */
  async function failStuckPublishing(): Promise<string[]> {
    const { rows } = await pool.query<{ key: string }>(
      `update jobs set status = 'failed', error = 'publishing was interrupted'
        where status = 'publishing' and updated_at < now() - interval '15 minutes'
        returning key`,
    );
    for (const { key } of rows)
      await event(key, "failed", { stage: "publish", reason: "interrupted" });
    return rows.map((row) => row.key);
  }

  async function settings(): Promise<Settings> {
    const { rows } = await pool.query<Settings>(
      `select paused, max_running, lease_seconds, max_job_minutes, max_result_bytes,
              auto_fix, max_fix_rounds from settings`,
    );
    return rows[0];
  }

  async function setPaused(paused: boolean): Promise<Settings> {
    await pool.query("update settings set paused = $1", [paused]);
    await event(null, paused ? "paused" : "resumed");
    return settings();
  }

  async function setFixSettings(change: {
    auto_fix?: boolean;
    max_fix_rounds?: number;
  }): Promise<Settings> {
    await pool.query(
      `update settings set auto_fix = coalesce($1, auto_fix),
                           max_fix_rounds = coalesce($2, max_fix_rounds),
                           updated_at = now()`,
      [change.auto_fix ?? null, change.max_fix_rounds ?? null],
    );
    await event(null, "fix_settings", change);
    return settings();
  }

  async function list(limit: number, status?: Status) {
    const { rows } = await pool.query(
      `select key, kind, source, status, title, harness, model, attempts, claimed_by,
              result_url, error, created_at, updated_at
         from jobs
        where $2::text is null or status = $2
        order by created_at desc limit $1`,
      [limit, status ?? null],
    );
    return rows;
  }

  async function get(key: string) {
    const { rows } = await pool.query<Job>(
      "select * from jobs where key = $1",
      [key],
    );
    const job = rows[0];
    if (!job) return undefined;
    const events = await pool.query(
      "select kind, actor, body, at from events where job_key = $1 order by id desc limit 50",
      [key],
    );
    // A change result holds every changed file. Show the list, not the contents.
    const result = job.result as {
      files?: { path: string; status: string }[];
    } | null;
    const summary = result?.files
      ? {
          ...result,
          files: result.files.map(({ path, status }) => ({ path, status })),
        }
      : result;
    return { ...job, result: summary, events: events.rows.reverse() };
  }

  /** Queues a failed or cancelled job again, with fresh attempts. */
  async function retry(key: string): Promise<boolean> {
    const { rowCount } = await pool.query(
      `update jobs set status = 'queued', attempts = 0, claimed_by = null, lease_until = null,
              started_at = null, finished_at = null, result = null, result_url = null, error = null
        where key = $1 and status in ('failed', 'cancelled')`,
      [key],
    );
    if (rowCount) await event(key, "retry_queued", { by: "mcp" });
    return rowCount === 1;
  }

  /** Cancels a queued or running job. The worker sees it when its next lease renewal fails. */
  async function cancel(key: string): Promise<boolean> {
    const { rowCount } = await pool.query(
      `update jobs set status = 'cancelled', finished_at = now(), lease_until = null,
              error = 'cancelled over MCP'
        where key = $1 and status in ('queued', 'running')`,
      [key],
    );
    if (rowCount) await event(key, "cancelled", { by: "mcp" });
    return rowCount === 1;
  }

  return {
    enqueue,
    cancelStaleReviews,
    cancelStaleFixes,
    exists,
    fixCounts,
    latestReview,
    takeFinished,
    markDone,
    markFailed,
    failStuckPublishing,
    settings,
    setPaused,
    setFixSettings,
    list,
    get,
    retry,
    cancel,
  };
}

export type Jobs = ReturnType<typeof createJobs>;
