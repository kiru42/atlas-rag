/**
 * Tenant-scoped database access.
 *
 * Every query runs inside a transaction that first sets transaction-local
 * settings read by the RLS policies (db/migrations/0004):
 *
 *   app.current_org_id   tenant boundary (always required)
 *   app.current_user_id  conversation ownership
 *   app.principals       user:<id>, group:<name>, org:<id> → document ACLs
 *   app.acl_bypass       admin screens only, set after an explicit role check
 *
 * `set_config(..., true)` scopes values to the transaction, so a pooled
 * connection can never leak one tenant's context into the next request.
 */
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { getPool, type DbRole } from "./pool";
import * as schema from "./schema";

export interface TenantContext {
  organizationId: string;
  userId: string | null;
  principals: string[];
  /** Only for admin screens; never for chat or retrieval. */
  aclBypass?: boolean;
}

export interface Tx {
  /** Typed query builder for CRUD. */
  db: NodePgDatabase<typeof schema>;
  /** Raw client for vector / full-text SQL. */
  client: pg.PoolClient;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRINCIPAL = /^(user|group|org):[A-Za-z0-9._@-]+$/;

export function assertContext(ctx: TenantContext): void {
  if (!UUID.test(ctx.organizationId)) throw new Error("invalid organization id");
  if (ctx.userId !== null && !UUID.test(ctx.userId)) throw new Error("invalid user id");
  for (const p of ctx.principals) if (!PRINCIPAL.test(p)) throw new Error(`invalid principal: ${p}`);
}

export async function withTenant<T>(role: DbRole, ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  assertContext(ctx);
  const client = await getPool(role).connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('app.current_org_id', $1, true),
              set_config('app.current_user_id', $2, true),
              set_config('app.principals', $3, true),
              set_config('app.acl_bypass', $4, true)`,
      [ctx.organizationId, ctx.userId ?? "", ctx.principals.join(","), ctx.aclBypass ? "on" : "off"],
    );
    const result = await fn({ db: drizzle(client, { schema }), client });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Worker context: tenant only, no user, writes the index. */
export function workerContext(organizationId: string): TenantContext {
  return { organizationId, userId: null, principals: [] };
}
