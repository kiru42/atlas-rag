# ADR 0001 — Drizzle as a typed mirror, SQL migrations as the source of truth

- Status: accepted
- Date: 2026-12-18

## Context

Atlas needs typed data access from Next.js and the worker, but its most important database features are not ORM features: pgvector operators and HNSW indexes, `tsvector` full-text search, row-level security policies, `SECURITY DEFINER` functions, `CREATE INDEX CONCURRENTLY`, partial indexes per embedding model. Reviewers (and the article) must be able to read the exact SQL.

Options compared:

| Criterion | Prisma | Drizzle | Raw SQL only |
|---|---|---|---|
| Vector types and operators | Unsupported type + raw queries | Custom type + `sql` template | Native |
| RLS policies, functions, partial indexes | Raw SQL migrations anyway | Raw SQL migrations anyway | Native |
| Transaction-local `set_config` per request | Possible via interactive transactions, adds an engine round-trip model | Plain `pg` client underneath, trivial | Trivial |
| Runtime footprint in Next.js / serverless | Query engine (now TS-based in recent versions, still a generator step) | Thin library over `pg` | None |
| Type safety for CRUD | Excellent | Good | Manual |

## Decision

- **SQL migrations in `db/migrations/*.sql` are the source of truth**, applied by a ~100-line forward-only migrator (`src/lib/db/migrate.ts`) with sha256 checks and an advisory lock.
- **Drizzle (`src/lib/db/schema.ts`) is a typed mirror** used for types and simple reads. A schema-drift integration test (`tests/integration/migrations.test.ts`) fails if the mirror and the database disagree.
- **Vector, FTS, RLS and job-claim queries are hand-written SQL** (`src/lib/retrieval/sql.ts`, `db/migrations/0005_*`), because that is where the important behaviour lives.

## Consequences

- Readers see the real SQL that runs in production.
- No ORM-generated migration can silently drop an RLS policy or an index.
- Two representations of the schema exist; the drift test is mandatory, not optional.
- Prisma would be a reasonable choice for a CRUD-heavy app without RLS/pgvector; this decision is specific to a retrieval system.
