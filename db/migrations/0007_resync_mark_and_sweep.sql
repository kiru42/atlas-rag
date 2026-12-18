-- 0007 — Deletion detection after a full re-enumeration (resync).
--
-- An incremental feed (Microsoft Graph delta) reports deletions. When its
-- token expires (HTTP 410 Gone), the source restarts a FULL enumeration that
-- lists what exists and says nothing about what was deleted meanwhile. The
-- sync engine stamps every document seen by that enumeration with the resync
-- id; when the last page has been processed it deletes the documents of the
-- data source that were not stamped (src/lib/connectors/sync.ts).

ALTER TABLE documents ADD COLUMN last_seen_resync uuid;
