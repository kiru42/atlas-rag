/**
 * Request-time principal resolution for server components, server actions
 * and route handlers. Never trust role/groups from the cookie: reload them.
 */
import "server-only";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { withTenant } from "@/lib/db/tenant";
import { principalsFor, type Principal, type Role } from "./principal";

interface MembershipRow {
  role: Role;
  groups: string[];
  email: string;
  display_name: string;
  slug: string;
  name: string;
}

export async function getPrincipal(): Promise<Principal | null> {
  const session = (await auth()) as { uid?: string; orgId?: string } | null;
  if (!session?.uid || !session.orgId) return null;
  const { uid, orgId } = session;
  // Tenant context with no principals: enough to read our own membership row.
  const row = await withTenant("app", { organizationId: orgId, userId: uid, principals: [] }, async ({ client }) => {
    const r = await client.query<MembershipRow>(
      `SELECT m.role, m.groups, u.email, u.display_name, o.slug, o.name
       FROM organization_members m JOIN users u ON u.id = m.user_id JOIN organizations o ON o.id = m.organization_id
       WHERE m.user_id = $1`,
      [uid],
    );
    return r.rows[0];
  });
  if (!row) return null; // membership revoked since the cookie was issued
  return {
    userId: uid,
    email: row.email,
    displayName: row.display_name,
    organizationId: orgId,
    organizationSlug: row.slug,
    organizationName: row.name,
    role: row.role,
    groups: row.groups,
    principals: principalsFor(uid, orgId, row.groups),
  };
}

export async function requirePrincipal(): Promise<Principal> {
  const p = await getPrincipal();
  if (!p) redirect("/login");
  return p;
}

export async function requireAdmin(): Promise<Principal> {
  const p = await requirePrincipal();
  // 404 rather than 403: non-admins do not learn that admin pages exist.
  // (forbidden() would need the experimental authInterrupts flag.)
  if (p.role !== "admin") notFound();
  return p;
}
