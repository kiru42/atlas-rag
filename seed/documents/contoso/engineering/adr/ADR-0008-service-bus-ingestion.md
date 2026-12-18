---
title: ADR-0008 — Asynchronous ingestion with Azure Service Bus
lang: en
acl: [group:engineering]
status: accepted
effective_date: 2026-05-20
owner: Architecture Board
---
# ADR-0008 — Asynchronous ingestion with Azure Service Bus

Date: 20 May 2026. Status: accepted.

## Context

Uploading a 200-page PDF inside an HTTP request timed out and blocked web workers.

## Decision

The web application stores the file in Blob Storage and enqueues a job. A separate worker container consumes Azure Service Bus messages, retries with exponential backoff and moves poison messages to the dead-letter queue.

## Consequences

Uploads return immediately. Operators monitor queue depth and dead-lettered messages.
