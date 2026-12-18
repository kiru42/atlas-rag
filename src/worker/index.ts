/**
 * Atlas ingestion worker (separate container from the web app).
 *
 *   - consumes jobs from the configured queue (Postgres polling or Service Bus);
 *   - schedules connector syncs whose interval elapsed;
 *   - re-publishes queued jobs whose Service Bus message may have been lost;
 *   - purges soft-deleted documents after the organization's retention period;
 *   - exposes /healthz for Container Apps probes;
 *   - shuts down gracefully on SIGTERM (finishes in-flight jobs).
 */
import http from "node:http";
import { getAi } from "@/lib/ai";
import { getConfig } from "@/lib/config";
import { closePools, getPool } from "@/lib/db/pool";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { getQueue } from "@/lib/queue";
import { insertJob, notifyJobs } from "@/lib/queue/jobs";
import { getBlobStore } from "@/lib/storage/blob-store";
import { log } from "@/lib/telemetry/logger";
import { startTelemetry } from "@/lib/telemetry/otel";
import { createRunner } from "./handlers";

async function scheduleDueSyncs(): Promise<void> {
  const { rows } = await getPool("worker").query<{ id: string; organization_id: string }>(
    "SELECT id, organization_id FROM app_due_data_sources()",
  );
  for (const ds of rows) {
    const bucket = new Date().toISOString().slice(0, 16); // one sync per source per minute at most
    const job = await withTenant("worker", workerContext(ds.organization_id), (tx) =>
      insertJob(tx, {
        organizationId: ds.organization_id,
        type: "sync_source",
        dataSourceId: ds.id,
        idempotencyKey: `sync:${ds.id}:${bucket}`,
      }),
    );
    await notifyJobs([job]);
  }
}

async function republishStaleJobs(): Promise<void> {
  const queue = getQueue();
  if (queue.driver !== "servicebus") return;
  const { rows } = await getPool("worker").query<{ id: string; organization_id: string; type: never }>(
    "SELECT id, organization_id, type FROM app_stale_queued_jobs(120)",
  );
  for (const j of rows) await queue.notify({ jobId: j.id, organizationId: j.organization_id, type: j.type });
}

async function purgeExpired(): Promise<void> {
  const { rows } = await getPool("worker").query<{ id: string; retention_days: number }>(
    "SELECT id, retention_days FROM app_organizations_with_retention()",
  );
  for (const org of rows) {
    await withTenant("worker", workerContext(org.id), async ({ client }) => {
      const docs = await client.query<{ id: string; blob_uris: string[] }>(
        `DELETE FROM documents d WHERE d.status = 'deleted' AND d.purge_after < now()
         RETURNING d.id, ARRAY(SELECT blob_uri FROM document_versions v WHERE v.document_id = d.id) AS blob_uris`,
      );
      await client.query("DELETE FROM conversations WHERE updated_at < now() - make_interval(days => $1)", [org.retention_days]);
      for (const d of docs.rows)
        for (const uri of d.blob_uris)
          await getBlobStore()
            .delete(uri)
            .catch(() => {});
      if (docs.rowCount) log.info("retention.purged", { organizationId: org.id, documents: docs.rowCount });
    });
  }
}

async function main() {
  await startTelemetry("atlas-worker");
  const config = getConfig();
  const ai = getAi();
  log.info("worker.start", {
    aiMode: ai.mode,
    banner: ai.banner,
    queue: config.QUEUE_DRIVER,
    concurrency: config.WORKER_CONCURRENCY,
    embeddingModel: ai.embedder.modelKey,
  });

  const controller = new AbortController();
  const queue = getQueue();
  let healthy = true;

  const health = http.createServer((req, res) => {
    const ok = req.url === "/healthz" && healthy && !controller.signal.aborted;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: ok ? "ok" : "unavailable", queue: queue.driver, aiMode: ai.mode }));
  });
  health.listen(config.WORKER_HEALTH_PORT, "0.0.0.0");

  const periodic = setInterval(() => {
    Promise.allSettled([scheduleDueSyncs(), republishStaleJobs(), purgeExpired()]).then((results) => {
      healthy = results.every((r) => r.status === "fulfilled");
      for (const r of results) if (r.status === "rejected") log.error("worker.periodic_failed", { error: r.reason });
    });
  }, 60_000);

  const stop = (signal: string) => {
    log.info("worker.stopping", { signal });
    controller.abort();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));

  await queue.consume(createRunner(), { concurrency: config.WORKER_CONCURRENCY, signal: controller.signal });

  clearInterval(periodic);
  health.close();
  await queue.close();
  await closePools();
  log.info("worker.stopped");
}

main().catch((error) => {
  log.error("worker.crashed", { error });
  process.exit(1);
});
