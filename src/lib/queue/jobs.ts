/**
 * Creating jobs. Idempotency is enforced by the database:
 *   UNIQUE (organization_id, idempotency_key) + ON CONFLICT DO NOTHING
 * so a double click, a retried HTTP request or two concurrent syncs of the
 * same file can never create two jobs for the same work.
 */
import { getPool } from "@/lib/db/pool";
import { captureTraceContext } from "@/lib/telemetry/tracing";
import type { JobType } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tenant";
import { getQueue } from "./index";

export interface JobSpec {
  organizationId: string;
  type: JobType;
  idempotencyKey: string;
  documentId?: string | null;
  dataSourceId?: string | null;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
}

export interface InsertedJob {
  jobId: string;
  created: boolean;
  type: JobType;
  organizationId: string;
}

/** Inserts the job row inside the caller's transaction (call notifyJobs after commit). */
export async function insertJob(tx: Tx, spec: JobSpec): Promise<InsertedJob> {
  const inserted = await tx.client.query<{ id: string }>(
    `INSERT INTO ingestion_jobs (organization_id, type, document_id, data_source_id, idempotency_key, payload, max_attempts, trace_context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      spec.organizationId,
      spec.type,
      spec.documentId ?? null,
      spec.dataSourceId ?? null,
      spec.idempotencyKey,
      JSON.stringify(spec.payload ?? {}),
      spec.maxAttempts ?? 5,
      JSON.stringify(captureTraceContext()),
    ],
  );
  if (inserted.rows[0])
    return { jobId: inserted.rows[0].id, created: true, type: spec.type, organizationId: spec.organizationId };
  const existing = await tx.client.query<{ id: string }>(
    "SELECT id FROM ingestion_jobs WHERE organization_id = $1 AND idempotency_key = $2",
    [spec.organizationId, spec.idempotencyKey],
  );
  return { jobId: existing.rows[0]!.id, created: false, type: spec.type, organizationId: spec.organizationId };
}

/** Publishes wake-ups for newly created jobs (after the transaction committed). */
export async function notifyJobs(jobs: InsertedJob[]): Promise<void> {
  const queue = getQueue();
  const created = jobs.filter((x) => x.created);
  for (const j of created) {
    await queue.notify({ jobId: j.jobId, organizationId: j.organizationId, type: j.type });
  }
  if (queue.driver === "servicebus") await markJobsPublished(created.map((j) => j.jobId));
}

/**
 * Broker transports: records that the wake-up message of these queued jobs
 * was sent, so the reaper re-publishes only jobs whose message was never sent
 * (src/lib/queue/reaper.ts). The Postgres transport needs no message.
 */
export async function markJobsPublished(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return;
  await getPool("worker").query("SELECT app_mark_jobs_published($1::uuid[])", [jobIds]);
}
