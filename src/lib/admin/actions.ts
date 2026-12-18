"use server";
/**
 * Admin server actions. Every action re-checks the caller (requireAdmin
 * reloads role/groups from the database), validates its input with Zod,
 * runs inside the caller's tenant (RLS) and writes an audit log entry.
 * Long work is never done inline: it is enqueued for the worker.
 */
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { tenantContextFor } from "@/lib/auth/principal";
import { requireAdmin } from "@/lib/auth/session";
import { withTenant } from "@/lib/db/tenant";
import { evaluateRetrieval, loadDataset, saveRuns } from "@/lib/eval/run";
import { averageMetrics } from "@/lib/eval/metrics";
import { insertJob, notifyJobs, type InsertedJob } from "@/lib/queue/jobs";
import type { RetrievalStrategy } from "@/lib/retrieval/retrieve";

const uuid = z.uuid();
const principalList = z
  .string()
  .transform((s) =>
    s
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().regex(/^(org:all|group:[A-Za-z0-9._@-]+|user:[0-9a-f-]{36})$/)).min(1));

async function audit(
  tx: { client: { query: (sql: string, params: unknown[]) => Promise<unknown> } },
  orgId: string,
  userId: string,
  action: string,
  targetType: string,
  targetId: string,
  details: Record<string, unknown> = {},
) {
  await tx.client.query(
    "INSERT INTO audit_logs (organization_id, actor_user_id, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5, $6)",
    [orgId, userId, action, targetType, targetId, JSON.stringify(details)],
  );
}

/** Soft-deletes a document: content leaves the index in the worker job, immediately invisible to retrieval. */
export async function deleteDocumentAction(formData: FormData): Promise<void> {
  const p = await requireAdmin();
  const documentId = uuid.parse(formData.get("documentId"));
  const job = await withTenant("app", tenantContextFor(p, { adminScreen: true }), async (tx) => {
    const j = await insertJob(tx, {
      organizationId: p.organizationId,
      type: "delete_document",
      documentId,
      idempotencyKey: `delete:${documentId}:${Date.now()}`,
    });
    await audit(tx, p.organizationId, p.userId, "document.delete_requested", "document", documentId);
    return j;
  });
  await notifyJobs([job]);
  revalidatePath("/admin/documents");
}

/**
 * Replaces a document's ACL. Effective on the next query (no re-embedding:
 * permissions are joined at query time, never baked into vectors).
 * Note: for connector-managed documents the next sync re-applies the
 * source system's ACL, which stays the source of truth.
 */
export async function updatePermissionsAction(formData: FormData): Promise<void> {
  const p = await requireAdmin();
  const documentId = uuid.parse(formData.get("documentId"));
  const principals = principalList
    .parse(formData.get("principals"))
    .map((x) => (x === "org:all" ? `org:${p.organizationId}` : x));
  await withTenant("app", tenantContextFor(p, { adminScreen: true }), async (tx) => {
    await tx.client.query("DELETE FROM document_permissions WHERE document_id = $1", [documentId]);
    await tx.client.query(
      "INSERT INTO document_permissions (organization_id, document_id, principal) SELECT $1, $2, unnest($3::text[])",
      [p.organizationId, documentId, principals],
    );
    await audit(tx, p.organizationId, p.userId, "document.permissions_changed", "document", documentId, { principals });
  });
  revalidatePath("/admin/documents");
}

export async function syncSourceAction(formData: FormData): Promise<void> {
  const p = await requireAdmin();
  const dataSourceId = uuid.parse(formData.get("dataSourceId"));
  const job = await withTenant("app", tenantContextFor(p, { adminScreen: true }), async (tx) => {
    // One sync per source per minute: double clicks collapse into one job.
    const minute = new Date().toISOString().slice(0, 16);
    const j = await insertJob(tx, {
      organizationId: p.organizationId,
      type: "sync_source",
      dataSourceId,
      idempotencyKey: `sync:${dataSourceId}:${minute}`,
      maxAttempts: 3,
    });
    await audit(tx, p.organizationId, p.userId, "source.sync_requested", "data_source", dataSourceId);
    return j;
  });
  await notifyJobs([job]);
  revalidatePath("/admin/jobs");
}

/** Re-queues a failed or dead-lettered job (same row, attempts reset). */
export async function retryJobAction(formData: FormData): Promise<void> {
  const p = await requireAdmin();
  const jobId = uuid.parse(formData.get("jobId"));
  const job = await withTenant("app", tenantContextFor(p, { adminScreen: true }), async (tx) => {
    const r = await tx.client.query<{ type: InsertedJob["type"] }>(
      `UPDATE ingestion_jobs SET status = 'queued', attempts = 0, run_after = now(), last_error = NULL, locked_by = NULL, locked_at = NULL, finished_at = NULL, updated_at = now()
       WHERE id = $1 AND status IN ('failed', 'dead_lettered', 'cancelled') RETURNING type`,
      [jobId],
    );
    await audit(tx, p.organizationId, p.userId, "job.retried", "ingestion_job", jobId);
    return r.rows[0]
      ? ({ jobId, created: true, type: r.rows[0].type, organizationId: p.organizationId } satisfies InsertedJob)
      : null;
  });
  if (job) await notifyJobs([job]);
  revalidatePath("/admin/jobs");
}

/** Cancels a queued or running job; a running worker stops at its next stage boundary. */
export async function cancelJobAction(formData: FormData): Promise<void> {
  const p = await requireAdmin();
  const jobId = uuid.parse(formData.get("jobId"));
  await withTenant("app", tenantContextFor(p, { adminScreen: true }), async (tx) => {
    await tx.client.query(
      "UPDATE ingestion_jobs SET status = 'cancelled', finished_at = now(), updated_at = now() WHERE id = $1 AND status IN ('queued', 'running')",
      [jobId],
    );
    await audit(tx, p.organizationId, p.userId, "job.cancelled", "ingestion_job", jobId);
  });
  revalidatePath("/admin/jobs");
}

/**
 * Runs the retrieval evaluation for the admin's organization only (its
 * questions, its documents). Synchronous: ~20 questions × 3 strategies is a
 * few seconds in demo mode; in azure mode it costs embedding calls.
 */
export async function runRetrievalEvaluationAction(): Promise<void> {
  const p = await requireAdmin();
  const dataset = await loadDataset("contoso-v1");
  const strategies: RetrievalStrategy[] = ["vector", "keyword", "hybrid"];
  const { results } = await evaluateRetrieval(dataset, { strategies, organizationId: p.organizationId });
  if (results.length > 0) {
    await saveRuns(
      `retrieval ${strategies.join("/")} (admin UI)`,
      dataset,
      { kind: "retrieval", strategies, k: dataset.k, triggeredBy: p.userId },
      results,
      (rows) =>
        Object.fromEntries(
          strategies.map((s) => {
            const r = rows.filter((x) => x.strategy === s);
            return [s, { ...averageMetrics(r.map((x) => x.metrics)), leaks: r.filter((x) => x.leakedForbidden).length }];
          }),
        ),
    );
  }
  revalidatePath("/admin/evaluations");
}
