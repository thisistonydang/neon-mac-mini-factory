// A live list of jobs, read from jobs_dashboard every 5 seconds.
//
//   npm run dashboard

import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "dotenv";
import pg from "pg";

import { workerEnv } from "../env.ts";
import { verifyFullSsl } from "../lib/pg-url.ts";

config({ path: join(homedir(), ".factory", "worker.env"), quiet: true });
const env = workerEnv();
const client = new pg.Client({
  connectionString: verifyFullSsl(env.FACTORY_DATABASE_URL),
});

type Row = {
  key: string;
  status: string;
  attempts: number;
  updated_at: Date;
  result_url: string | null;
  error: string | null;
};

const ago = (date: Date) => {
  const s = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  return s < 60
    ? `${s}s`
    : s < 3600
      ? `${Math.round(s / 60)}m`
      : s < 86400
        ? `${Math.round(s / 3600)}h`
        : `${Math.round(s / 86400)}d`;
};
const fit = (text: string, width: number) =>
  text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);

async function draw(): Promise<void> {
  const { rows } = await client.query<Row>(
    "select key, status, attempts, updated_at, result_url, error from jobs_dashboard order by updated_at desc limit 30",
  );
  const width = process.stdout.columns ?? 100;
  const lines = [
    `factory jobs  ${new Date().toLocaleTimeString()}`,
    "",
    `${fit("job", 22)} ${fit("status", 11)} ${fit("try", 4)} ${fit("age", 5)} details`,
    ...rows.map(
      (row) =>
        `${fit(row.key, 22)} ${fit(row.status, 11)} ${fit(String(row.attempts), 4)} ${fit(ago(row.updated_at), 5)} ` +
        fit(
          (row.result_url ?? row.error ?? "").replace(/\s+/g, " "),
          Math.max(10, width - 46),
        ),
    ),
  ];
  if (rows.length === 0) lines.push("(no jobs yet)");
  process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
}

await client.connect();
for (;;) {
  await draw().catch((error) =>
    process.stdout.write(`\ndashboard error: ${error.message}\n`),
  );
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}
