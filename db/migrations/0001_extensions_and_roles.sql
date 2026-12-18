-- 0001 — Extensions, roles and session helpers.
--
-- On Azure Database for PostgreSQL Flexible Server, `vector` must first be
-- allow-listed through the `azure.extensions` server parameter (Terraform does
-- this in infra/terraform/postgres.tf). Locally the pgvector image ships it.

CREATE EXTENSION IF NOT EXISTS vector;

-- Group roles. Login identities (local passwords or Entra managed identities in
-- Azure) are made members of these roles; grants are only ever given to groups.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'atlas_app_role') THEN
    CREATE ROLE atlas_app_role NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'atlas_worker_role') THEN
    CREATE ROLE atlas_worker_role NOLOGIN;
  END IF;
END
$$;

-- Request-scoped context is passed to PostgreSQL with
--   SELECT set_config('app.current_org_id', $1, true)  -- true = transaction-local
-- by src/lib/db/tenant.ts. These helpers read it back for RLS policies.
-- They return NULL when unset, and `organization_id = NULL` is never true:
-- a query that forgot to set the tenant sees zero rows (fail closed).

CREATE OR REPLACE FUNCTION app_current_org() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.current_org_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_current_user() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.current_user_id', true), '')::uuid
$$;

-- Principals of the caller, e.g. {user:<uuid>,group:engineering,org:<uuid>}.
CREATE OR REPLACE FUNCTION app_current_principals() RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_to_array(nullif(current_setting('app.principals', true), ''), ','), '{}')
$$;

-- Set only by application code after verifying the caller is an org admin and
-- is using an administration screen (never for chat/retrieval).
CREATE OR REPLACE FUNCTION app_acl_bypass() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.acl_bypass', true), 'off') = 'on'
$$;

-- Generic updated_at trigger.
CREATE OR REPLACE FUNCTION app_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
