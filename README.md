# Atlas — a reference RAG application

Atlas is the internal knowledge assistant of two fictional companies, **Contoso** and **Fabrikam**. Employees ask questions in English or French; Atlas answers from the documents, data and live systems **they are allowed to read**, cites every sentence, and says so when it does not know.

It is the companion code of a long-form guide on production RAG. Everything the guide explains is implemented here and tested: ingestion with versioning and deletion propagation, chunking, embeddings in PostgreSQL + pgvector, hybrid search with Reciprocal Rank Fusion, permission filtering enforced by row-level security, a token budget, citation validation, a router that picks documents / governed SQL / a live API / an MCP tool, an admin console, an evaluation harness, OpenTelemetry traces, Terraform for Azure and CI.

> **Two modes.** `AI_MODE=demo` (default) runs without any AI provider: a deterministic hashed n-gram **fixture** embedder and an **extractive** answerer, both labelled *DEMO* in the UI. They exercise the whole pipeline but are not models. `AI_MODE=azure` uses Microsoft Foundry deployments (`text-embedding-3-small`, `gpt-5.4-mini` by default). Azure mode is implemented against current SDKs but **has not been executed** (no subscription was used) — see [docs/STATUS.md](docs/STATUS.md).

All data is fictional. No real company, person or credential appears in this repository.

## Quickstart (demo mode, Docker only)

```bash
git clone https://github.com/kiru42/atlas-rag.git && cd atlas-rag
docker compose --profile app up -d --build      # postgres (pgvector 0.8.7) → migrate + seed → web + worker
curl -s http://127.0.0.1:3200/api/health        # {"status":"ok"}
```

Open <http://127.0.0.1:3200>, sign in as one of the seeded users (no password in demo mode) and ask, for example, *"How do I fix ERR-DEPLOY-4012?"* or *"Quel est le taux de change EUR/USD ?"*.

| User | Org | Role | Groups | Try |
|---|---|---|---|---|
| `alice@contoso.example` | Contoso | admin | engineering | Admin console `/admin`, uploads, ACLs |
| `bob@contoso.example` | Contoso | member | engineering | Runbooks, ADRs, release 2.4 blockers (Jira via MCP) |
| `chloe@contoso.example` | Contoso | member | finance | *"EU sales last quarter"* (governed SQL tool) |
| `hana@contoso.example` | Contoso | member | hr | Salary bands (HR-only document) |
| `david@contoso.example` | Contoso | viewer | — | Same salary question → abstains, no leak |
| `erin@fabrikam.example` | Fabrikam | admin | engineering | Never sees Contoso data (RLS) |

Stop with `docker compose --profile app down` (add `-v` to drop the database volume).

### Developing on the host

Requires Node.js ≥ 24 (images and CI use 26.15.1) and Docker for PostgreSQL.

```bash
npm ci
docker compose up -d postgres     # 127.0.0.1:55432, roles created by docker/postgres/init
npm run db:reset                  # migrations + seed (real ingestion of seed/documents)
npm run dev                       # http://127.0.0.1:3200
npm run worker                    # second terminal: ingestion worker
```

No `.env` is needed for the local demo; every variable has a safe default ([.env.example](.env.example), validated by `src/lib/config.ts`).

## Azure mode

Infrastructure is in [`infra/terraform`](infra/terraform) (azurerm 5.16, Terraform 1.17): Container Apps (web, worker, migration job), Azure Database for PostgreSQL Flexible Server **18** with `vector` allow-listed, Blob Storage, Service Bus, Key Vault, Microsoft Foundry (chat + embedding deployments), ACR, Log Analytics + Application Insights, user-assigned managed identities, optional private networking, and a GitHub OIDC federated credential for [`deploy.yml`](.github/workflows/deploy.yml).

```bash
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars   # fill in subscription, Entra ids, region
terraform init && terraform plan               # review, then apply
```

Then, as the Entra admin of the PostgreSQL server, map the managed identities to the database roles (commands at the end of `infra/terraform/postgres.tf`), set the `github_deploy` output values as GitHub environment variables and run the **Deploy** workflow.

Key settings in Azure (all set by Terraform):

| Variable | Value |
|---|---|
| `AI_MODE` / `AUTH_MODE` | `azure` / `entra` |
| `AZURE_OPENAI_BASE_URL` | `https://<resource>.openai.azure.com/openai/v1` (v1 surface, no `api-version`) |
| `AZURE_OPENAI_CHAT_DEPLOYMENT` / `AZURE_OPENAI_CHAT_MODEL` | deployment name / `gpt-5.4-mini` (the model id lets the SDK apply reasoning-model rules) |
| `AZURE_OPENAI_EMBEDDING_DEPLOYMENT` / `_DIMENSIONS` | `text-embedding-3-small` / `1536` |
| `DATABASE_ENTRA_AUTH` | `true` (managed identity token instead of a password) |
| `QUEUE_DRIVER` / `STORAGE_DRIVER` | `servicebus` / `azure` |

Models, versions and retirement dates are examples checked on 2026-12-18 ([docs/VERSIONS.md](docs/VERSIONS.md)); verify regional availability and quota before applying. A reranker (e.g. Cohere Rerank on Foundry) is **optional** and not wired by default: implement the `Reranker` interface in `src/lib/retrieval/rerank.ts` once evaluation shows a ranking problem that RRF does not fix.

### pgvector version

Local, CI and Azure all use **pgvector 0.8.7** (the version Azure Flexible Server offers; upstream 1.0.0 shipped on 2026-12-08). In 0.8.x, iterative HNSW index scans are **off by default**: a filtered vector query (tenant, ACL, language…) can silently return fewer than `k` rows. Atlas sets `hnsw.iterative_scan = relaxed_order` explicitly in every vector query (`src/lib/retrieval/sql.ts`), which keeps the behaviour identical on 0.8.7 and 1.0 (where iterative scans are on by default). `tests/integration/vector-ops.test.ts` proves the difference on the seed corpus.

