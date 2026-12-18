import path from "node:path";
import { getTableColumns, getTableName } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrate";
import { ownerQuery } from "./helpers";

describe("migrations", () => {
  it("creates every table of the data model", async () => {
    const rows = await ownerQuery<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const names = rows.map((r) => r.table_name);
    for (const t of [
      "organizations",
      "users",
      "organization_members",
      "data_sources",
      "source_connections",
      "documents",
      "document_versions",
      "document_permissions",
      "document_chunks",
      "embeddings",
      "embedding_models",
      "ingestion_jobs",
      "synchronization_cursors",
      "conversations",
      "messages",
      "message_citations",
      "feedback",
      "evaluation_runs",
      "audit_logs",
    ])
      expect(names).toContain(t);
  });

  it("is idempotent: re-running applies nothing", async () => {
    const r = await runMigrations(process.env.MIGRATION_DATABASE_URL!, path.resolve("db/migrations"));
    expect(r.applied).toEqual([]);
    expect(r.skipped.length).toBeGreaterThanOrEqual(6);
  });

  it("enables RLS on every tenant table", async () => {
    const rows = await ownerQuery<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`,
    );
    expect(rows.map((r) => r.relname).sort()).toEqual(["embedding_models", "schema_migrations"]);
  });

  it("keeps the Drizzle mirror in sync with the migrated schema (no drift)", async () => {
    const cols = await ownerQuery<{ table_schema: string; table_name: string; column_name: string }>(
      "SELECT table_schema, table_name, column_name FROM information_schema.columns WHERE table_schema IN ('public', 'analytics')",
    );
    for (const table of (Object.values(schema) as unknown[]).filter((v): v is PgTable => v instanceof PgTable)) {
      const name = getTableName(table);
      const dbCols = cols
        .filter((c) => c.table_name === name && !c.table_name.startsWith("v_"))
        .map((c) => c.column_name)
        .sort();
      const drizzleCols = Object.values(getTableColumns(table))
        .map((c) => c.name)
        .sort();
      expect({ table: name, columns: drizzleCols }).toEqual({ table: name, columns: dbCols });
    }
  });

  it("installs pgvector", async () => {
    const [row] = await ownerQuery<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
    expect(row?.extversion).toMatch(/^0\.8\.|^1\./);
  });
});
