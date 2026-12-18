# ADR 0005 — Hybrid retrieval with Reciprocal Rank Fusion, k = 60

- Status: accepted
- Date: 2026-12-18

## Context

Vector search finds paraphrases ("work from home" ↔ "remote work") but is weak on exact identifiers (`ERR-DEPLOY-4012`, `ATL-1423`, `2.4`). PostgreSQL full-text search is the opposite. Their scores are not comparable: cosine similarity and `ts_rank_cd` have different scales and distributions.

## Decision

- Run both searches (each already tenant-, ACL- and current-version-filtered) and fuse the **ranks** with Reciprocal Rank Fusion: `score(d) = Σ 1 / (k + rank_i(d))`, `k = 60` (`src/lib/retrieval/rrf.ts`). No score normalization is needed.
- `k = 60` is the value from the original RRF paper (Cormack, Clarke, Büttcher, SIGIR 2009) and a common default; a larger `k` flattens the influence of top ranks. It is configurable per call (`rrfK`).
- Full-text query construction (`buildTsQueries`) separates words (language stemming, `OR`) from identifier-like tokens (`simple` configuration, exact) so codes such as `ERR-DEPLOY-4012` match.
- 30 candidates per list, top 8 after fusion, then a token budget.

## Consequences

- Measured on the bundled demo dataset (`docs/EVALUATION.md`): hybrid is **not** better than vector-only there (R@5 0.895 vs 1.000) because the keyword list pushes generic matches above a cross-lingual vector hit. This is exactly why the decision must be re-measured on each corpus, not assumed.
- A reranker interface exists (`src/lib/retrieval/rerank.ts`, pass-through by default). Add a real reranker only when evaluation shows a ranking problem that fusion does not fix.
