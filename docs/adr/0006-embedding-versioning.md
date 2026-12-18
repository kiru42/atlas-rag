# ADR 0006 — Versioned embeddings and controlled model cutover

- Status: accepted
- Date: 2026-12-18

## Context

Embedding models get replaced (better model, retirement, different dimensions). Vectors from two models are not comparable; mixing them in one index silently ruins retrieval. Re-embedding a corpus takes hours and costs money; queries must keep working meanwhile.

## Decision

- `embedding_models` registry: `key` (`provider/deployment/dimensions`), dimensions, status `building | active | retired`.
- `embeddings` table keyed by `(chunk_id, model_key)` with a **dimension-less** `vector` column; one **partial HNSW index per model**, on an expression cast to the model's dimension (`(embedding::vector(1536)) ... WHERE model_key = '...'`). Above 2,000 dimensions the index uses `halfvec` (pgvector's HNSW limit for `vector`).
- Queries always filter on the active `model_key` and repeat the same cast, so the planner can use that model's index (tested in `tests/integration/vector-ops.test.ts`).
- Cutover (`npm run embeddings:migrate`): `register` (creates the index `CONCURRENTLY`) → ingestion **dual-writes** active + building models → `backfill` enqueues re-embedding jobs → `status` shows coverage → `activate` refuses below 100 % coverage, then switches atomically. Rollback = re-activate the previous model (its vectors are still there until retired).
- `input_sha256` lets a re-sync reuse vectors when the embedding input did not change.

## Consequences

- Storage doubles during a migration; plan for it.
- Evaluate the new model (`npm run eval:retrieval`) **before** activating it.
- Tested end-to-end with two demo models of different dimensions (`tests/integration/sync-and-migration.test.ts`).
