// Every environment variable the factory reads, checked with Zod.
// Code should call these readers instead of reading process.env directly.
// More readers (Function, worker) are added as those parts are built.

import { z } from "zod";

const migrateSchema = z.object({
  // Direct (unpooled) connection, written to .env.local by `neon link`.
  // Migrations use it because they run DDL in a transaction.
  DATABASE_URL_UNPOOLED: z.string().startsWith("postgres"),
});

export type MigrateEnv = z.infer<typeof migrateSchema>;

/** Settings for scripts/migrate.ts. Never log the values. */
export function migrateEnv(): MigrateEnv {
  const parsed = migrateSchema.safeParse(process.env);
  if (!parsed.success) {
    const names = parsed.error.issues
      .map((issue) => issue.path.join("."))
      .join(", ");
    throw new Error(
      `Missing or invalid environment variables: ${names}. Run \`neon env pull\`.`,
    );
  }
  return parsed.data;
}
