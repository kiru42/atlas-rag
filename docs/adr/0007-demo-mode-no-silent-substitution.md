# ADR 0007 — Two explicit AI modes, no silent provider substitution

- Status: accepted
- Date: 2026-12-18

## Context

The reference app must run on a laptop without credentials, but a demo that quietly fakes an LLM misleads readers, and a production deployment that quietly falls back to fixtures is worse.

## Decision

- `AI_MODE=azure`: Microsoft Foundry / Azure OpenAI deployments (chat + embeddings) through the AI SDK Azure provider; managed identity in Azure (`DefaultAzureCredential`, scope `https://cognitiveservices.azure.com/.default`), API key only for local development.
- `AI_MODE=demo`: a deterministic hashed n-gram embedder (384 dims) plus a tiny, explicit bilingual concept lexicon, and an **extractive** answerer that copies cited sentences verbatim. Both are labelled DEMO in the UI banner, on every answer, in logs and in evaluation runs.
- No third mode, no runtime fallback: a misconfigured Azure deployment fails at startup (Zod config validation) or on the first call.

## Consequences

- Everything except the model calls (ingestion, RLS, retrieval, citations, routing, evaluation, UI) runs and is tested offline.
- Demo answers are intentionally modest; evaluation numbers in demo mode measure the pipeline, not a model.
- Azure mode is implemented against current SDKs but was **not** executed in this repository (no subscription used); see `docs/STATUS.md`.
