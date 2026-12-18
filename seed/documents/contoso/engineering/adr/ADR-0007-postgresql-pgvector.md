---
title: ADR-0007 — Use PostgreSQL with pgvector for retrieval
lang: en
acl: [group:engineering]
status: accepted
effective_date: 2026-03-12
owner: Architecture Board
---
# ADR-0007 — Use PostgreSQL with pgvector for retrieval

Date: 12 March 2026. Status: accepted.

## Context

The knowledge assistant needs vector search, keyword search, metadata filtering and per-document permissions. The team already operates PostgreSQL.

## Decision

Store documents, chunks, permissions and embeddings in Azure Database for PostgreSQL Flexible Server with the pgvector extension. Use HNSW indexes for approximate nearest-neighbour search.

## Consequences

One transactional store for content, metadata and access control. A dedicated search platform will be reconsidered above 10 million chunks or if filtering latency becomes a problem.
