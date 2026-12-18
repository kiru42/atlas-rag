-- LOCAL DEVELOPMENT ONLY. Executed once by the official postgres image on an
-- empty data directory. In Azure, login roles are mapped to Microsoft Entra
-- managed identities instead (see infra/terraform/README.md) and no password
-- ever exists.
--
-- Three roles, three privilege levels:
--   atlas_owner   (POSTGRES_USER) owns the schema and runs migrations.
--   atlas_app     the Next.js web app. Subject to tenant RLS + document ACL RLS.
--   atlas_worker  the ingestion worker. Subject to tenant RLS only.

CREATE ROLE atlas_app_role NOLOGIN;
CREATE ROLE atlas_worker_role NOLOGIN;

CREATE ROLE atlas_app LOGIN PASSWORD 'atlas_app_local' IN ROLE atlas_app_role;
CREATE ROLE atlas_worker LOGIN PASSWORD 'atlas_worker_local' IN ROLE atlas_worker_role;

-- Separate database used by the integration test-suite (recreated by tests).
CREATE DATABASE atlas_test OWNER atlas_owner;
