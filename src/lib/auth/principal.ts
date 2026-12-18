/**
 * The authenticated caller, as seen by data-access code.
 *
 * Principals are the strings matched against document_permissions:
 *   user:<uuid>   the user
 *   org:<uuid>    everyone in the organization
 *   group:<name>  identity-provider groups (Entra group object ids in Azure)
 * Membership (role + groups) is re-read from the database on every request,
 * so removing a user from a group takes effect immediately, not at token expiry.
 */
import type { TenantContext } from "@/lib/db/tenant";

export type Role = "admin" | "member" | "viewer";

export interface Principal {
  userId: string;
  email: string;
  displayName: string;
  organizationId: string;
  organizationSlug: string;
  organizationName: string;
  role: Role;
  groups: string[];
  principals: string[];
}

export function principalsFor(userId: string, organizationId: string, groups: string[]): string[] {
  return [`user:${userId}`, `org:${organizationId}`, ...groups.map((g) => `group:${g}`)];
}

/**
 * Tenant context for a request. `adminScreen` lifts the document ACL for
 * administration pages only — and only for admins. Chat and retrieval never
 * pass it, so admins get security-trimmed answers like everyone else.
 */
export function tenantContextFor(p: Principal, opts: { adminScreen?: boolean } = {}): TenantContext {
  if (opts.adminScreen && p.role !== "admin") throw new Error("admin role required");
  return { organizationId: p.organizationId, userId: p.userId, principals: p.principals, aclBypass: opts.adminScreen === true };
}
