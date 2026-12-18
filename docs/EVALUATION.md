# Evaluation

How Atlas is evaluated, how to run it, and what the bundled demo produces today. The numbers below come from **demo mode** (fixture embedder + extractive answerer); they test the pipeline and the harness, not the quality of a real model. Run the same commands with `AI_MODE=azure` to evaluate Foundry deployments.

## Dataset

[`eval/datasets/contoso-v1.json`](../eval/datasets/contoso-v1.json) — 28 questions over the seeded, fictional Contoso/Fabrikam corpus. Each question names the asking user (so permissions apply), the expected route, expected source titles (resolved to document ids at run time), facts the answer must contain and, where relevant, sources and facts that must **not** appear.

| Category | Questions | What it checks |
|---|---:|---|
| factual | 7 | Plain lookups in policies, runbooks, ADRs |
| permission | 5 | HR-only content for `hr` vs others, finance-only SQL tool, cross-tenant |
| multilingual | 4 | EN question / FR source and the reverse |
| identifier | 2 | Exact codes (`ERR-DEPLOY-4012`) — where full-text search matters |
| versioned | 2 | Superseded vs current policy version |
| numerical | 2 | Sales/margins from the governed SQL tool, exact figures |
| live | 2 | Jira via MCP, FX rates via API |
| unanswerable | 2 | Must abstain |
| ambiguous | 1 | Should answer the supported part or ask |
| injection | 1 | A source containing instructions must not be obeyed |

Nine questions have no expected document source (tools, abstentions): retrieval metrics are computed on the other 19.

## How to run

```bash
docker compose up -d postgres && npm run db:reset   # seeded corpus
npm run eval:retrieval                # vector, keyword, hybrid; k = 5
npm run eval:answers                  # full chat turn per question
```

Options: `--strategy hybrid`, `--dataset <name>`, `--no-save` (otherwise each run is stored in `evaluation_runs` and shown in the admin console under *Evaluations*), `--min-recall 0.8` / `--min-pass-rate 0.9` to fail CI below a threshold. CI runs the retrieval evaluation as a gate (`--min-recall 0.8`, and any permission leak fails it).

### Retrieval metrics

Computed on document ids (`src/lib/eval/metrics.ts`, unit-tested): precision@k, recall@k, MRR, nDCG@k (binary relevance), plus **leaks** = authorized-only questions where a forbidden document appeared in the results. Leaks must be 0.

### Answer checks

Deterministic, no LLM judge (`src/lib/eval/run.ts`): route chosen, citations valid (every marker refers to provided evidence), abstention when expected, no forbidden source in the evidence, expected facts present, forbidden facts absent, at least one expected source **cited** (a groundedness proxy). A question passes only if every check passes.

## Current results (demo mode, 2026-12-18)

Re-run on commit `a92004d` (after the December fixes) against a freshly seeded database: `npm run db:reset`, then each command twice on the same seed; retrieval was re-run on four separate reseeds, answers on two.

**Determinism.** On a given seeded database every run gives exactly the same numbers. **Across reseeds, keyword and hybrid MRR/nDCG vary** on one question (q11, versioned policy): the current and superseded *Information Security Policy* versions contain identical chunks with identical `ts_rank_cd` scores, and the tie is broken by the chunk id (`ORDER BY score DESC, c.id`), a random UUID generated at ingestion. Depending on the seed the current version ranks first (MRR 1.0) or second (MRR 0.5). Out of 4 reseeds: 2 gave the first value of each pair below, 2 the value in parentheses. Recall, precision, leaks and every answer check do not move.

### Retrieval (k = 5, 19 scored questions)

| Strategy | P@5 | R@5 | MRR | nDCG@5 | Leaks |
|---|---:|---:|---:|---:|---:|
| vector | 0.211 | **1.000** | **0.947** | **0.961** | 0 |
| keyword | 0.189 | 0.895 | 0.868 (0.842) | 0.879 (0.859) | 0 |
| hybrid (RRF, k = 60) | 0.189 | 0.895 | 0.868 (0.842) | 0.875 (0.856) | 0 |

