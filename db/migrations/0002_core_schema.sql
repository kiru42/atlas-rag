-- 0002 — Core relational model.
--
-- Conventions
--   * UUID primary keys (gen_random_uuid() is built into PostgreSQL 13+).
--   * Every tenant-owned row carries organization_id, even when it could be
--     derived through a join: RLS policies stay simple, indexable and cheap.
--   * Natural/idempotency keys are enforced with UNIQUE constraints, never in
--     application memory only.
--   * Free-form, source-specific attributes go to JSONB `metadata`; anything we
--     filter or join on gets a real column.

-- ─── Tenancy & identity ─────────────────────────────────────────────────────

CREATE TABLE organizations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,63}$'),
  name            text NOT NULL,
  data_region     text NOT NULL DEFAULT 'westeurope',
  -- Retention (days) applied by the worker's purge task to soft-deleted
  -- documents and old conversations. NULL = keep forever.
  retention_days  integer CHECK (retention_days IS NULL OR retention_days > 0),
  settings        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Users are global identities; membership in a tenant is a separate fact.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  display_name  text NOT NULL,
  -- Entra ID object id (`oid` claim). NULL for demo users.
  external_id   text UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organization_members (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  -- Group names mirrored from the identity provider (e.g. Entra groups).
  groups           text[] NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX organization_members_user_idx ON organization_members (user_id);

-- ─── Sources ────────────────────────────────────────────────────────────────

-- A connection is "how to reach a system" (endpoint + credential reference).
-- Secrets are NEVER stored here: secret_ref names a Key Vault secret (Azure) or
-- an environment variable (local).
CREATE TABLE source_connections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('filesystem', 'confluence', 'sharepoint', 'jira', 'snowflake', 'fx_rates')),
  name             text NOT NULL,
  base_url         text,
  auth_type        text NOT NULL CHECK (auth_type IN ('none', 'api_token', 'oauth_client_credentials', 'managed_identity', 'key_pair')),
  secret_ref       text,
  status           text NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'ok', 'error')),
  last_tested_at   timestamptz,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

-- A data source is "what to ingest" from a connection: a Confluence space, a
-- SharePoint drive, a folder... Uploads use a built-in `upload` source.
CREATE TABLE data_sources (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connection_id          uuid REFERENCES source_connections(id) ON DELETE RESTRICT,
  kind                   text NOT NULL CHECK (kind IN ('upload', 'filesystem', 'confluence', 'sharepoint', 'jira')),
  name                   text NOT NULL,
  -- Connector-specific selection: {"spaceKeys":["ENG"]}, {"driveId":"..."}, {"root":"seed/documents/contoso"}
  scope                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- {"include":["**/*.md"],"exclude":["drafts/**"],"chunking":"markdown"}
  ingestion_rules        jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Principals applied when the source cannot provide ACLs itself.
  default_principals     text[] NOT NULL DEFAULT '{}',
  sync_interval_minutes  integer CHECK (sync_interval_minutes IS NULL OR sync_interval_minutes >= 5),
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  last_synced_at         timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

-- ─── Documents ──────────────────────────────────────────────────────────────

CREATE TABLE documents (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  data_source_id      uuid NOT NULL REFERENCES data_sources(id) ON DELETE CASCADE,
  -- Stable identifier in the source system (Confluence page id, Graph item id,
  -- relative file path, upload slug). The upsert key for synchronization.
  source_item_id      text NOT NULL,
  title               text NOT NULL,
  source_url          text,
  mime_type           text NOT NULL,
  language            text,
  -- The only version visible to retrieval. Switched atomically by the worker
  -- once a new version is fully chunked AND embedded (see pipeline.ts).
  current_version_id  uuid,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'failed', 'deleted')),
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- Soft deletion: content is unretrievable immediately (chunks are removed),
  -- the row is hard-deleted by the purge task after purge_after.
  deleted_at          timestamptz,
  purge_after         timestamptz,
  UNIQUE (organization_id, data_source_id, source_item_id)
);
CREATE INDEX documents_org_status_idx ON documents (organization_id, status);
CREATE TRIGGER documents_touch BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION app_touch_updated_at();

