-- 0008 — Service Bus mode: re-publish only LOST work, never a healthy backlog.
--
-- 0005's app_stale_queued_jobs() returned every job queued for more than N
-- seconds. During a large catch-up that is every waiting job: the worker
-- re-published all of them each minute, inflating the broker queue (which
-- drives KEDA autoscaling) and delivering duplicates.
--
-- A job needs a new message in exactly two cases:
--   * its wake-up was never sent (crash or broker error between the database
--     commit and the send): `published_at IS NULL`, and it is due;
--   * the worker running it died: `running` with an expired lease. Workers
--     refresh `locked_at` (heartbeat) while a job runs, so a stale `locked_at`
--     means nobody is working on it. Such jobs are put back to `queued`.

ALTER TABLE ingestion_jobs ADD COLUMN published_at timestamptz;

DROP FUNCTION app_stale_queued_jobs(integer);

CREATE OR REPLACE FUNCTION app_jobs_to_republish(p_unpublished_seconds integer, p_lease_seconds integer)
RETURNS TABLE (id uuid, organization_id uuid, type text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH reclaimed AS (
    UPDATE ingestion_jobs j
       SET status = 'queued', locked_by = NULL, published_at = NULL, run_after = now()
     WHERE j.id IN (
       SELECT s.id FROM ingestion_jobs s
        WHERE s.status = 'running' AND s.locked_at < now() - make_interval(secs => p_lease_seconds)
        ORDER BY s.locked_at LIMIT 500
        FOR UPDATE SKIP LOCKED
     )
    RETURNING j.id, j.organization_id, j.type
  )
  SELECT r.id, r.organization_id, r.type FROM reclaimed r
  UNION ALL
  (SELECT q.id, q.organization_id, q.type FROM ingestion_jobs q
    WHERE q.status = 'queued' AND q.published_at IS NULL
      AND q.run_after < now() - make_interval(secs => p_unpublished_seconds)
    ORDER BY q.run_after LIMIT 500)
$$;
REVOKE ALL ON FUNCTION app_jobs_to_republish(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_jobs_to_republish(integer, integer) TO atlas_worker_role;

-- Records that a wake-up message was handed to the broker (web enqueues,
-- worker re-publishes and schedules retries). Only touches queued jobs.
CREATE OR REPLACE FUNCTION app_mark_jobs_published(p_ids uuid[])
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE ingestion_jobs SET published_at = now() WHERE id = ANY(p_ids) AND status = 'queued'
$$;
REVOKE ALL ON FUNCTION app_mark_jobs_published(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_mark_jobs_published(uuid[]) TO atlas_app_role, atlas_worker_role;
