/**
 * Minimal forward-only SQL migrator.
 *
 * - Applies db/migrations/*.sql in lexical order, each in its own transaction.
 * - Records filename + sha256 in schema_migrations.
 * - Refuses to run if an applied migration file was edited afterwards
 *   (write a new migration instead).
 * - Takes an advisory lock so two deploys cannot migrate concurrently.
 *
 * Runs as the schema owner (MIGRATION_DATABASE_URL), never as a runtime role.
 * In Azure it runs as a Container Apps Job before the new revision rolls out.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ownerClient } from "@/lib/db/pool";

const LOCK_ID = 4_242_001;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(
  connectionString: string,
  dir = path.resolve(process.cwd(), "db/migrations"),
): Promise<MigrationResult> {
  const client = ownerClient(connectionString);
  await client.connect();
  const result: MigrationResult = { applied: [], skipped: [] };
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = new Map(
      (await client.query<{ filename: string; sha256: string }>("SELECT filename, sha256 FROM schema_migrations")).rows.map(
        (r) => [r.filename, r.sha256],
      ),
    );
    const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), "utf8");
      const sha = createHash("sha256").update(sql).digest("hex");
      const previous = applied.get(file);
      if (previous) {
        if (previous !== sha)
          throw new Error(`Migration ${file} was modified after being applied. Create a new migration instead.`);
        result.skipped.push(file);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)", [file, sha]);
        await client.query("COMMIT");
        result.applied.push(file);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, { cause: error });
      }
    }
    return result;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    await client.end();
  }
}

/** Drops every Atlas object. Local development and tests only. */
export async function resetDatabase(connectionString: string): Promise<void> {
  const client = ownerClient(connectionString);
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS analytics CASCADE;
      DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
  } finally {
    await client.end();
  }
}
