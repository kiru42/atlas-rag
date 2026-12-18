/**
 * Queue abstraction.
 *
 * The `ingestion_jobs` row is the single source of truth for a job (status,
 * attempts, stage, errors). A queue transport only answers "which job should
 * a worker run now?":
 *   - PostgresJobQueue: workers poll the table (FOR UPDATE SKIP LOCKED).
 *     Zero extra infrastructure — local mode, small deployments.
 *   - ServiceBusJobQueue: Azure Service Bus delivers wake-up messages, with
 *     scheduled redelivery for backoff and a dead-letter sub-queue.
 * Switching transport does not change job semantics or the admin UI.
 */
import type { JobType } from "@/lib/db/schema";

export interface QueueMessage {
  jobId: string;
  organizationId: string;
  type: JobType;
}

export interface DeliveredJob extends QueueMessage {
  traceContext: Record<string, string>;
  /**
   * Postgres transport: the `locked_by` value app_claim_jobs() wrote when this
   * worker claimed the row. Absent for broker deliveries (Service Bus), which
   * may start only a `queued` job.
   */
  claimedBy?: string;
}

export type JobOutcome =
  | { status: "completed" }
  | { status: "retry"; delayMs: number; error: string }
  | { status: "failed"; error: string } // permanent error, not retried
  | { status: "dead_lettered"; error: string } // retries exhausted
  | { status: "skipped"; reason: string }; // already finished, cancelled, unknown

export type JobRunner = (job: DeliveredJob) => Promise<JobOutcome>;

export interface ConsumeOptions {
  concurrency: number;
  signal: AbortSignal;
}

export interface JobQueue {
  readonly driver: "postgres" | "servicebus";
  /** Publish a wake-up for a committed job row. No-op for the Postgres driver. */
  notify(message: QueueMessage, delayMs?: number): Promise<void>;
  /** Process jobs until `signal` aborts. */
  consume(run: JobRunner, options: ConsumeOptions): Promise<void>;
  close(): Promise<void>;
}
