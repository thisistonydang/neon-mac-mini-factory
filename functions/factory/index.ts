// The factory's manager: a Neon Function. It's the trusted side. It holds the
// GitHub token, decides what becomes a job, checks results, and publishes them.
// The agents run on the Mac mini, which never sees the GitHub token.

import { createMcpHandler } from "@modelcontextprotocol/server";
import { attachDatabasePool } from "@neon/functions";
import { parseTriggerDelivery } from "@neon/functions/triggers";
import { timingSafeEqual } from "node:crypto";
import { Pool } from "pg";

import { functionEnv } from "../../env.ts";
import { verifyFullSsl } from "../../lib/pg-url.ts";
import { createFactory } from "./factory.ts";
import { createGithub } from "./github.ts";
import { createJobs } from "./jobs.ts";
import { createServer } from "./mcp.ts";

const env = functionEnv();

const pool = new Pool({
  connectionString: verifyFullSsl(env.DATABASE_URL),
  max: 5,
});
attachDatabasePool(pool);

const jobs = createJobs(pool, env.MAX_QUEUED);
const github = createGithub(env.GITHUB_REPO, env.GITHUB_TOKEN);
const factory = createFactory(env, github, jobs);

const mcp = createMcpHandler(() => createServer(factory, jobs), {
  onerror: (error) => console.error("[mcp]", error),
});

const expected = Buffer.from(`Bearer ${env.FACTORY_TOKEN}`);

function authorized(request: Request): boolean {
  const presented = Buffer.from(request.headers.get("authorization") ?? "");
  return (
    presented.length === expected.length && timingSafeEqual(presented, expected)
  );
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    // The schedule trigger, every minute. The trigger format is checked, but it
    // isn't signed, so treat this as public: a tick only does safe, repeatable work.
    if (pathname === "/tick" && request.method === "POST") {
      const delivery = await parseTriggerDelivery(request);
      if (!delivery.ok)
        return Response.json({ error: delivery.error }, { status: 400 });
      return Response.json(await factory.tick());
    }

    // The worker calls this right after finishing a job, so results show up in
    // seconds instead of at the next tick. Public for the same reason as /tick.
    if (pathname === "/publish" && request.method === "POST") {
      return Response.json(await factory.publishFinished());
    }

    if (pathname === "/mcp") {
      if (!authorized(request))
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      return mcp.fetch(request);
    }

    if (pathname === "/" && request.method === "GET") {
      return new Response(
        "neon-mac-mini-factory. POST /tick runs a pass, POST /publish publishes finished jobs, /mcp is the MCP server.\n",
      );
    }

    return new Response("Not found\n", { status: 404 });
  },
};
