// MCP tools for people driving the factory from an agent such as Pi or Cursor.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { Factory } from "./factory.ts";
import type { Jobs } from "./jobs.ts";

const json = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
});

const fail = (message: string) => ({
  ...json({ error: message }),
  isError: true,
});

const keyField = z
  .string()
  .trim()
  .min(1)
  .describe(
    "For example issue:12, review:4@abc1234, fix:4@abc1234, or task:1a2b3c4d.",
  );

export function createServer(factory: Factory, jobs: Jobs): McpServer {
  const mcp = new McpServer({
    name: "neon-mac-mini-factory",
    version: "0.1.0",
  });

  mcp.registerTool(
    "list_jobs",
    {
      description:
        "List the factory's most recent jobs, newest first, with the factory settings (paused, limits). Jobs are changes (from issues or start_task), pull request reviews, and fixes of factory pull requests (keys starting with fix:).",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20),
        status: z
          .enum([
            "queued",
            "running",
            "finished",
            "publishing",
            "done",
            "failed",
            "cancelled",
          ])
          .optional(),
      }),
    },
    async ({ limit, status }) =>
      json({
        settings: await jobs.settings(),
        jobs: await jobs.list(limit, status),
      }),
  );

  mcp.registerTool(
    "get_job",
    {
      description:
        "Get one job by key: its prompt, result, error, log tail, and event history.",
      inputSchema: z.object({ key: keyField }),
    },
    async ({ key }) => {
      const job = await jobs.get(key);
      return job ? json(job) : fail(`No job ${key}.`);
    },
  );

  mcp.registerTool(
    "start_task",
    {
      description:
        "Queue a coding agent on a request. It works on the Mac mini, and the factory opens a pull request for review.",
      inputSchema: z.object({
        request: z
          .string()
          .trim()
          .min(1)
          .max(20_000)
          .describe("What to change. The first line becomes the job title."),
      }),
    },
    async ({ request }) => {
      const { key, outcome } = await factory.startTask(request);
      if (outcome === "full")
        return fail("The queue is full. Try again when some jobs finish.");
      return json({ key, status: "queued", note: "Use get_job to follow it." });
    },
  );

  mcp.registerTool(
    "retry_job",
    {
      description:
        "Queue a failed or cancelled job again, with fresh attempts.",
      inputSchema: z.object({ key: keyField }),
    },
    async ({ key }) =>
      (await jobs.retry(key))
        ? json({ key, status: "queued" })
        : fail(`${key} isn't failed or cancelled.`),
  );

  mcp.registerTool(
    "cancel_job",
    {
      description:
        "Cancel a queued or running job. A running agent stops within about 30 seconds.",
      inputSchema: z.object({ key: keyField }),
    },
    async ({ key }) =>
      (await jobs.cancel(key))
        ? json({ key, status: "cancelled" })
        : fail(`${key} isn't queued or running.`),
  );

  mcp.registerTool(
    "set_paused",
    {
      description:
        "The kill switch. paused: true stops the Mac mini from starting new jobs. Running jobs finish, and finished ones are still published.",
      inputSchema: z.object({ paused: z.boolean() }),
    },
    async ({ paused }) => json(await jobs.setPaused(paused)),
  );

  mcp.registerTool(
    "set_fix_settings",
    {
      description:
        "Automatic review fixes. When a review of a factory pull request has a blocking finding, the factory commits a fix to the same pull request, up to max_fix_rounds times. auto_fix: false turns that off. A /factory fix comment always runs one more fix.",
      inputSchema: z.object({
        auto_fix: z.boolean().optional(),
        max_fix_rounds: z.number().int().min(0).max(5).optional(),
      }),
    },
    async (change) => json(await jobs.setFixSettings(change)),
  );

  return mcp;
}
