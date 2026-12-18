# ADR 0008 — No shared caching of permission-dependent pages

- Status: accepted
- Date: 2026-12-18

## Context

Next.js 16 offers Cache Components (`cacheComponents`, `use cache`). Every Atlas page and API response depends on the caller's identity, tenant and document ACLs, and ACLs can change between two requests.

## Decision

- `cacheComponents: false` in `next.config.ts`; all routes are dynamic.
- Nothing derived from documents is cached across users. The only caches are per-process and identity-free (configuration, provider clients).

## Consequences

- Simpler correctness: a revocation applies on the next request.
- If a cache becomes necessary (measured latency problem), its key must include the tenant, the principal set and an ACL version, and invalidation must follow permission changes — design that explicitly rather than enabling a framework default.
