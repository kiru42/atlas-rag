# ADR 0003 — Tenant isolation and document ACLs enforced by PostgreSQL row-level security

- Status: accepted
- Date: 2026-12-18

## Context

The single worst failure of an enterprise RAG system is answering with a document the user may not read. Filtering in application code works until one query forgets the filter. Atlas is multi-tenant (Contoso and Fabrikam share a database) and documents carry ACLs inherited from their source systems.

## Decision

Three database roles:

| Role | Used by | Can |
|---|---|---|
| owner | migrations only | DDL |
| `atlas_app` (`atlas_app_role`) | web | read knowledge, write conversations/feedback, enqueue jobs, edit ACLs; **tenant + ACL policies apply** |
| `atlas_worker` (`atlas_worker_role`) | worker | write the index; **tenant policies apply**, ACL policies do not (it must index everything of its tenant) |

Per request, `withTenant()` (`src/lib/db/tenant.ts`) opens a transaction and sets **transaction-local** settings: `app.current_org_id`, `app.current_user_id`, `app.principals` (user id, groups, `org:<id>`), and `app.acl_bypass` (admin screens only, never chat). Policies (`db/migrations/0004_row_level_security.sql`):

- `tenant_isolation` on every tenant table: `organization_id = app_current_org()`; with no setting, **zero rows** (fail closed).
- `document_acl` (RESTRICTIVE) on documents, chunks and embeddings: an `EXISTS` on `document_permissions` intersecting the caller's principals.
- `owner_only` (RESTRICTIVE) on conversations, messages, citations, feedback.
- Audit logs are insert-only for runtime roles.

Retrieval SQL **also** filters explicitly (tenant, ACL, current version) — defence in depth and better plans; RLS is the backstop. The explicit tenant predicate (`d.organization_id` / `c.organization_id` in `src/lib/retrieval/sql.ts`) is required because principal names are not unique across tenants (`group:engineering` exists in both Contoso and Fabrikam): the ACL `EXISTS` alone is not a tenant boundary.

## Consequences

- A forgotten `WHERE` cannot leak data; integration tests run raw SQL as the runtime roles to prove it (`tests/integration/security.test.ts`). The same file proves the converse: with RLS out of the picture (owner role), the explicit retrieval filter alone returns no other-tenant document.
- Permissions are joined at query time, never baked into vectors: a revocation applies on the next query without re-embedding.
- Transaction-local settings are mandatory with connection pooling (session-level `SET` would leak a tenant to the next request on the same connection).
- RLS adds planning cost; the ACL `EXISTS` is indexed (`document_permissions (organization_id, principal, document_id)`). Measure with `EXPLAIN (ANALYZE)` on your data before tuning.
- Admin screens bypass ACLs *inside* the tenant only; chat never does — an admin does not get answers from documents they cannot read.
