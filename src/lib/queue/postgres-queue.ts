/**
 * Postgres-backed queue: workers poll `ingestion_jobs` through the
 * app_claim_jobs() SECURITY DEFINER function (FOR UPDATE SKIP LOCKED).
 *
 * Backpressure is natural: a worker only claims as many jobs as it has free
 * slots. Polling backs off while the queue is empty.
 */
import os from "node:os";
import { getPool } from "@/lib/db/pool";
import { log } from "@/lib/telemetry/logger";
import { JOB_LEASE_SECONDS } from "./runner";
import type { ConsumeOptions, JobQueue, JobRunner, QueueMessage } from "./types";

export class PostgresJobQueue implements JobQueue {
  readonly driver = "postgres" as const;
  private readonly workerId = `${os.hostname()}:${process.pid}`;

  constructor(private readonly opts: { pollMs?: number; maxPollMs?: number; visibilityTimeoutSeconds?: number } = {}) {}

  async notify(_message: QueueMessage): Promise<void> {
    // Nothing to publish: the committed row *is* the message.
  }

  async consume(run: JobRunner, { concurrency, signal }: ConsumeOptions): Promise<void> {
    const minPoll = this.opts.pollMs ?? 500;
    const maxPoll = this.opts.maxPollMs ?? 5_000;
    const inFlight = new Set<Promise<unknown>>();
    let idle = minPoll;

    while (!signal.aborted) {
      const free = concurrency - inFlight.size;
      let claimed = 0;
      if (free > 0) {
        try {
          const { rows } = await getPool("worker").query<{
            id: string;
            organization_id: string;
            type: QueueMessage["type"];
            trace_context: Record<string, string>;
          }>("SELECT id, organization_id, type, trace_context FROM app_claim_jobs($1, $2, $3)", [
            this.workerId,
            free,
            this.opts.visibilityTimeoutSeconds ?? JOB_LEASE_SECONDS,
          ]);
          claimed = rows.length;
          for (const row of rows) {
            const p = run({
              jobId: row.id,
              organizationId: row.organization_id,
              type: row.type,
              traceContext: row.trace_context,
              claimedBy: this.workerId,
            })
              .catch((error) => log.error("queue.run_failed", { jobId: row.id, error }))
              .finally(() => inFlight.delete(p));
            inFlight.add(p);
          }
        } catch (error) {
          log.error("queue.claim_failed", { error });
        }
      }
      idle = claimed > 0 ? minPoll : Math.min(maxPoll, idle * 2);
      await Promise.race([
        new Promise((r) => setTimeout(r, claimed > 0 ? 50 : idle)),
        ...(inFlight.size >= concurrency ? [Promise.race(inFlight)] : []),
      ]);
    }
    await Promise.allSettled(inFlight);
  }

  async close(): Promise<void> {}
}
