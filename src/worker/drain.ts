/**
 * Synchronous queue draining for scripts and tests: claim due jobs and run
 * them until none are left. Uses exactly the same claim function and runner
 * as the long-running worker.
 */
import { getPool } from "@/lib/db/pool";
import { JOB_LEASE_SECONDS } from "@/lib/queue/runner";
import type { JobOutcome, JobRunner } from "@/lib/queue/types";

export async function drainJobs(
  run: JobRunner,
  opts: { maxRounds?: number; includeDelayed?: boolean } = {},
): Promise<JobOutcome[]> {
  const outcomes: JobOutcome[] = [];
  for (let round = 0; round < (opts.maxRounds ?? 50); round++) {
    const { rows } = await getPool("worker").query<{
      id: string;
      organization_id: string;
      type: never;
      trace_context: Record<string, string>;
    }>("SELECT id, organization_id, type, trace_context FROM app_claim_jobs($1, $2, $3)", ["drain", 16, JOB_LEASE_SECONDS]);
    if (rows.length === 0) break;
    for (const row of rows) {
      outcomes.push(
        await run({
          jobId: row.id,
          organizationId: row.organization_id,
          type: row.type,
          traceContext: row.trace_context,
          claimedBy: "drain",
        }),
      );
    }
  }
  return outcomes;
}