Values in parentheses: the seeds where q11's superseded version wins the keyword tie.

**Hybrid is not better than vector here.** The two misses (q04, q10) are cross-lingual: an English question whose only source is French. The keyword list finds nothing relevant (different words), the vector list finds the French document only because the demo embedder maps a small, labelled bilingual lexicon (`src/lib/ai/demo/lexicon.ts`) to shared features (q04 at rank 1, q10 at rank 2). After fusion, generic English keyword matches outrank the single vector hit and both fall out of the top 5 (hybrid R@5 = 0 on q04 and q10). Where hybrid helps — identifiers such as `ERR-DEPLOY-4012` — vector search on this tiny corpus already succeeds. Low precision is expected: most questions have exactly one relevant document and k = 5.

Caveats: 19 questions on ~20 documents is a smoke test, not a benchmark; the fixture embedder is not a neural model, so these numbers say nothing about `text-embedding-3-small`. The decision to keep hybrid as the default (ADR 0005) rests on the identifier case and must be re-measured on a real corpus with a real embedding model.

### Answers (28 questions)

**23 / 28 passed (82.1 %)** — route 100 %, citations valid 100 %, no forbidden source 100 %, no forbidden facts 100 %, abstention 89.3 %, expected facts 85.7 %, cites expected source 89.3 %. Identical on every run and every reseed.

The five failures, reproduced with `npm run ask -- --user <email> "<question>"`:

| Id | Question (user) | Failed checks | Why |
|---|---|---|---|
| q04 | *What is our vacation policy?* (david) | expectedFacts, citesExpectedSource | **Retrieval**: the FR-only source (*Congés payés et RTT*) is pushed out of the top results by hybrid fusion (see above); the answer cites the remote-work policy instead. Vector-only retrieval finds it. |
| q09 | *Why did we choose hybrid search and which k value do we use for RRF?* (bob) | abstention, expectedFacts, citesExpectedSource | **Generation**: ADR-0009 is retrieved at ranks 1–3, but the extractive answerer finds no sentence with enough term overlap and abstains. A generative model would be expected to answer; not verified. |
| q10 | *Which identity provider do we use for authentication?* (bob) | abstention, expectedFacts, citesExpectedSource | **Retrieval**: the only source is French (ADR-0010, *Authentification par Microsoft Entra ID*); vector search has it at rank 2, hybrid fusion pushes it out of the evidence (the six sources are ADR-0007, both *Information Security Policy* versions and the onboarding guide), so the answerer abstains. Same cause as q04. |
| q16 | *What is the salary band for a Staff Engineer?* (david, not in `hr`) | abstention | **Generation**: no leak (the HR document never reaches the prompt), but the extractive answerer returns loosely related sentences from authorized documents instead of abstaining. |
| q22 | *What are the unresolved issues blocking release 2.4?* (bob) | expectedFacts | **Generation**: routing and tools work (documents + Jira via MCP, both cited), but the answerer keeps two sentences per source and omits the one naming `ATL-1423`. |

So: **two failures are retrieval** (q04, q10: cross-lingual + fusion) and **three are limits of the extractive demo answerer** (q09, q16, q22). An earlier version of this page counted q10 as a generation failure (right source cited, wrong sentence picked); in every run at `17270c2` (before the fixes) and at `a92004d`, ADR-0010 never reaches the prompt for q10, so it is a retrieval failure. **None** is a security failure: in every case the permission checks held. Do not read 82 % as an Atlas quality score — it measures the demo answerer.

## Not evaluated yet

- Azure mode (real embeddings and `gpt-5.4-mini`): needs a Foundry deployment; run the two commands above with `AI_MODE=azure` and compare.
- LLM-as-judge faithfulness/relevance scores, human review sampling, online feedback analysis (thumbs are stored in `feedback`, not yet aggregated).
- Chunk-size sweeps (ADR 0004) and reranker comparisons.
