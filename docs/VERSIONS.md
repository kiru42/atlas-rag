# Versions

Exact versions used by this repository, checked on **2026-12-18** (npm registry via `npm view`, Docker Hub digests via `docker pull`, provider docs linked). Everything is pinned (`package.json` uses exact versions; images use digests). Re-check before reusing any of this: AI SDKs and model availability change monthly.

## Runtime and infrastructure

| Component | Version | Source / note |
|---|---|---|
| Node.js | 26.15.1 (LTS "Lithium") in images and CI; developed on 26.12.1 | https://nodejs.org/dist/index.json — `engines.node >= 24` |
| Container base image | `node:26.15.1-trixie-slim@sha256:733cc443cf6497f7bbaa3e522c0367f36a806b53713eae68cbc28bfbc5e8849b` | Docker Hub |
| PostgreSQL (local/CI) | 18 (`pgvector/pgvector:0.8.7-pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782`) | Docker Hub |
| pgvector | 0.8.7 | Azure Database for PostgreSQL flexible server updated pgvector to 0.8.7 in its 21 Oct 2026 maintenance release: https://learn.microsoft.com/en-us/azure/postgresql/release-notes-maintenance/2026-october-21 — local image pinned to the same version |
| Azure PostgreSQL Flexible Server | major 18 (Terraform default) | 18.x minors listed in https://learn.microsoft.com/en-us/azure/postgresql/release-notes/release-notes ; extensions must be allow-listed (`azure.extensions`): https://learn.microsoft.com/en-us/azure/postgresql/extensions/how-to-use-pgvector |
| Terraform | 1.17.3 | https://releases.hashicorp.com/terraform/1.17.3/ (checksum verified) |
| azurerm provider | 5.16.0 (`~> 5.16`) | https://registry.terraform.io/providers/hashicorp/azurerm/5.16.0 — lock file committed |
| random provider | 3.9.1 | https://registry.terraform.io/providers/hashicorp/random |

### pgvector 0.8.7 (pinned) vs 1.0

Upstream pgvector 1.0.0 was released on 2026-12-08 ([CHANGELOG](https://raw.githubusercontent.com/pgvector/pgvector/master/CHANGELOG.md)); Azure Database for PostgreSQL Flexible Server still offers **0.8.7** ([extension versions](https://learn.microsoft.com/en-us/azure/postgresql/extensions/concepts-extensions-versions)). Atlas pins 0.8.7 everywhere (compose, CI) for parity. Differences that matter for this code:

- **Iterative HNSW index scans**: off by default before 1.0, on by default in 1.0. Without them, a vector query with a selective filter (tenant, ACL, language, status) returns at most `hnsw.ef_search` candidates *before* filtering, so it can silently return fewer than `k` rows. `vectorSearch()` sets `SET LOCAL hnsw.iterative_scan = relaxed_order` explicitly (and `hnsw.ef_search`), so behaviour is the same on both versions; `tests/integration/vector-ops.test.ts` shows 0.8.7 returning fewer than `k` rows with the setting off and exactly `k` with it on.
- `relaxed_order` may return rows slightly out of distance order; the outer `ORDER BY` restores it. Use `strict_order` if exact order matters more than speed.
- 1.0 upgrade note: queries with a **distance filter** (`WHERE embedding <=> $1 < 0.3`) can regress with iterative scans; wrap the k-NN in a `MATERIALIZED` CTE and filter outside, or set `hnsw.iterative_scan = off` for them. Atlas has no distance-threshold query.
- Official Docker tags for 1.0 default to Debian Trixie (`pg18-trixie`); the pinned `0.8.7-pg18` digest is used here.

## Application packages (exact pins)

| Package | Version | Note |
|---|---|---|
| next | 16.5.3 | App Router, Turbopack, `output: "standalone"`; `cacheComponents` stable since 16.0 but disabled (ADR 0008) |
| react / react-dom | 19.3.1 | |
| typescript | 5.9.3 | `strict`, `noUncheckedIndexedAccess` |
| ai (Vercel AI SDK) | 7.1.14 | `streamText`, `embedMany`, `generateObject`, UI message streams |
| @ai-sdk/azure | 4.0.148 | `createAzure({ baseURL, tokenProvider })` — `tokenProvider` lets the managed identity replace API keys |
| @ai-sdk/react | 4.0.210 | `useChat` + `DefaultChatTransport` |
| @azure/identity | 4.14.1 | `DefaultAzureCredential`, `getBearerTokenProvider` |
| @azure/service-bus | 7.10.0 | |
| @azure/storage-blob | 12.34.0 | |
| @azure/monitor-opentelemetry | 1.21.0 | |
| @opentelemetry/api | 1.10.0 | |
| @opentelemetry/sdk-node, exporter-trace-otlp-http | 0.303.0 | |
| @modelcontextprotocol/sdk | 1.32.3 | in-memory transport in-process, stdio server for external clients |
| next-auth (Auth.js) | 5.0.0-beta.32 | **beta**: v5 has been the recommended line for the App Router for a long time but is still published as beta — pin it and re-test on upgrade |
| drizzle-orm | 0.45.4 | typed mirror only (ADR 0001) |
| pg | 8.23.1 | |
| pgvector (node) | 0.3.1 | |
| zod | 4.6.7 | |
| gpt-tokenizer | 4.1.2 | `cl100k_base` for chunk sizing |
| unpdf | 3.1.0 | PDF text layer extraction (no OCR) |
| mammoth | 1.13.1 | DOCX → HTML |
| cheerio | 1.2.0 | HTML → structured text |
| tailwindcss | 4.3.3 | |
| shadcn (CLI) | 4.24.1 | components copied into `src/components/ui` (style `base-nova`, Base UI primitives) |
| @base-ui/react | 1.10.0 | |
| vitest | 5.1.2 | |
| @playwright/test | 1.66.1 | Chromium headless shell build 1260 |
| esbuild | 0.28.2 | worker bundle |

## Microsoft Foundry / Azure OpenAI

| Item | Value used | Note |
|---|---|---|
| API surface | OpenAI-compatible **v1** endpoint: `https://<resource>.openai.azure.com/openai/v1` | no `api-version` query parameter with the v1 surface |
| Auth | Microsoft Entra ID, scope `https://cognitiveservices.azure.com/.default`, role *Cognitive Services OpenAI User*; keys disabled in Terraform (`local_auth_enabled = false`) | API key only for local development |
| Chat model (Terraform example) | `gpt-5.4-mini` version `2026-03-17`, GlobalStandard — GA, retirement 2027-09-21 per the [model retirement schedule](https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-retirement-schedule) (checked 2026-12-18; `gpt-4.1-mini` is already *Deprecated*, retiring 2027-04-14) | **Example only** — check regional availability and quota. Set `AZURE_OPENAI_CHAT_MODEL` to the model name so the AI SDK applies its capabilities (reasoning models reject `temperature`, count reasoning tokens in `maxOutputTokens`) |
| Embedding model (Terraform example) | `text-embedding-3-small` version `1`, 1536 dimensions — GA, retirement 2028-02-09 per the same schedule | `text-embedding-3-large` (3072) is supported through `halfvec` indexes (ADR 0006) |

These Azure values are **documented, not executed**: no Azure subscription was used to build this repository.
