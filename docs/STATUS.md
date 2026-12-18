# Status

State of the repository on **2026-12-18**, after the review fixes listed below. "Verified" means executed in this repository, with the counts below; everything else is labelled.

## Verified (executed)

| Check | Result | Where |
|---|---|---|
| Unit tests (Vitest) | 115 / 115 passed (11 files) | local + CI |
| Integration tests (PostgreSQL 18 + pgvector 0.8.7 in Docker) | 70 / 70 passed (7 files) | local + CI |
| E2E (Playwright, Chromium, demo mode, production build + real worker) | 8 / 8 passed | local + CI |
| Retrieval evaluation (demo) | R@5: vector 1.000, keyword 0.895, hybrid 0.895; 0 leaks. Keyword/hybrid MRR 0.868 or 0.842 depending on the seed (tie on q11, see [EVALUATION.md](EVALUATION.md)) | local; CI gate `--min-recall 0.8` |
| Answer evaluation (demo) | 23/28 passed (2 retrieval failures, 3 answerer failures) — see [EVALUATION.md](EVALUATION.md) | local |
| `tsc --noEmit`, ESLint (0 warnings), Prettier, `docs:check` | clean | local + CI |
| `next build` + worker bundle | OK | local + CI |
| `terraform fmt -check` + `validate` (azurerm 5.16.0) | OK | local + CI |
| `docker compose --profile app build` / `up` | images build; stack starts, health/ask/upload smoke-tested — **not re-run after the review fixes** (CI still builds both images) | local, before the fixes |
| GitHub Actions CI | green on `main` (5 jobs: static, integration + eval gate, e2e, images, Terraform) | GitHub |

What these cover: migrations and RLS (tenant isolation, document ACLs, fail-closed without tenant, least-privilege roles, explicit tenant filter proven with RLS bypassed), ingestion lifecycle (idempotent uploads, versioning without partial exposure, vector reuse, deletion propagation, restore, terminal failures marked `failed` with the live version kept), queue (dedup, retries with backoff and Retry-After, dead-letter, crash recovery, leases with heartbeat, no re-publication of a healthy backlog, duplicate deliveries skipped, cancellation), connector sync with ACL changes and deletions (filesystem connector live; Confluence inherited restrictions and SharePoint 410 resync against recorded-shape fixtures, the resync sweep on PostgreSQL), embedding-model migration with dual write and atomic cutover, embedding client throttling, pgvector operators, partial HNSW index usage, iterative scans under selective filters, hybrid retrieval and RRF, parent expansion, the full chat turn (routing, governed SQL with group authorization, FX, Jira via MCP, citation validation, abstention, conversation privacy), UI flows (streaming chat, citations opening the source chunk, admin upload → worker → searchable, failed ingestion shown with its error, search playground layout, ACL revocation effective on the next answer).

## Fixed after review (2026-12-18)

One commit each, test seen failing first (commit messages give the root cause).

| Fix | Commit | Test |
|---|---|---|
| **Confluence inherited view restrictions** (security): a child of a view-restricted page got the space-wide default readers. Now ancestors (REST v2) + restriction state + read permissions on every level, intersection of allowed groups, fail closed; deprecated v1 restrictions API no longer used ([ADR 0009](adr/0009-confluence-inherited-view-restrictions.md)). | `88171c3` | fixtures: restricted parent + unrestricted child, intersection, fail-closed paths |
| **Explicit retrieval filter scoped to the tenant** (defence in depth): without RLS, a Fabrikam user matched 7 Contoso documents through shared group names; now 0 ([ADR 0003](adr/0003-row-level-security.md)). | `5930058` | integration, owner role (RLS bypassed) |
| **Graph delta 410 Gone**: resync from `Location`, mark-and-sweep of deletions, consistent checkpoints; `Prefer` sends the three values Graph requires ([ADR 0010](adr/0010-graph-delta-resync.md)). | `0e6f90f` | fixtures + integration (sweep, interrupted resync) |
| **Duplicate re-publication during a backlog** (Service Bus): only lost jobs are re-published (never sent, or lease expired); leases with heartbeat; a duplicate delivery while running is skipped; only the lock holder can finish a job ([ADR 0002](adr/0002-queue-postgres-and-service-bus.md)). | `7418cfb` | integration: 30-job backlog → 0 re-publications (60 before) |
| **Document stuck `pending`** when its ingestion fails for good: now `failed` (or stays `active` on the previous version), error shown in the admin documents list. | `15686fc` | integration + e2e (scanned PDF) |
| **Log redaction** hid the `evidence` counter; counters and flags under content keys are now kept. | `ff29293` | unit |
| **Embedding client** ignored `Retry-After` and retried 4xx: honours `retry-after-ms`/`Retry-After` up to 60 s in-process, longer delays go back to the queue (job rescheduled no sooner); 4xx not retried. | `b90cfe8` | unit (fake fetch) + integration |
| **Search playground** columns overlapped (non-wrapping cells). | `a92004d` | e2e (no cell wider than its column) |

## Implemented but not verified (needs credentials or an Azure subscription)

Nothing below was executed: no Azure subscription, Atlassian site, Microsoft 365 tenant or Snowflake account was used. Code follows the current official APIs (see [VERSIONS.md](VERSIONS.md)) and is unit-tested against fixtures where possible.

