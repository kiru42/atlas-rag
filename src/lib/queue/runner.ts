/**
 * Job lifecycle shared by every transport:
 *
 *   start   queued → running, attempts + 1; or running → running when this
 *           worker's own claim (Postgres transport) holds the lock. A job
 *           running elsewhere is skipped: a duplicate message cannot make two
 *           workers process it concurrently.
 *   run     the handler (ingest, sync, delete, re-embed), with a heartbeat
 *           that refreshes `locked_at` so the lease never expires while the
 *           job is alive (only a dead worker's job gets reclaimed)
 *   finish  completed | retry with backoff | failed | dead_lettered — only by
 *           the lock holder, so a worker whose job was reclaimed cannot
 *           overwrite the new run's state
 *
 * Retry policy: retryable errors (throttling, 5xx, network) are retried with
 * exponential backoff + full jitter until max_attempts; PermanentError fails
 * immediately; exhausted retries are dead-lettered and visible in the admin
 * panel, where an operator can re-queue them.
 */
import { randomUUID } from "node:crypto";
import os from "node:os";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { log } from "@/lib/telemetry/logger";
import { restoreTraceContext, withSpan } from "@/lib/telemetry/tracing";
import { computeBackoffMs, isRetryableError, PermanentError, RetryableError } from "./retry";
import type { DeliveredJob, JobOutcome } from "./types";

export class JobCancelledError extends Error {
  constructor() {
    super("job cancelled");
    this.name = "JobCancelledError";
  }
}

export interface JobRow {
  id: string;
  organization_id: string;
  type: string;
  document_id: string | null;
  data_source_id: string | null;
  attempts: number;
  max_attempts: number;
  payload: Record<string, unknown>;
}

export type JobHandler = (job: JobRow) => Promise<void>;

export interface RunnerOptions {
  backoff?: { baseMs: number; maxMs: number };
  random?: () => number;
  /** How often a running job refreshes its lease (`locked_at`). */
  heartbeatMs?: number;
  /**
   * Called once a job ends for good (failed or dead-lettered), so the work it
   * represents can reflect it (e.g. a document no longer shown as pending).
   * Errors are logged, never thrown.
   */
  onFinalFailure?: (job: JobRow, error: string) => Promise<void>;
}

/**
 * A `running` job whose `locked_at` is older than this is considered
 * abandoned (worker crashed) and is reclaimed — by app_claim_jobs() for the
 * Postgres transport, by the reaper for Service Bus (src/lib/queue/reaper.ts).
 */
export const JOB_LEASE_SECONDS = 600;
const HEARTBEAT_MS = 60_000;

const truncate = (s: string) => (s.length > 2000 ? `${s.slice(0, 2000)}…` : s);

