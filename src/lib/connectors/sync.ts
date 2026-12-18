/**
 * Generic synchronization engine — the same algorithm for every connector.
 *
 * For each page of changes:
 *   1. upserts: fetch bytes → store blob → upsert `documents` row →
 *      replace permissions NOW (a revocation must not wait for a re-index) →
 *      enqueue an idempotent ingest job (key = document + content hash);
 *   2. deletions: propagate immediately (chunks and vectors removed);
 *      after the last page of a resync (full re-enumeration, see
 *      ChangePage.resync), delete the documents the resync did not see;
 *   3. persist the page cursor (checkpoint) — but only if every item of the
 *      page succeeded. Otherwise the cursor stays put and the next run
 *      re-processes the page; idempotent jobs make that safe (at-least-once).
 * Credential failures stop the sync and flag the connection for an admin.
 */
import { withTenant, workerContext } from "@/lib/db/tenant";
import { sha256 } from "@/lib/ingestion/hash";
import { deleteDocument, replacePermissions, type IngestPayload } from "@/lib/ingestion/pipeline";
import { insertJob, notifyJobs, type InsertedJob } from "@/lib/queue/jobs";
import { setJobStage, type JobRow } from "@/lib/queue/runner";
import { PermanentError } from "@/lib/queue/retry";
import { getBlobStore } from "@/lib/storage/blob-store";
import { log } from "@/lib/telemetry/logger";
import { withSpan } from "@/lib/telemetry/tracing";
import { getConnector } from "./registry";
import { resolveSecret } from "./secrets";
import { ConnectorAuthError, type ConnectionInfo, type ConnectorContext } from "./types";

export interface SyncStats {
  seen: number;
  enqueued: number;
  unchanged: number;
  deleted: number;
  failed: number;
  pages: number;
  status: "ok" | "partial" | "failed";
  errors: { item: string; error: string }[];
}

interface SourceRow {
  id: string;
  kind: string;
  status: string;
  scope: Record<string, unknown>;
  default_principals: string[];
  ingestion_rules: Record<string, unknown>;
  connection_id: string | null;
  base_url: string | null;
  auth_type: ConnectionInfo["authType"];
  secret_ref: string | null;
  cursor: Record<string, unknown> | null;
  retention_days: number | null;
}

