# Snippets index

Topic → `file:line` ranges for article writers. Each range starts and ends on the first and last line of the construct it names; ranges were checked by hand against the code at the commit that last modified this file. `npm run docs:check` (run in CI) verifies that every range still exists and does not start or end on a blank line — it cannot detect a range that now points at different code, so re-read the range after refactors (`sed -n 'START,ENDp' FILE`).

Paths are relative to the repository root; on GitHub, `#Lstart-Lend` highlights the range.

## Schema and migrations

| What | Location |
|---|---|
| All relational tables (organizations → audit logs) | [`db/migrations/0002_core_schema.sql:14-334`](../db/migrations/0002_core_schema.sql#L14-L334) |
| `documents` (current_version_id, status, tombstone) | [`db/migrations/0002_core_schema.sql:90-113`](../db/migrations/0002_core_schema.sql#L90-L113) |
| `document_versions` | [`db/migrations/0002_core_schema.sql:117-138`](../db/migrations/0002_core_schema.sql#L117-L138) |
| `document_chunks` (parent/child, generated tsvector) | [`db/migrations/0002_core_schema.sql:162-189`](../db/migrations/0002_core_schema.sql#L162-L189) |
| `ingestion_jobs` (statuses, attempts, dead-letter) | [`db/migrations/0002_core_schema.sql:197-221`](../db/migrations/0002_core_schema.sql#L197-L221) |
| Migration runner (advisory lock, checksums) | [`src/lib/db/migrate.ts:25-68`](../src/lib/db/migrate.ts#L25-L68) |
| Typed Drizzle mirror of the SQL schema | [`src/lib/db/schema.ts:1-359`](../src/lib/db/schema.ts#L1-L359) |

## pgvector index and queries

| What | Location |
|---|---|
| `embedding_models` + `embeddings` (dimension-less `vector` column) | [`db/migrations/0003_embeddings_and_vector_indexes.sql:15-44`](../db/migrations/0003_embeddings_and_vector_indexes.sql#L15-L44) |
| Partial HNSW indexes, one per model (cast expression) | [`db/migrations/0003_embeddings_and_vector_indexes.sql:52-62`](../db/migrations/0003_embeddings_and_vector_indexes.sql#L52-L62) |
| `vectorCast`: `vector` ≤ 2,000 dims, `halfvec` above | [`src/lib/retrieval/sql.ts:74-82`](../src/lib/retrieval/sql.ts#L74-L82) |
| Vector query (`hnsw.ef_search`, `hnsw.iterative_scan`, ACL, `ORDER BY <=>`) | [`src/lib/retrieval/sql.ts:95-117`](../src/lib/retrieval/sql.ts#L95-L117) |
| Test: selective filter returns k rows only with iterative scans | [`tests/integration/vector-ops.test.ts:53-94`](../tests/integration/vector-ops.test.ts#L53-L94) |
| Test: `vectorSearch()` sets the iterative scan explicitly | [`tests/integration/vector-ops.test.ts:96-109`](../tests/integration/vector-ops.test.ts#L96-L109) |
| Test: partial index used only when the query repeats cast + predicate | [`tests/integration/vector-ops.test.ts:22-51`](../tests/integration/vector-ops.test.ts#L22-L51) |

## Distance → similarity

| What | Location |
|---|---|
| `1 - (a <=> b)` in the query | [`src/lib/retrieval/sql.ts:104-107`](../src/lib/retrieval/sql.ts#L104-L107) |
| Tests: `<->`, `<=>`, `<#>` and the conversion | [`tests/integration/vector-ops.test.ts:8-20`](../tests/integration/vector-ops.test.ts#L8-L20) |

## Chunking strategies

| What | Location |
|---|---|
| Options and types (size, overlap, strategy) | [`src/lib/chunking/types.ts:11-56`](../src/lib/chunking/types.ts#L11-L56) |
| Defaults per MIME type | [`src/lib/ingestion/defaults.ts:12-31`](../src/lib/ingestion/defaults.ts#L12-L31) |
| Recursive separator splitting + merge with overlap | [`src/lib/chunking/spans.ts:45-107`](../src/lib/chunking/spans.ts#L45-L107) |
| Markdown sections (headings, code fences) | [`src/lib/chunking/markdown.ts:50-115`](../src/lib/chunking/markdown.ts#L50-L115) |
| Orchestration: parent/child, pages | [`src/lib/chunking/index.ts:75-96`](../src/lib/chunking/index.ts#L75-L96) |
| Embedding input (title + heading path + chunk) | [`src/lib/chunking/embedding-input.ts:15-18`](../src/lib/chunking/embedding-input.ts#L15-L18) |

## Ingestion: idempotency, versioning, deletion

| What | Location |
|---|---|
| Pipeline guarantees (header comment) | [`src/lib/ingestion/pipeline.ts:1-16`](../src/lib/ingestion/pipeline.ts#L1-L16) |
| Idempotency: same bytes → refresh ACL/metadata only | [`src/lib/ingestion/pipeline.ts:135-147`](../src/lib/ingestion/pipeline.ts#L135-L147) |
| Embedding with vector reuse by input hash (dual write during migration) | [`src/lib/ingestion/pipeline.ts:205-252`](../src/lib/ingestion/pipeline.ts#L205-L252) |
| Atomic version switch (`current_version_id`) | [`src/lib/ingestion/pipeline.ts:254-305`](../src/lib/ingestion/pipeline.ts#L254-L305) |
| Deletion propagation (immediate, tombstone kept) | [`src/lib/ingestion/pipeline.ts:354-382`](../src/lib/ingestion/pipeline.ts#L354-L382) |
| Upload: validation, dedup, idempotent job | [`src/lib/ingestion/upload.ts:56-117`](../src/lib/ingestion/upload.ts#L56-L117) |

## Embedding model migration (cutover)

| What | Location |
|---|---|
| Register, re-embed, coverage, activate | [`src/lib/ingestion/embedding-migration.ts:11-93`](../src/lib/ingestion/embedding-migration.ts#L11-L93) |
| Index DDL for a new model (`halfvec` above 2,000) | [`src/lib/ingestion/embedding-models.ts:68-80`](../src/lib/ingestion/embedding-models.ts#L68-L80) |
| Cutover CLI | [`scripts/embedding-migration.ts:28-67`](../scripts/embedding-migration.ts#L28-L67) |
| Test: dual write, backfill, atomic cutover | [`tests/integration/sync-and-migration.test.ts:104-142`](../tests/integration/sync-and-migration.test.ts#L104-L142) |

## Queue, retries, dead-letter

| What | Location |
|---|---|
| Claim with `FOR UPDATE SKIP LOCKED` + visibility timeout | [`db/migrations/0005_privileged_functions.sql:25-47`](../db/migrations/0005_privileged_functions.sql#L25-L47) |
| Runner: start, retry with backoff, dead-letter | [`src/lib/queue/runner.ts:46-116`](../src/lib/queue/runner.ts#L46-L116) |
| Exponential backoff + full jitter, retryable errors, Retry-After | [`src/lib/queue/retry.ts:29-84`](../src/lib/queue/retry.ts#L29-L84) |
| PostgreSQL queue driver (local) | [`src/lib/queue/postgres-queue.ts:13-65`](../src/lib/queue/postgres-queue.ts#L13-L65) |
| Azure Service Bus driver | [`src/lib/queue/service-bus-queue.ts:23-85`](../src/lib/queue/service-bus-queue.ts#L23-L85) |

## Hybrid search (RRF)

| What | Location |
|---|---|
| Reciprocal Rank Fusion (k = 60) | [`src/lib/retrieval/rrf.ts:30-65`](../src/lib/retrieval/rrf.ts#L30-L65) |
| Full-text FR/EN + identifiers (`ts_rank_cd`) | [`src/lib/retrieval/sql.ts:119-162`](../src/lib/retrieval/sql.ts#L119-L162) |
| vector + keyword → RRF → rerank → parent expansion | [`src/lib/retrieval/retrieve.ts:64-165`](../src/lib/retrieval/retrieve.ts#L64-L165) |
| Reranker interface (pass-through by default) | [`src/lib/retrieval/rerank.ts:1-30`](../src/lib/retrieval/rerank.ts#L1-L30) |

## Permission filtering and RLS

| What | Location |
|---|---|
| Per-transaction tenant context (`set_config(..., true)`) | [`src/lib/db/tenant.ts:44-65`](../src/lib/db/tenant.ts#L44-L65) |
| RLS policies: tenant isolation + document ACLs | [`db/migrations/0004_row_level_security.sql:44-117`](../db/migrations/0004_row_level_security.sql#L44-L117) |
| Explicit ACL filter in retrieval SQL | [`src/lib/retrieval/sql.ts:46-72`](../src/lib/retrieval/sql.ts#L46-L72) |
| User principals (user/group/org) | [`src/lib/auth/principal.ts:27-39`](../src/lib/auth/principal.ts#L27-L39) |
| Tests: tenant isolation and security trimming | [`tests/integration/security.test.ts:22-148`](../tests/integration/security.test.ts#L22-L148) |

## Token budget

| What | Location |
|---|---|
| Context budget and selection (duplicates, per-document cap) | [`src/lib/retrieval/token-budget.ts:22-89`](../src/lib/retrieval/token-budget.ts#L22-L89) |
| Use in the chat turn | [`src/lib/chat/answer.ts:97-117`](../src/lib/chat/answer.ts#L97-L117) |

## System prompt

| What | Location |
|---|---|
| `SYSTEM_PROMPT` | [`src/lib/generation/prompt.ts:14-26`](../src/lib/generation/prompt.ts#L14-L26) |
| Delimited, numbered evidence block | [`src/lib/generation/prompt.ts:29-53`](../src/lib/generation/prompt.ts#L29-L53) |
| Prompt-injection heuristic for sources | [`src/lib/generation/injection.ts:10-20`](../src/lib/generation/injection.ts#L10-L20) |

## Citation validation

| What | Location |
|---|---|
| Marker extraction, uncited sentences, abstention | [`src/lib/generation/citations.ts:40-127`](../src/lib/generation/citations.ts#L40-L127) |
| Call site in the chat turn | [`src/lib/chat/answer.ts:251-264`](../src/lib/chat/answer.ts#L251-L264) |

## Router

| What | Location |
|---|---|
| Deterministic rules (SQL, FX, Jira/MCP, documents) | [`src/lib/router/rules.ts:63-125`](../src/lib/router/rules.ts#L63-L125) |
| Model fallback (`ROUTER_MODE=hybrid`) | [`src/lib/router/model-router.ts:27-61`](../src/lib/router/model-router.ts#L27-L61) |
| Route schema | [`src/lib/router/types.ts:7-42`](../src/lib/router/types.ts#L7-L42) |

## Connectors and live tools

| What | Location |
|---|---|
| `Connector` contract | [`src/lib/connectors/types.ts:15-89`](../src/lib/connectors/types.ts#L15-L89) |
| Sync (cursors, ACLs, deletions) | [`src/lib/connectors/sync.ts:53-228`](../src/lib/connectors/sync.ts#L53-L228) |
| Filesystem (+ ACL sidecar) | [`src/lib/connectors/filesystem.ts:56-124`](../src/lib/connectors/filesystem.ts#L56-L124) |
| Confluence Cloud (v2 API, restrictions) | [`src/lib/connectors/confluence.ts:51-149`](../src/lib/connectors/confluence.ts#L51-L149) |
| SharePoint / OneDrive (Graph delta, permissions) | [`src/lib/connectors/sharepoint.ts:62-172`](../src/lib/connectors/sharepoint.ts#L62-L172) |
| Shared HTTP (timeouts, retries) | [`src/lib/connectors/http.ts:20-52`](../src/lib/connectors/http.ts#L20-L52) |
| Jira Cloud `/rest/api/3/search/jql` + `nextPageToken` | [`src/lib/tools/jira.ts:81-114`](../src/lib/tools/jira.ts#L81-L114) |
| MCP server (Jira tool, per-caller authorization) | [`src/lib/tools/mcp/server.ts:24-61`](../src/lib/tools/mcp/server.ts#L24-L61) |
| In-process MCP client | [`src/lib/tools/mcp/client.ts:15-62`](../src/lib/tools/mcp/client.ts#L15-L62) |
| FX API (Frankfurter) | [`src/lib/tools/fx.ts:40-91`](../src/lib/tools/fx.ts#L40-L91) |

## Governed SQL tool

| What | Location |
|---|---|
| Parameterized query catalog (no free-form SQL) | [`src/lib/tools/sql/catalog.ts:32-86`](../src/lib/tools/sql/catalog.ts#L32-L86) |
| Execution + group authorization | [`src/lib/tools/sql/execute.ts:16-118`](../src/lib/tools/sql/execute.ts#L16-L118) |
| Governed views (local Snowflake stand-in) | [`db/migrations/0006_analytics_governed_views.sql:27-61`](../db/migrations/0006_analytics_governed_views.sql#L27-L61) |
| Snowflake SQL API (key-pair JWT) | [`src/lib/tools/sql/snowflake.ts:31-71`](../src/lib/tools/sql/snowflake.ts#L31-L71) |

## Evaluation metrics

| What | Location |
|---|---|
| Metrics P@k, R@k, MRR, nDCG | [`src/lib/eval/metrics.ts:18-86`](../src/lib/eval/metrics.ts#L18-L86) |
| Retrieval evaluation | [`src/lib/eval/run.ts:99-141`](../src/lib/eval/run.ts#L99-L141) |
| Answer evaluation (route, citations, abstention, facts) | [`src/lib/eval/run.ts:153-204`](../src/lib/eval/run.ts#L153-L204) |
| Dataset | [`eval/datasets/contoso-v1.json:1-274`](../eval/datasets/contoso-v1.json#L1-L274) |

## OpenTelemetry tracing

| What | Location |
|---|---|
| `withSpan` + trace propagation to the worker | [`src/lib/telemetry/tracing.ts:13-46`](../src/lib/telemetry/tracing.ts#L13-L46) |
| SDK start (OTLP / Azure Monitor) | [`src/lib/telemetry/otel.ts:11-32`](../src/lib/telemetry/otel.ts#L11-L32) |
| JSON logs with content redaction | [`src/lib/telemetry/logger.ts:15-43`](../src/lib/telemetry/logger.ts#L15-L43) |

## Terraform

| What | Location |
|---|---|
| PostgreSQL Flexible Server 18 + `vector` allow-list | [`infra/terraform/postgres.tf:1-69`](../infra/terraform/postgres.tf#L1-L69) |
| Foundry: chat + embedding deployments, managed identity role | [`infra/terraform/foundry.tf:1-62`](../infra/terraform/foundry.tf#L1-L62) |
| Container Apps web + worker (managed identities, Key Vault secrets) | [`infra/terraform/container-apps.tf:1-200`](../infra/terraform/container-apps.tf#L1-L200) |
| Variables (models, PostgreSQL version) | [`infra/terraform/variables.tf:1-119`](../infra/terraform/variables.tf#L1-L119) |

## CI

| What | Location |
|---|---|
| CI workflow (static, integration, eval gate, e2e, images, Terraform) | [`.github/workflows/ci.yml:1-142`](../.github/workflows/ci.yml#L1-L142) |
| Deploy workflow (OIDC) | [`.github/workflows/deploy.yml:1-76`](../.github/workflows/deploy.yml#L1-L76) |
