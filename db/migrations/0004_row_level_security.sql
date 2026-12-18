-- 0004 — Grants and Row-Level Security.
--
-- Two independent layers:
--
--  1. Tenant isolation (PERMISSIVE policy, both roles):
--       organization_id = app_current_org()
--
--  2. Document ACL / security trimming (RESTRICTIVE policy, web role only):
--       the caller must hold one of the document's principals, unless an
--       admin screen explicitly enabled app.acl_bypass.
--
-- Restrictive policies are AND-ed with permissive ones, so (2) can only ever
-- remove rows that (1) allowed. Retrieval code ALSO filters explicitly
-- (src/lib/retrieval/sql.ts): RLS is the safety net, not the only control.
--
-- The table owner (migrations) bypasses RLS; it is never used at runtime.

-- ─── Grants (least privilege) ───────────────────────────────────────────────

GRANT USAGE ON SCHEMA public TO atlas_app_role, atlas_worker_role;

-- Web app: reads knowledge, manages conversations, enqueues work, edits ACLs.
GRANT SELECT ON organizations, users, organization_members, embedding_models TO atlas_app_role;
GRANT SELECT, INSERT, UPDATE ON source_connections, data_sources TO atlas_app_role;
GRANT SELECT, INSERT, UPDATE ON documents TO atlas_app_role;
GRANT SELECT ON document_versions, document_chunks, embeddings, synchronization_cursors TO atlas_app_role;
GRANT SELECT, INSERT, DELETE ON document_permissions TO atlas_app_role;
GRANT SELECT, INSERT, UPDATE ON ingestion_jobs TO atlas_app_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON conversations, messages, message_citations, feedback TO atlas_app_role;
GRANT SELECT, INSERT, UPDATE ON evaluation_runs TO atlas_app_role;
GRANT SELECT, INSERT ON audit_logs TO atlas_app_role;

-- Worker: writes the index, runs retention. Never reads conversations content
-- except to purge them.
GRANT SELECT ON organizations, users, organization_members TO atlas_worker_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  source_connections, data_sources, documents, document_versions, document_permissions,
  document_chunks, embeddings, ingestion_jobs, synchronization_cursors,
  conversations, messages, message_citations, feedback, evaluation_runs
  TO atlas_worker_role;
GRANT SELECT, INSERT, UPDATE ON embedding_models TO atlas_worker_role;
GRANT SELECT, INSERT ON audit_logs TO atlas_worker_role;

-- ─── Tenant isolation ───────────────────────────────────────────────────────

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organization_members', 'source_connections', 'data_sources', 'documents',
    'document_versions', 'document_permissions', 'document_chunks', 'embeddings',
    'ingestion_jobs', 'synchronization_cursors', 'conversations', 'messages',
    'message_citations', 'feedback', 'evaluation_runs', 'audit_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I TO atlas_app_role, atlas_worker_role
         USING (organization_id = app_current_org())
         WITH CHECK (organization_id = app_current_org())', t);
  END LOOP;
END
$$;

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations TO atlas_app_role, atlas_worker_role
  USING (id = app_current_org());

-- A user row is visible only to members of the same (current) organization.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY same_tenant_users ON users TO atlas_app_role, atlas_worker_role
  USING (EXISTS (
    SELECT 1 FROM organization_members m
    WHERE m.user_id = users.id AND m.organization_id = app_current_org()
  ));

-- ─── Document ACL (security trimming) ───────────────────────────────────────

CREATE OR REPLACE FUNCTION app_can_read_document(doc_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_acl_bypass() OR EXISTS (
    SELECT 1 FROM document_permissions p
    WHERE p.document_id = doc_id
      AND p.organization_id = app_current_org()
      AND p.principal = ANY (app_current_principals())
  )
$$;

CREATE POLICY acl_read ON documents AS RESTRICTIVE TO atlas_app_role
  USING (app_can_read_document(id)) WITH CHECK (app_acl_bypass());
CREATE POLICY acl_read ON document_versions AS RESTRICTIVE TO atlas_app_role
  USING (app_can_read_document(document_id));
CREATE POLICY acl_read ON document_chunks AS RESTRICTIVE TO atlas_app_role
  USING (app_can_read_document(document_id));
CREATE POLICY acl_read ON embeddings AS RESTRICTIVE TO atlas_app_role
  USING (app_can_read_document(document_id));
-- Editing ACLs is an admin-screen operation.
CREATE POLICY acl_manage ON document_permissions AS RESTRICTIVE TO atlas_app_role
  USING (true) WITH CHECK (app_acl_bypass());

-- Conversations are private to their author, except on admin screens
-- (evaluation dashboard), where only aggregated metrics are displayed.
CREATE POLICY owner_only ON conversations AS RESTRICTIVE TO atlas_app_role
  USING (app_acl_bypass() OR user_id = app_current_user())
  WITH CHECK (user_id = app_current_user());
CREATE POLICY owner_only ON messages AS RESTRICTIVE TO atlas_app_role
  USING (app_acl_bypass() OR EXISTS (
    SELECT 1 FROM conversations c WHERE c.id = conversation_id AND c.user_id = app_current_user()
  ));
CREATE POLICY owner_only ON message_citations AS RESTRICTIVE TO atlas_app_role
  USING (app_acl_bypass() OR EXISTS (
    SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE m.id = message_id AND c.user_id = app_current_user()
  ));
CREATE POLICY owner_only ON feedback AS RESTRICTIVE TO atlas_app_role
  USING (app_acl_bypass() OR user_id = app_current_user())
  WITH CHECK (user_id = app_current_user());
