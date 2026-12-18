/**
 * Job handlers, wired once for the worker process, the seed script and tests.
 */
import { syncDataSource } from "@/lib/connectors/sync";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { embedderForModel } from "@/lib/ingestion/embedders";
import { deleteDocument, ingestDocument, markIngestFailed, reembedDocument } from "@/lib/ingestion/pipeline";
import { createJobRunner, setJobStage, type JobHandler, type JobRow } from "@/lib/queue/runner";
import { PermanentError } from "@/lib/queue/retry";

export const handlers: Record<string, JobHandler> = {
  ingest_document: async (job) => {
    const result = await ingestDocument(job);
    await withTenant("worker", workerContext(job.organization_id), ({ client }) =>
      client.query("UPDATE ingestion_jobs SET progress = progress || $2::jsonb WHERE id = $1", [
        job.id,
        JSON.stringify({ result }),
      ]),
    );
  },
  sync_source: async (job) => {
    await syncDataSource(job);
  },
  delete_document: async (job) => {
    if (!job.document_id) throw new PermanentError("delete job without document_id");
    await setJobStage(job, "deleting");
    const retention = await withTenant(
      "worker",
      workerContext(job.organization_id),
      async ({ client }) =>
        (await client.query<{ retention_days: number | null }>("SELECT retention_days FROM organizations")).rows[0]
          ?.retention_days ?? 30,
    );
    await deleteDocument(
      job.organization_id,
      job.document_id,
      String(job.payload.reason ?? "deleted by an administrator"),
      retention,
    );
  },
  reembed_document: async (job) => {
    await reembedDocument(job, embedderForModel);
  },
};

/** Per job type: what a terminal failure means for the data it was working on. */
async function onFinalFailure(job: JobRow, error: string): Promise<void> {
  if (job.type === "ingest_document") await markIngestFailed(job, error);
}

export function createRunner(options?: Parameters<typeof createJobRunner>[1]) {
  return createJobRunner(handlers, { onFinalFailure, ...options });
}
