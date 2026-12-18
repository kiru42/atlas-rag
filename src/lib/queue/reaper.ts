/**
 * Service Bus mode: re-publish wake-up messages for LOST work only.
 *
 *   - a queued job whose message was never sent (crash or broker error
 *     between the database commit and the send: `published_at IS NULL`);
 *   - a running job whose lease expired (its worker died: no heartbeat for
 *     JOB_LEASE_SECONDS) — put back to `queued`, then published.
 *
 * A healthy backlog (published messages waiting in the broker) is left
 * alone: re-publishing it would inflate the queue length that drives
 * autoscaling, and deliver duplicates. The Postgres transport needs no
 * reaper: app_claim_jobs() reclaims expired leases itself.
 */
import { getPool } from "@/lib/db/pool";
import { markJobsPublished } from "./jobs";
import { JOB_LEASE_SECONDS } from "./runner";
import type { JobQueue } from "./types";

/** A queued job that has not been published this long after it became due is considered lost. */
const UNPUBLISHED_GRACE_SECONDS = 120;

export async function republishLostJobs(queue: JobQueue): Promise<number> {
  if (queue.driver !== "servicebus") return 0;
  const { rows } = await getPool("worker").query<{ id: string; organization_id: string; type: never }>(
    "SELECT id, organization_id, type FROM app_jobs_to_republish($1, $2)",
    [UNPUBLISHED_GRACE_SECONDS, JOB_LEASE_SECONDS],
  );
  for (const j of rows) {
    await queue.notify({ jobId: j.id, organizationId: j.organization_id, type: j.type });
    await markJobsPublished([j.id]);
  }
  return rows.length;
}
