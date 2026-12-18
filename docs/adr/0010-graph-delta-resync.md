# ADR 0010 — Microsoft Graph delta: resync after 410 Gone, documented `Prefer` set

- Status: accepted
- Date: 2026-12-18

## Context

The SharePoint/OneDrive connector syncs with `GET /drives/{id}/root/delta`; the `@odata.deltaLink` is the checkpoint. Two gaps:

1. **Expired token.** "There may be cases when the service can't provide a list of changes for a given token (for example, if a client tries to reuse an old token after being disconnected for a long time …). In these cases the service returns an HTTP 410 Gone error … and a Location header containing a new nextLink that starts a fresh delta enumeration from scratch. After finishing the full enumeration, compare the returned items with your local state" ([driveItem: delta](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0)). Atlas treated 410 like any 4xx: the sync job failed permanently, every following run failed the same way, and the source never synced again.
2. **Headers.** Atlas sent `Prefer: deltashowsharingchanges` alone. The same page: "The use of Prefer: deltashowsharingchanges header requires you to use Prefer: deltashowremovedasdeleted and Prefer: deltatraversepermissiongaps. These header values can be joined together in a single header".

## Decision

- `Prefer: deltashowremovedasdeleted, deltatraversepermissiongaps, deltashowsharingchanges` on every delta call. Permission-only changes matter to Atlas (a revocation must reach the index), so the preference is kept rather than dropped, with the two values Graph requires.
- `httpJson` raises `GoneError` (with the `Location` header) on 410. The connector restarts from `Location` (or from the drive root when absent) under a new **resync id**, at most once per run.
- Mark and sweep (migration `0007_resync_mark_and_sweep.sql`): every page of the fresh enumeration carries `resync: { id, complete }`; the sync engine stamps the documents it sees (`documents.last_seen_resync`) and, after the page that completes the enumeration, deletes the source's documents not stamped with that id. "Deleted while the token was expired" therefore becomes "deleted in Atlas".
- Cursor consistency: mid-resync checkpoints are `{ deltaLink: <nextLink>, resyncId }`, so an interrupted resync resumes with the same id; the final checkpoint is the new `deltaLink` alone. The sweep runs only when every item of the final page succeeded (a partial page keeps the previous checkpoint and deletes nothing).

## Consequences

- Fixture tests: 410 restart from `Location`, restart from the root without `Location`, resume with the same id, `Prefer` value (`tests/unit/connectors-and-tools.test.ts`); integration tests on PostgreSQL: an item deleted while the token was expired is deleted after the resync, and nothing is deleted while a resync is incomplete (`tests/integration/sync-and-migration.test.ts`).
- A resync downloads every file again (the engine fetches content for each upserted item; unchanged bytes do not create a new version or new embeddings thanks to the idempotent ingest key). Expensive on large drives, but rare.
- `resyncChangesUploadDifferences` needs no special handling: Atlas never writes to the source.
- Graph also notes: "In order to process permissions correctly your application will need to request Sites.FullControl.All permissions." Whether `Sites.Selected` with a `fullcontrol` grant on the indexed sites is enough is **not verified** (no live tenant here); `docs/STATUS.md` lists it.
