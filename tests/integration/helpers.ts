import pg from "pg";
import { principalsFor, type Principal } from "@/lib/auth/principal";
import { getPool } from "@/lib/db/pool";

/** Owner (superuser locally) — only for test setup/inspection, never for assertions about access. */
export async function ownerQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

export async function principal(email: string): Promise<Principal> {
  const r = await getPool("app").query("SELECT * FROM app_resolve_login($1, NULL)", [email]);
  const row = r.rows[0];
  if (!row) throw new Error(`unknown ${email}`);
  return {
    userId: row.user_id,
    email,
    displayName: row.display_name,
    organizationId: row.organization_id,
    organizationSlug: row.organization_slug,
    organizationName: row.organization_name,
    role: row.role,
    groups: row.groups,
    principals: principalsFor(row.user_id, row.organization_id, row.groups),
  };
}

export async function documentIdByTitle(title: string): Promise<string> {
  const rows = await ownerQuery<{ id: string }>("SELECT id FROM documents WHERE title = $1", [title]);
  if (!rows[0]) throw new Error(`no document "${title}"`);
  return rows[0].id;
}
