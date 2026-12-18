-- 0003 — Embeddings, model versioning and vector indexes.
--
-- Design: one row per (chunk, embedding model). The column type is the
-- dimension-less `vector`, so several models with different dimensions can
-- coexist during a migration. HNSW indexes are *partial expression indexes*,
-- one per model, cast to that model's fixed dimension:
--
--   CREATE INDEX ... USING hnsw ((embedding::vector(384)) vector_cosine_ops)
--     WHERE model_key = '...';
--
-- A query only uses the index if it repeats the same expression and predicate
-- (see src/lib/retrieval/vector-search.ts). This is the approach documented in
-- the pgvector README ("Indexing → can't specify dimensions").

CREATE TABLE embedding_models (
  key          text PRIMARY KEY CHECK (key ~ '^[a-z0-9._/-]+$'),
  provider     text NOT NULL CHECK (provider IN ('demo', 'azure')),
  -- Azure deployment name (azure) or fixture algorithm name (demo).
  deployment   text NOT NULL,
  dimensions   integer NOT NULL CHECK (dimensions BETWEEN 1 AND 16000),
  -- building: dual-written by the worker, not yet queried.
  -- active:   used for query embeddings (at most one per provider).
  -- retired:  kept until its rows are deleted.
  status       text NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'active', 'retired')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz
);
CREATE UNIQUE INDEX embedding_models_one_active_per_provider
  ON embedding_models (provider) WHERE status = 'active';

CREATE TABLE embeddings (
  chunk_id         uuid NOT NULL REFERENCES document_chunks(id) ON DELETE CASCADE,
  model_key        text NOT NULL REFERENCES embedding_models(key) ON DELETE CASCADE,
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Denormalized so the ACL policy does not need a join through chunks.
  document_id      uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  embedding        vector NOT NULL,
  -- sha256 of the exact text sent to the model (title + heading path + chunk).
  -- Lets a re-sync reuse vectors when a chunk did not change.
  input_sha256     text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chunk_id, model_key)
);
CREATE INDEX embeddings_input_hash_idx ON embeddings (organization_id, model_key, input_sha256);

-- Built-in models. The demo model is a deterministic hashed n-gram fixture
-- (src/lib/ai/demo/hash-embedder.ts) — NOT a neural embedding model.
INSERT INTO embedding_models (key, provider, deployment, dimensions, status, activated_at) VALUES
  ('demo/hash-ngram-v1/384', 'demo', 'hash-ngram-v1', 384, 'active', now()),
  ('azure/text-embedding-3-small/1536', 'azure', 'text-embedding-3-small', 1536, 'active', now());

-- HNSW, cosine distance. m=16 / ef_construction=64 are pgvector's defaults,
-- written explicitly so readers know where to tune.
CREATE INDEX embeddings_hnsw_demo_hash_ngram_v1_384
  ON embeddings USING hnsw ((embedding::vector(384)) vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE model_key = 'demo/hash-ngram-v1/384';

CREATE INDEX embeddings_hnsw_azure_text_embedding_3_small_1536
  ON embeddings USING hnsw ((embedding::vector(1536)) vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE model_key = 'azure/text-embedding-3-small/1536';

-- Indexes for additional models are created by `npm run embeddings:migrate`
-- (scripts/embedding-migration.ts). Above 2,000 dimensions the `vector` type
-- cannot be HNSW-indexed; that script switches to `halfvec` (up to 4,000).