CREATE TABLE document_versions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id        uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number     integer NOT NULL CHECK (version_number > 0),
  -- sha256 of the raw bytes (dedupes identical uploads before extraction)
  raw_sha256         text NOT NULL,
  -- sha256 of the normalized extracted text (dedupes "same content, new file")
  content_sha256     text,
  -- Version identifier reported by the source (Confluence version, ETag...).
  source_version     text,
  blob_uri           text NOT NULL,
  extracted_text     text,
  page_count         integer,
  chunking_strategy  text,
  chunking_config    jsonb,
  status             text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'superseded', 'failed')),
  error              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  indexed_at         timestamptz,
  UNIQUE (document_id, version_number)
);
CREATE INDEX document_versions_doc_raw_idx ON document_versions (document_id, raw_sha256);

ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES document_versions(id) ON DELETE SET NULL
  DEFERRABLE INITIALLY DEFERRED;

-- ACL entries are evaluated at query time. Nothing permission-related is baked
-- into chunks or vectors, so a revocation takes effect on the next query.
CREATE TABLE document_permissions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id      uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  principal        text NOT NULL CHECK (principal ~ '^(user|group|org):[A-Za-z0-9._@-]+$'),
  permission       text NOT NULL DEFAULT 'read' CHECK (permission IN ('read')),
  origin           text NOT NULL DEFAULT 'connector' CHECK (origin IN ('connector', 'manual', 'default')),
  synced_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, principal, permission)
);
CREATE INDEX document_permissions_principal_idx ON document_permissions (organization_id, principal, document_id);

-- Chunks belong to a version. Parent-child chunking stores parents (context,
-- not embedded) and children (embedded) in the same table.
CREATE TABLE document_chunks (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id          uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id  uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  chunk_index          integer NOT NULL,
  kind                 text NOT NULL DEFAULT 'leaf' CHECK (kind IN ('leaf', 'parent', 'child')),
  parent_chunk_id      uuid REFERENCES document_chunks(id) ON DELETE CASCADE,
  content              text NOT NULL,
  content_sha256       text NOT NULL,
  token_count          integer NOT NULL,
  heading_path         text NOT NULL DEFAULT '',
  page_number          integer,
  start_offset         integer NOT NULL,
  end_offset           integer NOT NULL,
  language             text,
  -- Text search configuration chosen from the detected language.
  fts_config           regconfig NOT NULL DEFAULT 'simple',
  -- Language-aware stems + 'simple' tokens (keeps identifiers like ERR-4012).
  tsv                  tsvector GENERATED ALWAYS AS (
                         setweight(to_tsvector(fts_config, heading_path), 'A') ||
                         setweight(to_tsvector(fts_config, content), 'B') ||
                         setweight(to_tsvector('simple'::regconfig, content), 'C')
                       ) STORED,
  metadata             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_version_id, chunk_index)
);
CREATE INDEX document_chunks_tsv_idx ON document_chunks USING gin (tsv);
CREATE INDEX document_chunks_doc_version_idx ON document_chunks (document_id, document_version_id);

-- ─── Ingestion ──────────────────────────────────────────────────────────────

-- The jobs table is the source of truth for every job, whichever transport
-- delivers it (Postgres polling locally, Azure Service Bus in production).
CREATE TABLE ingestion_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type             text NOT NULL CHECK (type IN ('ingest_document', 'sync_source', 'delete_document', 'reembed_document')),
  document_id      uuid REFERENCES documents(id) ON DELETE CASCADE,
  data_source_id   uuid REFERENCES data_sources(id) ON DELETE CASCADE,
  -- e.g. ingest:<document>:<raw sha256>. A duplicate enqueue is a no-op.
  idempotency_key  text NOT NULL,
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'dead_lettered', 'cancelled')),
  stage            text CHECK (stage IN ('extracting', 'parsing', 'chunking', 'embedding', 'indexing', 'syncing', 'deleting')),
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL DEFAULT 5,
  run_after        timestamptz NOT NULL DEFAULT now(),
  locked_by        text,
  locked_at        timestamptz,
  last_error       text,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- W3C trace context captured at enqueue time, restored by the worker.
  trace_context    jsonb NOT NULL DEFAULT '{}'::jsonb,
  progress         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  UNIQUE (organization_id, idempotency_key)
);
CREATE INDEX ingestion_jobs_due_idx ON ingestion_jobs (run_after) WHERE status = 'queued';
CREATE INDEX ingestion_jobs_org_status_idx ON ingestion_jobs (organization_id, status, created_at DESC);
CREATE TRIGGER ingestion_jobs_touch BEFORE UPDATE ON ingestion_jobs FOR EACH ROW EXECUTE FUNCTION app_touch_updated_at();

