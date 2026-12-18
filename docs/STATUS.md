# Status

State of the repository on **2026-12-18**. "Verified" means executed in this repository, with the counts below; everything else is labelled.

## Verified (executed)

| Check | Result | Where |
|---|---|---|
| Unit tests (Vitest) | 105 / 105 passed (10 files) | local + CI |
| Integration tests (PostgreSQL 18 + pgvector 0.8.7 in Docker) | 58 / 58 passed (7 files) | local + CI |
| E2E (Playwright, Chromium, demo mode, production build + real worker) | 6 / 6 passed | local + CI |
| Retrieval evaluation (demo) | vector R@5 1.000, keyword 0.895, hybrid 0.895; 0 leaks | local; CI gate `--min-recall 0.8` |
| Answer evaluation (demo) | 23/28 passed — see [EVALUATION.md](EVALUATION.md) | local |
| `tsc --noEmit`, ESLint (0 warnings), Prettier, `docs:check` | clean | local + CI |
| `next build` + worker bundle | OK | local + CI |
| `terraform fmt -check` + `validate` (azurerm 5.16.0) | OK | local + CI |
| `docker compose --profile app build` / `up` | images build; stack starts, health/ask/upload smoke-tested | local (`/api/health` OK; demo login + `/api/chat` streamed a cited answer; `/api/admin/upload` → worker indexed it → next question answered from it) |
| GitHub Actions CI | green on `main` (5 jobs: static, integration + eval gate, e2e, images, Terraform) | GitHub |

What these cover: migrations and RLS (tenant isolation, document ACLs, fail-closed without tenant, least-privilege roles), ingestion lifecycle (idempotent uploads, versioning without partial exposure, vector reuse, deletion propagation, restore), queue (dedup, retries with backoff, dead-letter, crash recovery, cancellation), connector sync with ACL changes and deletions (filesystem connector live; Confluence/SharePoint/Jira/Snowflake against recorded-shape fixtures), embedding-model migration with dual write and atomic cutover, pgvector operators, partial HNSW index usage, iterative scans under selective filters, hybrid retrieval and RRF, parent expansion, the full chat turn (routing, governed SQL with group authorization, FX, Jira via MCP, citation validation, abstention, conversation privacy), UI flows (streaming chat, citations opening the source chunk, admin upload → worker → searchable, ACL revocation effective on the next answer).

## Implemented but not verified (needs credentials or an Azure subscription)

Nothing below was executed: no Azure subscription, Atlassian site, Microsoft 365 tenant or Snowflake account was used. Code follows the current official APIs (see [VERSIONS.md](VERSIONS.md)) and is unit-tested against fixtures where possible.

- **Azure mode** (`AI_MODE=azure`): Foundry chat (`gpt-5.4-mini`) and embeddings (`text-embedding-3-small`, 1536) through the OpenAI v1 endpoint with Entra ID tokens; reasoning-model handling via `AZURE_OPENAI_CHAT_MODEL`. Real answer quality, latency and cost are unknown.
- **Terraform apply** and the **Deploy** workflow (OIDC), managed-identity mapping in PostgreSQL, private networking option.
- **Entra ID sign-in** (`AUTH_MODE=entra`).
- **Azure Service Bus** queue driver and **Azure Blob** storage driver (the Postgres queue and local storage are what the tests exercise).
- **Confluence Cloud**, **SharePoint/OneDrive (Graph)**, **Jira Cloud** (`/rest/api/3/search/jql` + `nextPageToken`, `JIRA_MODE=live`) and **Snowflake SQL API** (`SQL_TOOL_BACKEND=snowflake`): fixture-tested only.
- **Application Insights / OTLP export**: spans are created and propagated to the worker; no collector was attached in tests.
- **FX live provider** (Frankfurter): implemented; tests use the fixture provider.

## Known gaps

- **MCP spec 2026-07-28 (stateless) not supported.** The app uses `@modelcontextprotocol/sdk` 1.32.3, whose latest negotiated protocol is `2025-11-25` (handshake with `initialize`). Transports are in-memory (inside the web process) and stdio (`npm run mcp:server`); there is no Streamable HTTP endpoint, so no OAuth 2.1 / Protected Resource Metadata (RFC 9728) either. Moving to 2026-07-28 means: no `initialize`/session id, version and capabilities in each request's `_meta`, `server/discover`, `resultType` in results — wait for SDK support, then add an HTTP transport behind OAuth if external hosts must call Atlas. Authorization is enforced per call by the server (caller groups), independent of the protocol version.
- **Reranker**: interface only (`src/lib/retrieval/rerank.ts`, pass-through). A Foundry-hosted reranker (e.g. Cohere Rerank v5) is an optional extension; not implemented because the demo evaluation shows no ranking problem a reranker would be measured against.
- **Hybrid default not justified by the demo numbers** (hybrid R@5 0.895 < vector 1.000 on the cross-lingual questions); kept for identifiers, to be re-measured on a real corpus ([EVALUATION.md](EVALUATION.md), ADR 0005).
- **Demo answerer** is extractive: 4 of the 5 failing answer checks come from it, not from retrieval or security.
- **OCR**: scanned PDFs (no text layer) are rejected with a clear error; Azure AI Document Intelligence is not integrated.
- **Confluence user-level restrictions** are fail-closed (admins only) because there is no Atlassian-account → Atlas-identity mapping table.
- **Chunking sweep** (ADR 0004) and LLM-as-judge answer evaluation are not implemented; feedback (thumbs) is stored but not aggregated.
- **Service Bus outbox**: job row and message are two steps; covered by periodic re-publication of stale queued jobs, not by an outbox (ADR 0002).
- **next-auth 5** is still published as beta (pinned).
- `CHAT_CONTEXT_WINDOW` defaults to 128,000 tokens, below `gpt-5.4-mini`'s window: a deliberate cap on prompt size, not the model limit.

## Future work

- Run the evaluation in Azure mode and compare vector / hybrid / hybrid + reranker on a real corpus.
- MCP 2026-07-28 once the TypeScript SDK supports it; Streamable HTTP + OAuth 2.1 for external hosts.
- pgvector 1.0 when Azure Flexible Server offers it (the explicit `hnsw.iterative_scan` setting already makes the queries version-independent).
- DiskANN (`pg_diskann`, Azure-only) for large corpora, with the lock-in trade-off made explicit.
- Document Intelligence for scanned PDFs and complex layouts; identity mapping for Confluence/Jira users.
