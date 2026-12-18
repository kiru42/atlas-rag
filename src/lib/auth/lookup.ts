/**
 * Resolves a seeded/known user by e-mail, outside of an HTTP request (CLI,
 * evaluation scripts, tests). Uses the same SECURITY DEFINER lookup as the
 * sign-in flow; never trusts caller-provided roles or groups.
 */
import { getPool } from "@/lib/db/pool";
import { principalsFor, type Principal } from "./principal";

export async function principalForEmail(email: string): Promise<Principal> {
  const r = await getPool("app").query<{
    user_id: string;
    display_name: string;
    organization_id: string;
    organization_slug: string;
    organization_name: string;
    role: Principal["role"];
    groups: string[];
  }>("SELECT * FROM app_resolve_login($1, NULL)", [email]);
  const row = r.rows[0];
  if (!row) throw new Error(`unknown user ${email}`);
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