-- Checkpoint per data source: Graph deltaLink, Jira "updated >=" watermark,
-- Confluence page-version map, file mtimes... Opaque JSON owned by the connector.
CREATE TABLE synchronization_cursors (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  data_source_id   uuid NOT NULL UNIQUE REFERENCES data_sources(id) ON DELETE CASCADE,
  cursor           jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_synced_at   timestamptz,
  last_status      text CHECK (last_status IN ('ok', 'partial', 'failed')),
  stats            jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER synchronization_cursors_touch BEFORE UPDATE ON synchronization_cursors FOR EACH ROW EXECUTE FUNCTION app_touch_updated_at();

-- ─── Conversations ──────────────────────────────────────────────────────────

CREATE TABLE conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title            text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);
CREATE INDEX conversations_user_idx ON conversations (organization_id, user_id, updated_at DESC);
CREATE TRIGGER conversations_touch BEFORE UPDATE ON conversations FOR EACH ROW EXECUTE FUNCTION app_touch_updated_at();

CREATE TABLE messages (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id     uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role                text NOT NULL CHECK (role IN ('user', 'assistant')),
  content             text NOT NULL,
  -- Router decision and retrieval configuration (ids and scores, no content).
  route               jsonb NOT NULL DEFAULT '{}'::jsonb,
  ai_mode             text CHECK (ai_mode IN ('demo', 'azure')),
  model               text,
  prompt_tokens       integer,
  completion_tokens   integer,
  embedding_tokens    integer,
  latency_ms          integer,
  retrieval_ms        integer,
  estimated_cost_usd  numeric(12, 6),
  abstained           boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX messages_org_created_idx ON messages (organization_id, created_at DESC);

-- A citation points at the exact chunk (and version) that was in the prompt.
-- ON DELETE SET NULL keeps the audit trail when a document is erased while the
-- UI shows "source no longer available".
CREATE TABLE message_citations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  message_id           uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  ordinal              integer NOT NULL CHECK (ordinal > 0),
  chunk_id             uuid REFERENCES document_chunks(id) ON DELETE SET NULL,
  document_id          uuid REFERENCES documents(id) ON DELETE SET NULL,
  document_version_id  uuid REFERENCES document_versions(id) ON DELETE SET NULL,
  tool_name            text,
  label                text NOT NULL,
  score                real,
  cited                boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, ordinal),
  CHECK (chunk_id IS NOT NULL OR tool_name IS NOT NULL OR document_id IS NULL)
);

CREATE TABLE feedback (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  message_id       uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating           smallint NOT NULL CHECK (rating IN (-1, 1)),
  reason           text CHECK (reason IN ('incorrect', 'incomplete', 'bad_citation', 'missing_knowledge', 'other')),
  comment          text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, user_id)
);

CREATE TABLE evaluation_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name             text NOT NULL,
  dataset          text NOT NULL,
  ai_mode          text NOT NULL CHECK (ai_mode IN ('demo', 'azure')),
  config           jsonb NOT NULL,
  metrics          jsonb NOT NULL DEFAULT '{}'::jsonb,
  per_question     jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);

-- Append-only. Application roles get INSERT/SELECT only (see 0004).
CREATE TABLE audit_logs (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_type       text NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'worker', 'system')),
  action           text NOT NULL,
  target_type      text,
  target_id        text,
  -- Identifiers and counts only. Never document text, prompts or answers.
  details          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org_created_idx ON audit_logs (organization_id, created_at DESC);
