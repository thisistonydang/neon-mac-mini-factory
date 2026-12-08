// Applies migrations/*.sql in name order, each in its own transaction,
// and records them in schema_migrations so each runs once.
//
//   npm run migrate              apply pending migrations
//   npm run migrate -- --status  list applied and pending migrations

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { config as loadEnv } from "dotenv";

import { migrateEnv } from "../env.ts";
import { verifyFullSsl } from "../lib/pg-url.ts";

loadEnv({ path: ".env.local", quiet: true });

const dir = join(import.meta.dirname, "..", "migrations");
const statusOnly = process.argv.includes("--status");

const client = new pg.Client({
  connectionString: verifyFullSsl(migrateEnv().DATABASE_URL_UNPOOLED),
});
await client.connect();

try {
  await client.query(`
    create table if not exists schema_migrations (
      name       text primary key,
      applied_at timestamptz not null default now()
    )`);

  const applied = new Set(
    (
      await client.query<{ name: string }>("select name from schema_migrations")
    ).rows.map((r) => r.name),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();

  for (const file of files) {
    if (applied.has(file)) {
      if (statusOnly) console.log(`applied  ${file}`);
      continue;
    }
    if (statusOnly) {
      console.log(`pending  ${file}`);
      continue;
    }
    const sql = await readFile(join(dir, file), "utf8");
    await client.query("begin");
    try {
      await client.query(sql);
      await client.query("insert into schema_migrations (name) values ($1)", [
        file,
      ]);
      await client.query("commit");
      console.log(`applied  ${file}`);
    } catch (error) {
      await client.query("rollback");
      throw new Error(`${file} failed: ${(error as Error).message}`);
    }
  }
} finally {
  await client.end();
}