## Architecture

```mermaid
flowchart LR
  subgraph Sources
    FS[Filesystem / upload]
    CF[Confluence]
    SP[SharePoint / OneDrive]
  end
  subgraph Worker["Worker (container)"]
    Q[(ingestion_jobs<br/>Postgres queue or Service Bus)]
    P[extract → normalize → chunk → embed → index]
  end
  subgraph Web["Next.js web (container)"]
    UI[Chat UI + admin console]
    R[Router]
    RET[Hybrid retrieval<br/>vector + full-text → RRF]
    TB[Token budget]
    G[Generator<br/>Foundry or DEMO]
    V[Citation validation]
  end
  subgraph PG["PostgreSQL 18 + pgvector 0.8.7 (RLS)"]
    D[(documents, versions,<br/>chunks, permissions)]
    E[(embeddings<br/>HNSW per model)]
    A[(analytics views)]
  end
  subgraph Tools
    SQL[Governed SQL<br/>local views / Snowflake]
    FX[FX API]
    MCP[MCP server → Jira]
  end
  FS & CF & SP --> Q --> P --> D & E
  UI --> R
  R -->|documents| RET --> TB --> G --> V --> UI
  R -->|numbers| SQL --> A
  R -->|live| FX
  R -->|issues| MCP
  SQL & FX & MCP --> G
  RET --> D & E
```

Every database access runs in a transaction that sets the tenant and the caller's principals (`src/lib/db/tenant.ts`); RLS policies enforce tenant isolation and document ACLs, and retrieval SQL filters tenant and ACLs explicitly as well (defence in depth) before anything reaches a model. Decisions are recorded in [docs/adr](docs/adr).

## Project structure

```
db/migrations/          SQL migrations (source of truth): schema, embeddings + HNSW, RLS, privileged functions, analytics views
docker/                 web/worker Dockerfiles, Postgres init (local roles)
docs/                   ADRs, VERSIONS, STATUS, EVALUATION, SNIPPETS (file:line index for writers)
eval/datasets/          contoso-v1.json — 28 questions (factual, multilingual, identifiers, versions, permissions, numbers, live, injection)
infra/terraform/        Azure infrastructure
scripts/                migrate, seed, ask, eval-retrieval, eval-answers, embedding-migration, fixtures
seed/                   fictional documents (md, html, pdf, docx) with ACL sidecars, financials.csv
src/app/                Next.js App Router: chat, documents, admin, API routes (chat, upload, feedback, health)
src/lib/ai/             providers: Foundry (azure/) and DEMO fixtures (demo/)
src/lib/chunking/       structure-aware Markdown chunking, recursive splitting, parent/child
src/lib/connectors/     connector contract, filesystem, Confluence, SharePoint, sync
src/lib/ingestion/      extraction, pipeline (versioning, idempotency, deletion), embedding model migration
src/lib/queue/          job runner, retries/backoff, Postgres and Service Bus drivers
src/lib/retrieval/      SQL (vector, full-text, ACL), RRF, reranker interface, token budget
src/lib/generation/     system prompt, evidence rendering, citation validation, injection heuristic
src/lib/router/         deterministic rules + optional model fallback
src/lib/tools/          governed SQL (+ Snowflake), FX, Jira, MCP server/client
src/lib/telemetry/      OpenTelemetry spans, redacting JSON logger
src/worker/             worker entry point and job handlers
tests/                  unit, integration (real Postgres), e2e (Playwright), fixtures
```

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` / `npm run worker` | Web app on :3200 / ingestion worker (host) |
| `npm run build` | `next build` + worker/CLI bundle in `dist/` |
| `npm run db:migrate` / `npm run db:reset` | Apply migrations / reset + migrate + seed |
| `npm run ask -- --user bob@contoso.example "…"` | One chat turn in the terminal, with route, sources and validation |
| `npm run eval:retrieval` | P@k, R@k, MRR, nDCG@k per strategy + permission-leak check (`--min-recall` for CI) |
| `npm run eval:answers` | Full chat turn per question, deterministic checks |
| `npm run embeddings:migrate` | Register a new embedding model, backfill, cut over |
| `npm run mcp:server` | Atlas MCP server over stdio for external MCP hosts |
| `npm run lint` / `typecheck` / `format:check` | ESLint, `tsc --noEmit`, Prettier |

## Testing

```bash
npm test                    # unit (no database)
npm run test:integration    # needs `docker compose up -d postgres`; uses database atlas_test
npm run build && npm run test:e2e   # Playwright, demo mode, production build + real worker
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint, typecheck, unit tests, integration tests and a retrieval evaluation gate on a pgvector 0.8.7 service container, Playwright e2e, the container image builds, and `terraform fmt`/`validate`. Latest counts and what is not covered: [docs/STATUS.md](docs/STATUS.md). Evaluation method and results: [docs/EVALUATION.md](docs/EVALUATION.md).

## Further reading

- [docs/VERSIONS.md](docs/VERSIONS.md) — every pinned version and where it was checked
- [docs/STATUS.md](docs/STATUS.md) — what is done, what needs credentials, known gaps
- [docs/EVALUATION.md](docs/EVALUATION.md) — dataset, how to run, current results and caveats
- [docs/SNIPPETS.md](docs/SNIPPETS.md) — topic → `file:line` index for article writers
- [docs/adr](docs/adr) — architecture decisions

## License

[MIT](LICENSE) © 2026 Kiruban PREMKUMAR