export function createJobRunner(handlers: Record<string, JobHandler>, options: RunnerOptions = {}) {
  const backoff = options.backoff ?? { baseMs: 2_000, maxMs: 10 * 60_000 };

  return async function runJob(delivered: DeliveredJob): Promise<JobOutcome> {
    const ctx = workerContext(delivered.organizationId);
    const lock = delivered.claimedBy ?? `${os.hostname()}:${process.pid}:${randomUUID()}`;
    const job = await withTenant("worker", ctx, async ({ client }) => {
      const r = await client.query<JobRow>(
        `UPDATE ingestion_jobs SET status = 'running', attempts = attempts + 1, locked_by = $2, locked_at = now(), last_error = NULL
         WHERE id = $1 AND (status = 'queued' OR (status = 'running' AND locked_by = $3))
         RETURNING id, organization_id, type, document_id, data_source_id, attempts, max_attempts, payload`,
        [delivered.jobId, lock, delivered.claimedBy ?? null],
      );
      return r.rows[0];
    });
    if (!job) return { status: "skipped", reason: "job not runnable (running elsewhere, finished, cancelled or unknown)" };

    const heartbeat = setInterval(() => {
      withTenant("worker", ctx, ({ client }) =>
        client.query("UPDATE ingestion_jobs SET locked_at = now() WHERE id = $1 AND status = 'running' AND locked_by = $2", [
          job.id,
          lock,
        ]),
      ).catch((error) => log.warn("job.heartbeat_failed", { jobId: job.id, error }));
    }, options.heartbeatMs ?? HEARTBEAT_MS);
    heartbeat.unref();

    const handler = handlers[job.type];
    const parent = restoreTraceContext(delivered.traceContext);
    const runHandler = async (): Promise<JobOutcome> => {
      try {
        if (!handler) throw new PermanentError(`no handler for job type ${job.type}`);
        await withSpan(
          "atlas.job",
          {
            "atlas.job.id": job.id,
            "atlas.job.type": job.type,
            "atlas.job.attempt": job.attempts,
            "atlas.org.id": job.organization_id,
          },
          () => handler(job),
          parent,
        );
        await withTenant("worker", ctx, ({ client }) =>
          client.query(
            `UPDATE ingestion_jobs SET status = 'completed', stage = NULL, finished_at = now(), locked_by = NULL
           WHERE id = $1 AND status = 'running' AND locked_by = $2`,
            [job.id, lock],
          ),
        );
        log.info("job.completed", { jobId: job.id, type: job.type, attempt: job.attempts });
        return { status: "completed" };
      } catch (error) {
        const message = truncate((error as Error).message ?? String(error));
        if (error instanceof JobCancelledError) {
          log.info("job.cancelled", { jobId: job.id });
          return { status: "skipped", reason: "cancelled" };
        }
        const retryable = isRetryableError(error) && job.attempts < job.max_attempts;
        if (retryable) {
          // Never sooner than the service asked (Retry-After too long to wait in-process).
          const retryAfterMs = error instanceof RetryableError ? (error.retryAfterMs ?? 0) : 0;
          const delayMs = Math.max(computeBackoffMs(job.attempts, backoff, options.random), retryAfterMs);
          await withTenant("worker", ctx, ({ client }) =>
            client.query(
              `UPDATE ingestion_jobs SET status = 'queued', run_after = now() + make_interval(secs => $2::double precision / 1000),
                    last_error = $3, locked_by = NULL, published_at = NULL WHERE id = $1 AND status = 'running' AND locked_by = $4`,
              [job.id, delayMs, message, lock],
            ),
          );
          log.warn("job.retry_scheduled", { jobId: job.id, attempt: job.attempts, delayMs, error: message });
          return { status: "retry", delayMs, error: message };
        }
        const status = error instanceof PermanentError ? "failed" : "dead_lettered";
        await withTenant("worker", ctx, ({ client }) =>
          client.query(
            `UPDATE ingestion_jobs SET status = $2, last_error = $3, finished_at = now(), locked_by = NULL
           WHERE id = $1 AND status = 'running' AND locked_by = $4`,
            [job.id, status, message, lock],
          ),
        );
        log.error(`job.${status}`, { jobId: job.id, type: job.type, attempt: job.attempts, error: message });
        await options
          .onFinalFailure?.(job, message)
          .catch((e) => log.error("job.final_failure_hook_failed", { jobId: job.id, error: e }));
        return { status, error: message };
      }
    };
    try {
      return await runHandler();
    } finally {
      clearInterval(heartbeat);
    }
  };
}

/** Called by handlers between stages: honours cancellation and records progress. */
export async function setJobStage(job: JobRow, stage: string, progress: Record<string, unknown> = {}): Promise<void> {
  const r = await withTenant("worker", workerContext(job.organization_id), ({ client }) =>
    client.query<{ status: string }>(
      `UPDATE ingestion_jobs SET stage = $2, progress = progress || $3::jsonb WHERE id = $1 RETURNING status`,
      [job.id, stage, JSON.stringify(progress)],
    ),
  );
  if (r.rows[0]?.status === "cancelled") throw new JobCancelledError();
}
