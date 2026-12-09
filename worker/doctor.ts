// The connection checks for mac/doctor.sh: worker.env, the database login, AI Gateway,
// and the Function. Prints one line per check and exits 1 if any check failed.
// It never prints a secret.

import { stat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "dotenv";
import pg from "pg";

import { workerEnv } from "../env.ts";
import { verifyFullSsl } from "../lib/pg-url.ts";

const file = join(homedir(), ".factory", "worker.env");
let failed = 0;
const ok = (message: string) => console.log(`  ok    ${message}`);
const warn = (message: string) => console.log(`  warn  ${message}`);
const bad = (message: string) => {
  failed++;
  console.log(`  FAIL  ${message}`);
};
const why = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    // Errors can quote a URL. Keep the host, drop anything that could be a secret.
    .replace(/postgres(ql)?:\/\/\S+/g, "postgres://…");

async function main() {
  try {
    const info = await stat(file);
    if ((info.mode & 0o077) === 0) ok("worker.env is readable only by you");
    else bad(`worker.env can be read by others. Run: chmod 600 ${file}`);
  } catch {
    bad(`no ${file}. On your laptop, run mac/send-secrets.sh`);
    return;
  }

  config({ path: file, quiet: true });
  let env: ReturnType<typeof workerEnv>;
  try {
    env = workerEnv();
    ok("worker.env has every setting");
  } catch (error) {
    bad(`worker.env: ${why(error)}`);
    return;
  }

  // send-secrets.sh writes the credential's expiry in a comment.
  const expires = /expires (\S+)/.exec(await readFile(file, "utf8"))?.[1];
  if (expires && !Number.isNaN(Date.parse(expires))) {
    const days = Math.floor((Date.parse(expires) - Date.now()) / 86_400_000);
    if (days < 0) bad(`the AI Gateway credential expired on ${expires}`);
    else if (days < 7)
      warn(`the AI Gateway credential expires in ${days} days`);
    else ok(`the AI Gateway credential expires in ${days} days`);
  }

  const client = new pg.Client({
    connectionString: verifyFullSsl(env.FACTORY_DATABASE_URL),
    connectionTimeoutMillis: 15_000,
  });
  try {
    await client.connect();
    const { rows } = await client.query<{ queued: number; running: number }>(
      `select count(*) filter (where status = 'queued')::int as queued,
              count(*) filter (where status = 'running')::int as running
         from jobs_dashboard`,
    );
    ok(
      `database login works (${rows[0]?.queued ?? 0} queued, ${rows[0]?.running ?? 0} running)`,
    );
  } catch (error) {
    bad(`database: ${why(error)}`);
  } finally {
    await client.end().catch(() => undefined);
  }

  try {
    // Lists models. It doesn't run one, so it costs nothing.
    const response = await fetch(
      `${env.NEON_AI_GATEWAY_BASE_URL.replace(/\/$/, "")}/v1/models`,
      {
        headers: { authorization: `Bearer ${env.NEON_AI_GATEWAY_TOKEN}` },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (response.ok) ok("AI Gateway accepts the credential");
    else bad(`AI Gateway answered ${response.status}`);
  } catch (error) {
    bad(`AI Gateway: ${why(error)}`);
  }

  try {
    const response = await fetch(env.FACTORY_FUNCTION_URL, {
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (response.ok && text.includes("neon-mac-mini-factory"))
      ok("the Function answers");
    else bad(`the Function answered ${response.status}`);
  } catch (error) {
    bad(`the Function: ${why(error)}`);
  }
}

await main();
process.exit(failed ? 1 : 0);
