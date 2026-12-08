// Every environment variable the factory reads, checked with Zod.
// Code should call these readers instead of reading process.env directly.

import { z } from "zod";

function read<T extends z.ZodType>(schema: T, help: string): z.infer<T> {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // Names only. Never print the values.
    const names = parsed.error.issues
      .map((issue) => issue.path.join("."))
      .join(", ");
    throw new Error(
      `Missing or invalid environment variables: ${names}. ${help}`,
    );
  }
  return parsed.data;
}

const postgresUrl = z.string().startsWith("postgres");

const migrateSchema = z.object({
  // Direct (unpooled) connection, written to .env.local by `neon link`.
  // Migrations use it because they run DDL in a transaction.
  DATABASE_URL_UNPOOLED: postgresUrl,
});

export type MigrateEnv = z.infer<typeof migrateSchema>;

/** Settings for scripts/migrate.ts. */
export function migrateEnv(): MigrateEnv {
  return read(migrateSchema, "Run `neon env pull`.");
}

const harness = z.enum(["pi", "claude", "codex"]);
const optional = z.string().trim().min(1).optional();

const functionSchema = z.object({
  // Neon sets this for a deployed Function. `neon dev` reads it from .env.local.
  DATABASE_URL: postgresUrl,
  // The repository the factory works on, as owner/name.
  GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name"),
  // The tony-factory-bot classic token (public_repo scope). Only the Function has it.
  GITHUB_TOKEN: z.string().min(20),
  // MCP clients send this as `Authorization: Bearer <token>`.
  FACTORY_TOKEN: z.string().min(32),
  // Which agent and model each job kind uses. No model means the harness's default.
  BUILDER_HARNESS: harness.default("pi"),
  BUILDER_MODEL: optional,
  REVIEWER_HARNESS: harness.default("pi"),
  REVIEWER_MODEL: optional,
  // At most this many jobs wait in the queue, so a flood of issues can't pile up.
  MAX_QUEUED: z.coerce.number().int().min(1).max(100).default(20),
});

export type FunctionEnv = z.infer<typeof functionSchema>;

/** Settings for the factory Function. */
export function functionEnv(): FunctionEnv {
  return read(functionSchema, "Check neon.ts and .env.local.");
}

const workerSchema = z.object({
  // The factory_worker login. It can only call the worker functions and read jobs_dashboard.
  FACTORY_DATABASE_URL: postgresUrl,
  // The Function, called after a job finishes so results publish in seconds.
  FACTORY_FUNCTION_URL: z.url(),
  // The public repository to clone. The worker has no GitHub token.
  FACTORY_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name"),
  // AI Gateway, for the agents.
  NEON_AI_GATEWAY_BASE_URL: z.url(),
  NEON_AI_GATEWAY_TOKEN: z.string().min(20),
  // The model when a job doesn't set one.
  AGENT_MODEL: z.string().trim().min(1).default("claude-sonnet-5-5"),
  WORKER_ID: z.string().trim().min(1).optional(),
  MAX_JOBS: z.coerce.number().int().min(1).max(10).default(3),
  JOBS_DIR: z.string().trim().min(1).optional(),
  REX_SESSION: z.string().trim().min(1).default("factory"),
  PI_BIN: z.string().trim().min(1).default("pi"),
  // Laptop only: a private npm registry address to switch back to registry.npmjs.org in lockfiles.
  LOCKFILE_REGISTRY_REWRITE: z.url().optional(),
});

export type WorkerEnv = z.infer<typeof workerSchema>;

/** Settings for the worker, read from ~/.factory/worker.env. */
export function workerEnv(): WorkerEnv {
  return read(workerSchema, "Check ~/.factory/worker.env.");
}
