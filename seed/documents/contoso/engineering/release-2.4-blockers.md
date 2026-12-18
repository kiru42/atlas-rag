---
title: Release 2.4 — Blockers and Go/No-Go
lang: en
acl: [group:engineering]
status: current
effective_date: 2026-12-10
owner: Release Management
---
# Release 2.4 — Blockers and Go/No-Go

Release 2.4 introduces hybrid search and the new administration panel. Target release date: 20 January 2027. Go/no-go meeting: 13 January 2027.

## Open blockers

### ATL-1423 — SSO login loop on Safari

Priority P1. Users on Safari 19 are redirected endlessly after Entra ID sign-in because a cookie is rejected. Owner: Identity team. Status: open.

### ATL-1431 — Worker memory growth on large PDFs

Priority P1. The ingestion worker memory grows above 2 GB when processing PDFs larger than 50 MB, and the container is restarted. Owner: Platform team. Status: open. Workaround: limit uploads to 25 MB until the fix ships.

### ATL-1440 — Missing French translations in the admin panel

Priority P2. About 40 labels of the evaluation dashboard are not translated. Owner: Frontend team. Status: in progress.

## Resolved

- ATL-1398 — Duplicate chunks after re-upload. Fixed by content hashing (resolved on 2 December 2026).

## Go/no-go criteria

All P1 issues must be resolved. P2 issues may ship with a documented workaround.