- **Azure mode** (`AI_MODE=azure`): Foundry chat (`gpt-5.4-mini`) and embeddings (`text-embedding-3-small`, 1536) through the OpenAI v1 endpoint with Entra ID tokens; reasoning-model handling via `AZURE_OPENAI_CHAT_MODEL`. Real answer quality, latency and cost are unknown.
- **Terraform apply** and the **Deploy** workflow (OIDC), managed-identity mapping in PostgreSQL, private networking option.
- **Entra ID sign-in** (`AUTH_MODE=entra`).
- **Azure Service Bus** queue driver and **Azure Blob** storage driver (the Postgres queue and local storage are what the tests exercise; the reaper and runner logic are tested on PostgreSQL with a stand-in transport).
- **Confluence Cloud**, **SharePoint/OneDrive (Graph)**, **Jira Cloud** (`/rest/api/3/search/jql` + `nextPageToken`, `JIRA_MODE=live`) and **Snowflake SQL API** (`SQL_TOOL_BACKEND=snowflake`): fixture-tested only.
- **Application Insights / OTLP export**: spans are created and propagated to the worker; no collector was attached in tests.
- **FX live provider** (Frankfurter): implemented; tests use the fixture provider.

## Known gaps

- **MCP spec 2026-07-28 (stateless) not supported, although the SDK now is.** Atlas pins `@modelcontextprotocol/sdk` **1.32.3** (v1 line), whose latest negotiated protocol is `2025-11-25` (handshake with `initialize`). The TypeScript SDK **v2** (`@modelcontextprotocol/server` / `@modelcontextprotocol/client`, 2.6.0 at the time of writing) implements 2026-07-28; Atlas has not migrated. Transports are in-memory (inside the web process) and stdio (`npm run mcp:server`); there is no Streamable HTTP endpoint, so no OAuth 2.1 / Protected Resource Metadata (RFC 9728) either. Authorization is enforced per call by the server (caller groups), independent of the protocol version.
- **Jira runs as a service account** in live mode (`JIRA_EMAIL` + `JIRA_API_TOKEN`, Basic auth): Jira returns what that account can see, and Atlas filters by the caller's groups (MCP server), not by each user's Jira permissions. OAuth 2.0 (3LO) on behalf of the user would let Jira enforce its own issue security; not implemented.
- **Sales questions without a region default to EU**: the deterministic router picks `region = EU` for `sales_by_region_quarter` when the question names none (`src/lib/router/rules.ts`), and says so in its route reason; it does not ask back.
- **Confluence restriction changes on unchanged pages**: permissions are recomputed when a page is (re)ingested; a restriction added later on a page or an ancestor reaches Atlas only when that page changes or the cursor is reset (ADR 0009). Confluence user-level restrictions are fail-closed (admins only): no Atlassian-account → Atlas-identity mapping table.
- **Graph permissions**: Microsoft documents that processing permissions with the delta query needs `Sites.FullControl.All`; whether `Sites.Selected` with a `fullcontrol` grant on the indexed sites is enough is unverified (ADR 0010).
- **Reranker**: interface only (`src/lib/retrieval/rerank.ts`, pass-through). A Foundry-hosted reranker (e.g. Cohere Rerank v5) is an optional extension; not implemented because the demo evaluation shows no ranking problem a reranker would be measured against.
- **Hybrid default not justified by the demo numbers** (hybrid R@5 0.895 < vector 1.000 on the cross-lingual questions); kept for identifiers, to be re-measured on a real corpus ([EVALUATION.md](EVALUATION.md), ADR 0005).
- **Keyword ties are broken by chunk id** (random UUID), so keyword/hybrid MRR can differ between two seeded databases (q11, two identical policy versions). Results are stable for a given database.
- **Demo answerer** is extractive: 3 of the 5 failing answer checks come from it; the other 2 are cross-lingual retrieval misses; none is a security failure.
- **OCR**: scanned PDFs (no text layer) are rejected with a clear error (the document is marked `failed`); Azure AI Document Intelligence is not integrated.
- **Chunking sweep** (ADR 0004) and LLM-as-judge answer evaluation are not implemented; feedback (thumbs) is stored but not aggregated.
- **Service Bus outbox**: job row and message are two steps; a send that never happened is detected (`published_at`) and re-published by the reaper, not prevented by an outbox (ADR 0002).
- **next-auth 5** is still published as beta (pinned).
- `CHAT_CONTEXT_WINDOW` defaults to 128,000 tokens, below `gpt-5.4-mini`'s window: a deliberate cap on prompt size, not the model limit.

## Future work

- Run the evaluation in Azure mode and compare vector / hybrid / hybrid + reranker on a real corpus.
- Migrate to MCP TypeScript SDK v2 (spec 2026-07-28); Streamable HTTP + OAuth 2.1 for external hosts.
- Jira OAuth 2.0 (3LO) so that Jira enforces each user's permissions; ask back when a sales question names no region.
- Periodic permission refresh of unchanged Confluence pages (or restriction webhooks).
- pgvector 1.0 when Azure Flexible Server offers it (the explicit `hnsw.iterative_scan` setting already makes the queries version-independent).
- DiskANN (`pg_diskann`, Azure-only) for large corpora, with the lock-in trade-off made explicit.
- Document Intelligence for scanned PDFs and complex layouts; identity mapping for Confluence/Jira users.
