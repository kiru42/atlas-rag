-- 0005 — The only cross-tenant operations, as narrow SECURITY DEFINER functions.
--
-- Runtime roles are always confined to one tenant by RLS. A few operations
-- legitimately happen *before* a tenant is known (login) or *across* tenants
-- (a worker claiming the next due job). Instead of giving the roles BYPASSRLS,
-- each such operation is a function that runs as the owner, returns the
-- minimum columns, and is executable only by the role that needs it.

-- Login: which memberships does this identity have? (web role)
CREATE OR REPLACE FUNCTION app_resolve_login(p_email text, p_external_id text DEFAULT NULL)
RETURNS TABLE (user_id uuid, display_name text, organization_id uuid, organization_slug text,
               organization_name text, role text, groups text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.display_name, o.id, o.slug, o.name, m.role, m.groups
  FROM users u
  JOIN organization_members m ON m.user_id = u.id
  JOIN organizations o ON o.id = m.organization_id
  WHERE (p_external_id IS NOT NULL AND u.external_id = p_external_id)
     OR (p_external_id IS NULL AND u.email = lower(p_email))
  ORDER BY o.slug
$$;
REVOKE ALL ON FUNCTION app_resolve_login(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_resolve_login(text, text) TO atlas_app_role;

-- Queue claim for the Postgres-backed queue (worker role).
--  * FOR UPDATE SKIP LOCKED lets N workers poll concurrently without blocking.
--  * Jobs stuck in `running` longer than the visibility timeout (crashed
--    worker) are claimed again. `attempts` is incremented when the job actually
--    starts (src/lib/queue/runner.ts), so a poison job still ends up
--    dead-lettered after max_attempts.
CREATE OR REPLACE FUNCTION app_claim_jobs(p_worker text, p_limit integer, p_visibility_seconds integer)
RETURNS TABLE (id uuid, organization_id uuid, type text, attempts integer, max_attempts integer, trace_context jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE ingestion_jobs j
     SET status = 'running', locked_by = p_worker, locked_at = now()
   WHERE j.id IN (
     SELECT c.id FROM ingestion_jobs c
      WHERE (c.status = 'queued' AND c.run_after <= now())
         OR (c.status = 'running' AND c.locked_at < now() - make_interval(secs => p_visibility_seconds))
      ORDER BY c.run_after
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
   )
  RETURNING j.id, j.organization_id, j.type, j.attempts, j.max_attempts, j.trace_context
$$;
REVOKE ALL ON FUNCTION app_claim_jobs(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_claim_jobs(text, integer, integer) TO atlas_worker_role;

-- Service Bus mode: queued jobs whose wake-up message may have been lost
-- (e.g. the broker was unreachable right after the database commit).
-- The worker re-publishes them; duplicates are harmless because job state
-- lives in ingestion_jobs and the runner ignores finished jobs.
CREATE OR REPLACE FUNCTION app_stale_queued_jobs(p_older_than_seconds integer)
RETURNS TABLE (id uuid, organization_id uuid, type text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT j.id, j.organization_id, j.type FROM ingestion_jobs j
  WHERE j.status = 'queued' AND j.run_after < now() - make_interval(secs => p_older_than_seconds)
  ORDER BY j.run_after LIMIT 500
$$;
REVOKE ALL ON FUNCTION app_stale_queued_jobs(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_stale_queued_jobs(integer) TO atlas_worker_role;

-- Scheduler: data sources whose sync interval elapsed and that have no sync in
-- flight (worker role).
CREATE OR REPLACE FUNCTION app_due_data_sources()
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.organization_id
  FROM data_sources s
  WHERE s.status = 'active'
    AND s.sync_interval_minutes IS NOT NULL
    AND (s.last_synced_at IS NULL OR s.last_synced_at < now() - make_interval(mins => s.sync_interval_minutes))
    AND NOT EXISTS (
      SELECT 1 FROM ingestion_jobs j
      WHERE j.data_source_id = s.id AND j.type = 'sync_source' AND j.status IN ('queued', 'running')
    )
$$;
REVOKE ALL ON FUNCTION app_due_data_sources() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_due_data_sources() TO atlas_worker_role;

-- Retention: organizations with a retention policy (worker role).
CREATE OR REPLACE FUNCTION app_organizations_with_retention()
RETURNS TABLE (id uuid, retention_days integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id, o.retention_days FROM organizations o WHERE o.retention_days IS NOT NULL
$$;
REVOKE ALL ON FUNCTION app_organizations_with_retention() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_organizations_with_retention() TO atlas_worker_role;