export async function syncDataSource(job: JobRow, deps: { fetch?: typeof fetch } = {}): Promise<SyncStats> {
  const orgId = job.organization_id;
  const dataSourceId = job.data_source_id;
  if (!dataSourceId) throw new PermanentError("sync job without data_source_id");
  const ctxDb = workerContext(orgId);

  const source = await withTenant("worker", ctxDb, async ({ client }) => {
    const r = await client.query<SourceRow>(
      `SELECT s.id, s.kind, s.status, s.scope, s.default_principals, s.ingestion_rules, s.connection_id,
              c.base_url, c.auth_type, c.secret_ref, sc.cursor, o.retention_days
       FROM data_sources s
       JOIN organizations o ON o.id = s.organization_id
       LEFT JOIN source_connections c ON c.id = s.connection_id
       LEFT JOIN synchronization_cursors sc ON sc.data_source_id = s.id
       WHERE s.id = $1`,
      [dataSourceId],
    );
    return r.rows[0];
  });
  if (!source) throw new PermanentError(`data source ${dataSourceId} not found`);
  if (source.status === "paused")
    return { seen: 0, enqueued: 0, unchanged: 0, deleted: 0, failed: 0, pages: 0, status: "ok", errors: [] };

  const connector = getConnector(source.kind);
  const ctx: ConnectorContext = {
    organizationId: orgId,
    dataSourceId,
    scope: source.scope,
    defaultPrincipals: source.default_principals.map((p) => (p === "org:all" ? `org:${orgId}` : p)),
    connection: source.connection_id
      ? { baseUrl: source.base_url, authType: source.auth_type, secretRef: source.secret_ref }
      : null,
    cursor: source.cursor ?? {},
    getSecret: resolveSecret,
    fetch: deps.fetch ?? fetch,
  };
  const stats: SyncStats = { seen: 0, enqueued: 0, unchanged: 0, deleted: 0, failed: 0, pages: 0, status: "ok", errors: [] };

  return withSpan("atlas.sync", { "atlas.data_source.id": dataSourceId, "atlas.connector": source.kind }, async () => {
    try {
      await setJobStage(job, "syncing");
      for await (const page of connector.listChanges(ctx)) {
        stats.pages += 1;
        const jobs: InsertedJob[] = [];
        let pageFailed = false;

        for (const item of page.upserts) {
          stats.seen += 1;
          try {
            const principals = await connector.getPermissions(ctx, item);
            const bytes = await connector.fetchContent(ctx, item);
            const rawSha = sha256(bytes);
            const blobUri = await getBlobStore().put(`${orgId}/${rawSha}`, bytes, item.mimeType);
            const inserted = await withTenant("worker", ctxDb, async (tx) => {
              const doc = await tx.client.query<{ id: string; status: string }>(
                `INSERT INTO documents (organization_id, data_source_id, source_item_id, title, source_url, mime_type, language, metadata, last_seen_resync)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10)
                 ON CONFLICT (organization_id, data_source_id, source_item_id)
                 DO UPDATE SET title = coalesce($9, documents.title), source_url = EXCLUDED.source_url, mime_type = EXCLUDED.mime_type,
                               last_seen_resync = coalesce($10, documents.last_seen_resync)
                 RETURNING id, status`,
                [
                  orgId,
                  dataSourceId,
                  item.sourceItemId,
                  item.title ?? item.sourceItemId,
                  item.sourceUrl,
                  item.mimeType,
                  item.language ?? null,
                  JSON.stringify(item.metadata),
                  item.title,
                  page.resync?.id ?? null,
                ],
              );
              const documentId = doc.rows[0]!.id;
              await replacePermissions(tx, orgId, documentId, principals);
              const payload: IngestPayload = {
                blobUri,
                rawSha256: rawSha,
                mimeType: item.mimeType,
                filename: item.sourceItemId,
                sourceVersion: item.sourceVersion,
                sourceUrl: item.sourceUrl,
                title: item.title,
                language: item.language ?? null,
                principals,
                metadata: item.metadata,
                chunking: (source.ingestion_rules.chunking as Record<string, unknown> | undefined) ?? undefined,
              };
              const restore = doc.rows[0]!.status === "deleted" ? `:restore:${Date.now()}` : "";
              return insertJob(tx, {
                organizationId: orgId,
                type: "ingest_document",
                documentId,
                dataSourceId,
                idempotencyKey: `ingest:${documentId}:${rawSha}${restore}`,
                payload,
              });
            });
            if (inserted.created) stats.enqueued += 1;
            else stats.unchanged += 1;
            jobs.push(inserted);
          } catch (error) {
            if (error instanceof ConnectorAuthError) throw error;
            pageFailed = true;
            stats.failed += 1;
            stats.errors.push({ item: item.sourceItemId, error: (error as Error).message.slice(0, 300) });
            log.warn("sync.item_failed", { dataSourceId, item: item.sourceItemId, error });
          }
        }

        for (const sourceItemId of page.deletions) {
          const doc = await withTenant(
            "worker",
            ctxDb,
            async ({ client }) =>
              (
                await client.query<{ id: string }>(
                  "SELECT id FROM documents WHERE data_source_id = $1 AND source_item_id = $2 AND status <> 'deleted'",
                  [dataSourceId, sourceItemId],
                )
              ).rows[0],
          );
          if (doc) {
            await deleteDocument(orgId, doc.id, `deleted in source (${source.kind})`, source.retention_days);
            stats.deleted += 1;
          }
        }

        await notifyJobs(jobs);
        if (pageFailed) {
          stats.status = "partial";
          break; // keep the previous checkpoint; the next run retries this page
        }
        if (page.resync?.complete) {
          // The re-enumeration saw every live item: whatever it did not stamp
          // was deleted in the source while the incremental feed was lost.
          const gone = await withTenant(
            "worker",
            ctxDb,
            async ({ client }) =>
              (
                await client.query<{ id: string }>(
                  `SELECT id FROM documents WHERE data_source_id = $1 AND status <> 'deleted'
                     AND last_seen_resync IS DISTINCT FROM $2::uuid`,
                  [dataSourceId, page.resync!.id],
                )
              ).rows,
          );
          for (const doc of gone) {
            await deleteDocument(orgId, doc.id, `not found by the ${source.kind} resync`, source.retention_days);
            stats.deleted += 1;
          }
        }
        await withTenant("worker", ctxDb, ({ client }) =>
          client.query(
            `INSERT INTO synchronization_cursors (organization_id, data_source_id, cursor, last_synced_at, last_status, stats)
             VALUES ($1, $2, $3, now(), 'ok', $4)
             ON CONFLICT (data_source_id) DO UPDATE SET cursor = EXCLUDED.cursor, last_synced_at = now(), last_status = 'ok', stats = EXCLUDED.stats`,
            [orgId, dataSourceId, JSON.stringify(page.cursor), JSON.stringify(stats)],
          ),
        );
      }
    } catch (error) {
      if (error instanceof ConnectorAuthError) {
        await withTenant("worker", ctxDb, ({ client }) =>
          client.query("UPDATE source_connections SET status = 'error', last_error = $2 WHERE id = $1", [
            source.connection_id,
            error.message.slice(0, 500),
          ]),
        );
        throw new PermanentError(`connector authentication failed: ${error.message}`);
      }
      throw error;
    }

    await withTenant("worker", ctxDb, async ({ client }) => {
      await client.query("UPDATE data_sources SET last_synced_at = now() WHERE id = $1", [dataSourceId]);
      await client.query(
        `INSERT INTO synchronization_cursors (organization_id, data_source_id, last_synced_at, last_status, stats)
         VALUES ($1, $2, now(), $3, $4)
         ON CONFLICT (data_source_id) DO UPDATE SET last_status = EXCLUDED.last_status, stats = EXCLUDED.stats, last_synced_at = now()`,
        [orgId, dataSourceId, stats.status, JSON.stringify(stats)],
      );
      await client.query("UPDATE ingestion_jobs SET progress = progress || $2::jsonb WHERE id = $1", [
        job.id,
        JSON.stringify({ sync: stats }),
      ]);
      await client.query(
        `INSERT INTO audit_logs (organization_id, actor_type, action, target_type, target_id, details)
         VALUES ($1, 'worker', 'source.synced', 'data_source', $2, $3)`,
        [orgId, dataSourceId, JSON.stringify(stats)],
      );
    });
    log.info("sync.done", { dataSourceId, ...stats, errors: stats.errors.length });
    return stats;
  });
}
