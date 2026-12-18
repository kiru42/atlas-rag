# ADR 0004 — Chunking defaults are starting points, measured per corpus

- Status: accepted
- Date: 2026-12-18

## Context

There is no universal optimal chunk size. Too small loses context and multiplies near-duplicate hits; too large dilutes the embedding and wastes prompt tokens. The right value depends on the documents, the questions, the embedding model and the reranker.

## Decision

Starting configurations per document type (`src/lib/ingestion/defaults.ts`):

| Type | Strategy | maxTokens | overlap | Why |
|---|---|---|---|---|
| Markdown, HTML, DOCX | `markdown` (heading-aware) | 400 | 60 | sections are natural units; heading path is kept as metadata and prefixed to the embedding input |
| PDF | `recursive`, page-bounded | 350 | 50 | headings are unreliable after extraction; page numbers are kept for citations |
| Plain text | `recursive` | 400 | 60 | separators: paragraphs → lines → sentences → words |
| CSV | `recursive` | 300 | 0 | rows are atomic |

Also available: `fixed-token` (baseline for comparisons) and `parent-child` (small children are searched, the parent section is given to the model).

Tokens are counted with `cl100k_base` (the tokenizer of the `text-embedding-3-*` models); generation budgets keep a safety margin because newer chat models use `o200k_base`.

The embedding input is `title + heading path + chunk text` (`buildEmbeddingInput`), so a chunk like "Three days per week" still carries "Remote Work Policy > Eligibility".

## Consequences

- Defaults are documented as hypotheses. To change them: override `ingestion_rules.chunking` on a data source, re-sync, compare `npm run eval:retrieval` runs. Keep the change only if the metrics on *your* evaluation set improve.
- Changing chunking changes chunk ids and embeddings: it is a re-index, not a configuration toggle.
- An automated chunking sweep is not implemented (see `docs/STATUS.md`).
