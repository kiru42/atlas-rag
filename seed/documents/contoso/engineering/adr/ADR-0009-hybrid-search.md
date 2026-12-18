---
title: ADR-0009 — Hybrid search with Reciprocal Rank Fusion
lang: en
acl: [group:engineering]
status: accepted
effective_date: 2026-09-02
owner: Architecture Board
---
# ADR-0009 — Hybrid search with Reciprocal Rank Fusion

Date: 2 September 2026. Status: accepted.

## Context

Vector search missed exact identifiers such as error codes (ERR-DEPLOY-4012) and ticket keys (ATL-1423). Keyword search missed paraphrases.

## Decision

Run vector search and PostgreSQL full-text search in parallel and merge the two rankings with Reciprocal Rank Fusion, k = 60.

## Consequences

Better recall for identifiers and paraphrases. Two queries per question instead of one.
