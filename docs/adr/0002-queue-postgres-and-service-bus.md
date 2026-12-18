# ADR 0002 — Job table in PostgreSQL, Azure Service Bus as transport in Azure

- Status: accepted
- Date: 2026-12-18

## Context

Ingestion (extraction, chunking, embedding) is slow, rate-limited by the embedding API and must survive restarts. It cannot run inside an HTTP request. The local demo must work with only PostgreSQL; the Azure deployment should use a managed broker that Container Apps can autoscale on (KEDA).

## Decision

- `ingestion_jobs` (PostgreSQL) is the **system of record** for every job: status, stage, attempts, last error, progress, trace context. It is what the admin UI shows and what an operator retries.
- Idempotency: `UNIQUE (organization_id, idempotency_key)` + `ON CONFLICT DO NOTHING` (`src/lib/queue/jobs.ts`). Keys encode the work (`ingest:<document>:<raw sha256>`), so a double upload or a concurrent sync cannot create two jobs.
- Transport is pluggable (`JobQueue`):
  - `QUEUE_DRIVER=postgres` (local, tests): workers claim rows with `FOR UPDATE SKIP LOCKED` through `app_claim_jobs()`; stale `running` rows are reclaimed after a visibility timeout.
  - `QUEUE_DRIVER=servicebus` (Azure): messages carry only ids; backoff is implemented by *scheduling* a new message; exhausted jobs go to the dead-letter sub-queue as well as `dead_lettered` in the table.
- One lifecycle for both transports (`src/lib/queue/runner.ts`): exponential backoff with full jitter, `PermanentError` fails immediately, cancellation is checked at stage boundaries.

## Consequences

- The local demo has no extra infrastructure, and the lifecycle is covered by integration tests on real PostgreSQL (`tests/integration/queue.test.ts`).
- The Service Bus adapter is **not** exercised by the local test-suite (requires an Azure namespace); it is marked as such in `docs/STATUS.md`.
- Writing the job row and sending the message are two steps (no distributed transaction). A crash between them leaves a `queued` row without a message; the worker's periodic `republishStaleJobs()` (every minute, `src/worker/index.ts`) re-publishes messages for jobs that stayed `queued` too long. An outbox would be the next step if this became a measured problem.
