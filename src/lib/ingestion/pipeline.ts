/**
 * Ingestion pipeline — runs in the worker, one document version at a time.
 *
 *   extract → normalize/hash → (unchanged? stop) → chunk → embed → index
 *
 * Guarantees:
 *  - Idempotent: identical bytes or identical normalized text never create a
 *    new version; unchanged chunks reuse existing vectors (no re-embedding).
 *  - No partial exposure: a new version is built with status "processing" and
 *    becomes visible only when `documents.current_version_id` is switched, in
 *    one transaction, after every chunk is embedded. Retrieval joins on
 *    current_version_id, so readers see the old version or the new one, never
 *    a mix.
 *  - Permissions are replaced from the source on every run, even when the
 *    content did not change (a revocation must not wait for an edit).
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getAi } from "@/lib/ai";
import { chunkDocument, type Chunk } from "@/lib/chunking";
import { buildEmbeddingInput } from "@/lib/chunking/embedding-input";
import { withTenant, workerContext, type Tx } from "@/lib/db/tenant";
import { looksLikeInjectedInstruction } from "@/lib/generation/injection";
import { setJobStage, type JobRow } from "@/lib/queue/runner";
import { PermanentError } from "@/lib/queue/retry";
import { getBlobStore } from "@/lib/storage/blob-store";
import { log } from "@/lib/telemetry/logger";
import { withSpan } from "@/lib/telemetry/tracing";
import { detectLanguage, ftsConfigFor } from "@/lib/text/language";
import { chunkingFor } from "./defaults";
import { embedderForModel, embedInBatches } from "./embedders";
import { writeModels } from "./embedding-models";
import { extractDocument, SUPPORTED_TYPES, type SupportedMimeType } from "./extract";
import { sha256, toVectorLiteral } from "./hash";

export const ingestPayloadSchema = z.object({
  blobUri: z.string().min(1),
  rawSha256: z.string().regex(/^[0-9a-f]{64}$/),
  mimeType: z.enum(Object.keys(SUPPORTED_TYPES) as [SupportedMimeType, ...SupportedMimeType[]]),
  filename: z.string(),
  sourceVersion: z.string().nullish(),
  sourceUrl: z.string().nullish(),
  title: z.string().nullish(),
  language: z.enum(["en", "fr"]).nullish(),
  /** Principals from the source ACL (or upload form). Undefined = keep current. */
  principals: z.array(z.string().regex(/^(user|group|org):[A-Za-z0-9._@-]+$/)).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  chunking: z.record(z.string(), z.unknown()).optional(),
});
export type IngestPayload = z.infer<typeof ingestPayloadSchema>;

interface CurrentVersion {
  id: string;
  raw_sha256: string;
  content_sha256: string | null;
}

async function loadCurrent(tx: Tx, documentId: string) {
  const r = await tx.client.query<{ title: string; status: string; current: CurrentVersion | null; next_version: number }>(
    `SELECT d.title, d.status,
            (SELECT row_to_json(v) FROM (SELECT id, raw_sha256, content_sha256 FROM document_versions WHERE id = d.current_version_id) v) AS current,
            coalesce((SELECT max(version_number) FROM document_versions WHERE document_id = d.id), 0) + 1 AS next_version
     FROM documents d WHERE d.id = $1`,
    [documentId],
  );
  if (!r.rows[0]) throw new PermanentError(`document ${documentId} not found`);
  return r.rows[0];
}

/** Replaces connector/default ACL entries; manual entries are preserved. */
export async function replacePermissions(tx: Tx, orgId: string, documentId: string, principals: string[]): Promise<void> {
  await tx.client.query("DELETE FROM document_permissions WHERE document_id = $1 AND origin IN ('connector', 'default')", [
    documentId,
  ]);
  if (principals.length === 0) return;
  await tx.client.query(
    `INSERT INTO document_permissions (organization_id, document_id, principal, origin)
     SELECT $1, $2, p, 'connector' FROM unnest($3::text[]) AS p
     ON CONFLICT (document_id, principal, permission) DO UPDATE SET synced_at = now()`,
    [orgId, documentId, [...new Set(principals)]],
  );
}

async function insertChunks(tx: Tx, orgId: string, documentId: string, versionId: string, chunks: Chunk[], language: string) {
  const ids = chunks.map(() => randomUUID());
  await tx.client.query(
    `INSERT INTO document_chunks (id, organization_id, document_id, document_version_id, chunk_index, kind, parent_chunk_id,
                                  content, content_sha256, token_count, heading_path, page_number, start_offset, end_offset,
                                  language, fts_config)
     SELECT c.id, $1, $2, $3, c.idx, c.kind, c.parent, c.content, c.hash, c.tokens, c.heading, c.page, c.so, c.eo, $4, $5::regconfig
     FROM unnest($6::uuid[], $7::int[], $8::text[], $9::uuid[], $10::text[], $11::text[], $12::int[], $13::text[], $14::int[], $15::int[], $16::int[])
          AS c(id, idx, kind, parent, content, hash, tokens, heading, page, so, eo)`,
    [
      orgId,
      documentId,
      versionId,
      language,
      ftsConfigFor(language),
      ids,
      chunks.map((c) => c.index),
      chunks.map((c) => c.kind),
      chunks.map((c) => (c.parentIndex === null ? null : ids[c.parentIndex]!)),
      chunks.map((c) => c.content),
      chunks.map((c) => sha256(c.content)),
      chunks.map((c) => c.tokenCount),
      chunks.map((c) => c.headingPath.join(" > ")),
      chunks.map((c) => c.pageNumber),
      chunks.map((c) => c.startOffset),
      chunks.map((c) => c.endOffset),
    ],
  );
  return ids;
}

export interface IngestResult {
  outcome: "indexed" | "unchanged";
  versionId: string | null;
  chunks: number;
  embedded: number;
  reusedEmbeddings: number;
  embeddingTokens: number;
}

export async function ingestDocument(job: JobRow): Promise<IngestResult> {
  const payload = ingestPayloadSchema.parse(job.payload);
  const documentId = job.document_id;
  if (!documentId) throw new PermanentError("ingest job without document_id");
  const orgId = job.organization_id;
  const ctx = workerContext(orgId);
  const ai = getAi();

  return withSpan("atlas.ingest", { "atlas.document.id": documentId, "atlas.mime": payload.mimeType }, async (span) => {
    const current = await withTenant("worker", ctx, (tx) => loadCurrent(tx, documentId));

    // 1. Same bytes as the live version → only refresh ACL and metadata.
    if (current.current && current.current.raw_sha256 === payload.rawSha256) {
      await refreshUnchanged(orgId, documentId, payload);
      span.setAttribute("atlas.ingest.outcome", "unchanged_bytes");
      return {
        outcome: "unchanged",
        versionId: current.current.id,
        chunks: 0,
        embedded: 0,
        reusedEmbeddings: 0,
        embeddingTokens: 0,
      };
    }

    // 2. Extract + normalize.
    await setJobStage(job, "extracting");
    const bytes = await getBlobStore().get(payload.blobUri);
    const extracted = await extractDocument(bytes, payload.mimeType);
    await setJobStage(job, "parsing", { characters: extracted.text.length, pages: extracted.pages?.length ?? null });
    if (extracted.text.trim().length === 0) throw new PermanentError("document contains no extractable text");
    const contentSha = sha256(extracted.text);
    if (current.current && current.current.content_sha256 === contentSha) {
      await refreshUnchanged(orgId, documentId, payload);
      span.setAttribute("atlas.ingest.outcome", "unchanged_text");
      return {
        outcome: "unchanged",
        versionId: current.current.id,
        chunks: 0,
        embedded: 0,
        reusedEmbeddings: 0,
        embeddingTokens: 0,
      };
    }
    const fm = extracted.metadata;
    const language = payload.language ?? (fm.lang === "fr" || fm.lang === "en" ? fm.lang : detectLanguage(extracted.text));
    const title = payload.title ?? extracted.title ?? payload.filename;

    // 3. Chunk.
    await setJobStage(job, "chunking");
    const options = chunkingFor(payload.mimeType, payload.chunking as never);
    const chunks = chunkDocument({ text: extracted.text, pages: extracted.pages }, options);
    if (chunks.length === 0) throw new PermanentError("chunking produced no chunks");

    const { versionId, chunkIds } = await withTenant("worker", ctx, async (tx) => {
      const v = await tx.client.query<{ id: string }>(
        `INSERT INTO document_versions (organization_id, document_id, version_number, raw_sha256, content_sha256, source_version,
                                        blob_uri, extracted_text, page_count, chunking_strategy, chunking_config, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'processing') RETURNING id`,
        [
          orgId,
          documentId,
          current.next_version,
          payload.rawSha256,
          contentSha,
          payload.sourceVersion ?? null,
          payload.blobUri,
          extracted.text,
          extracted.pages?.length ?? null,
          options.strategy,
          JSON.stringify(options),
        ],
      );
      const id = v.rows[0]!.id;
      return { versionId: id, chunkIds: await insertChunks(tx, orgId, documentId, id, chunks, language) };
    });

    let embeddedCount = 0;
    let reusedCount = 0;
    let embeddingTokens = 0;
    try {
      // 4. Embed (children/leaves only; parents are context, not search units)
      //    with every model that must be written: the active one and, during
      //    an embedding migration, the one being built (dual write).
      // Instruction-like text in a source is surfaced to admins (job progress),
      // not silently dropped: the document may legitimately quote such text.
      const suspicious = chunks.filter((c) => looksLikeInjectedInstruction(c.content)).length;
      if (suspicious > 0) log.warn("ingest.suspicious_instructions", { documentId, chunks: suspicious });
      await setJobStage(job, "embedding", { chunks: chunks.length, suspiciousChunks: suspicious });
      const embeddable = chunks.map((c, i) => ({ c, id: chunkIds[i]! })).filter(({ c }) => c.kind !== "parent");
      const inputs = embeddable.map(({ c }) =>
        buildEmbeddingInput({ documentTitle: title, headingPath: c.headingPath, content: c.content }),
      );
      const inputHashes = inputs.map((t) => sha256(t));
      const models = await withTenant("worker", ctx, ({ client }) => writeModels(client));
      if (models.length === 0) throw new PermanentError(`no embedding model registered for AI mode ${ai.mode}`);

      const perModel: { modelKey: string; vectors: string[] }[] = [];
      for (const model of models) {
        // Reuse vectors of identical inputs already embedded with this model
        // (typical re-sync: one paragraph changed, the rest did not).
        const reused = await withTenant("worker", ctx, async ({ client }) => {
          const r = await client.query<{ input_sha256: string; embedding: string }>(
            `SELECT DISTINCT ON (input_sha256) input_sha256, embedding::text AS embedding FROM embeddings
             WHERE model_key = $1 AND input_sha256 = ANY($2::text[])`,
            [model.key, inputHashes],
          );
          return new Map(r.rows.map((row) => [row.input_sha256, row.embedding]));
        });
        const missing = inputs.map((t, i) => ({ t, i })).filter(({ i }) => !reused.has(inputHashes[i]!));
        const fresh = await withSpan(
          "atlas.embed_chunks",
          { "atlas.embedding.model": model.key, "atlas.embedding.count": missing.length },
          () =>
            embedInBatches(
              embedderForModel(model.key),
              missing.map((m) => m.t),
            ),
        );
        const vectors = new Map<number, string>();
        missing.forEach((m, k) => vectors.set(m.i, toVectorLiteral(fresh.vectors[k]!)));
        inputHashes.forEach((h, i) => {
          if (!vectors.has(i)) vectors.set(i, reused.get(h)!);
        });
        perModel.push({ modelKey: model.key, vectors: embeddable.map((_, i) => vectors.get(i)!) });
        embeddedCount += missing.length;
        reusedCount += embeddable.length - missing.length;
        embeddingTokens += fresh.tokens;
      }

      // 5. Index: write vectors, then atomically switch the live version.
      await setJobStage(job, "indexing", { embedded: embeddedCount, reusedEmbeddings: reusedCount });
      await withTenant("worker", ctx, async (tx) => {
        for (const m of perModel) {
          await tx.client.query(
            `INSERT INTO embeddings (chunk_id, model_key, organization_id, document_id, embedding, input_sha256)
             SELECT e.chunk_id, $1, $2, $3, e.v::vector, e.h FROM unnest($4::uuid[], $5::text[], $6::text[]) AS e(chunk_id, v, h)`,
            [m.modelKey, orgId, documentId, embeddable.map((e) => e.id), m.vectors, inputHashes],
          );
        }
        // Lock the document row: two versions of one document cannot be
        // published concurrently.
        await tx.client.query("SELECT 1 FROM documents WHERE id = $1 FOR UPDATE", [documentId]);
        await tx.client.query(`UPDATE document_versions SET status = 'superseded' WHERE document_id = $1 AND status = 'ready'`, [
          documentId,
        ]);
        await tx.client.query(`UPDATE document_versions SET status = 'ready', indexed_at = now() WHERE id = $1`, [versionId]);
        await tx.client.query(
          `UPDATE documents SET current_version_id = $2, status = 'active', title = $3, language = $4,
                  source_url = coalesce($5, source_url), metadata = metadata || $6::jsonb, deleted_at = NULL, purge_after = NULL
           WHERE id = $1`,
          [
            documentId,
            versionId,
            title,
            language,
            payload.sourceUrl ?? null,
            JSON.stringify({ ...fm, ...(payload.metadata ?? {}) }),
          ],
        );
        // Superseded chunks (and their vectors, by cascade) are no longer needed:
        // version rows and extracted text remain for history.
        await tx.client.query(`DELETE FROM document_chunks WHERE document_id = $1 AND document_version_id <> $2`, [
          documentId,
          versionId,
        ]);
        if (payload.principals) await replacePermissions(tx, orgId, documentId, payload.principals);
        await tx.client.query(
          `INSERT INTO audit_logs (organization_id, actor_type, action, target_type, target_id, details)
           VALUES ($1, 'worker', 'document.indexed', 'document', $2, $3)`,
          [
            orgId,
            documentId,
            JSON.stringify({
              versionId,
              chunks: chunks.length,
              embedded: embeddedCount,
              models: perModel.map((m) => m.modelKey),
            }),
          ],
        );
      });

      const result: IngestResult = {
        outcome: "indexed",
        versionId,
        chunks: chunks.length,
        embedded: embeddedCount,
        reusedEmbeddings: reusedCount,
        embeddingTokens,
      };
      span.setAttributes({
        "atlas.ingest.outcome": "indexed",
        "atlas.ingest.chunks": result.chunks,
        "atlas.ingest.embedded": result.embedded,
      });
      log.info("ingest.indexed", {
        documentId,
        versionId,
        chunks: result.chunks,
        embedded: result.embedded,
        reused: result.reusedEmbeddings,
      });
      return result;
    } catch (error) {
      // The version never became current; mark it failed and drop its chunks.
      await withTenant("worker", ctx, async ({ client }) => {
        await client.query("UPDATE document_versions SET status = 'failed', error = $2 WHERE id = $1 AND status = 'processing'", [
          versionId,
          String((error as Error).message).slice(0, 1000),
        ]);
        await client.query("DELETE FROM document_chunks WHERE document_version_id = $1", [versionId]);
      }).catch(() => {});
      throw error;
    }
  });
}

/**
 * Terminal failure of an ingestion job (permanent error, or retries
 * exhausted). A document that never had a live version leaves `pending` for
 * `failed`; a document with a live version keeps serving it (`active`) — the
 * failed update is visible to admins through the job's error.
 */
export async function markIngestFailed(job: JobRow, error: string): Promise<void> {
  if (!job.document_id) return;
  await withTenant("worker", workerContext(job.organization_id), async ({ client }) => {
    const r = await client.query(
      "UPDATE documents SET status = 'failed' WHERE id = $1 AND status = 'pending' AND current_version_id IS NULL",
      [job.document_id],
    );
    await client.query(
      `INSERT INTO audit_logs (organization_id, actor_type, action, target_type, target_id, details)
       VALUES ($1, 'worker', 'document.ingest_failed', 'document', $2, $3)`,
      [
        job.organization_id,
        job.document_id,
        JSON.stringify({ jobId: job.id, error: error.slice(0, 500), markedFailed: r.rowCount === 1 }),
      ],
    );
  });
}

async function refreshUnchanged(orgId: string, documentId: string, payload: IngestPayload): Promise<void> {
  await withTenant("worker", workerContext(orgId), async (tx) => {
    if (payload.principals) await replacePermissions(tx, orgId, documentId, payload.principals);
    await tx.client.query(
      `UPDATE documents SET metadata = metadata || $2::jsonb, source_url = coalesce($3, source_url),
              status = CASE WHEN status = 'deleted' THEN 'active' ELSE status END, deleted_at = NULL, purge_after = NULL
       WHERE id = $1`,
      [documentId, JSON.stringify(payload.metadata ?? {}), payload.sourceUrl ?? null],
    );
  });
}

/**
 * Deletion propagation: content becomes unretrievable immediately (chunks and
 * vectors are deleted), the document row is kept as a tombstone until the
 * retention purge so that sync cursors and audit trails stay consistent.
 */
export async function deleteDocument(
  orgId: string,
  documentId: string,
  reason: string,
  retentionDays: number | null = 30,
): Promise<void> {
  await withTenant("worker", workerContext(orgId), async ({ client }) => {
    await client.query("DELETE FROM document_chunks WHERE document_id = $1", [documentId]);
    await client.query(
      `UPDATE documents SET status = 'deleted', deleted_at = now(), current_version_id = NULL,
              purge_after = CASE WHEN $2::int IS NULL THEN NULL ELSE now() + make_interval(days => $2::int) END
       WHERE id = $1`,
      [documentId, retentionDays],
    );
    await client.query("UPDATE document_versions SET status = 'superseded' WHERE document_id = $1 AND status = 'ready'", [
      documentId,
    ]);
    await client.query(
      `INSERT INTO audit_logs (organization_id, actor_type, action, target_type, target_id, details)
       VALUES ($1, 'worker', 'document.deleted', 'document', $2, $3)`,
      [orgId, documentId, JSON.stringify({ reason })],
    );
  });
}

/** Re-embeds the live version of a document with another model (migration). */
export async function reembedDocument(
  job: JobRow,
  embedderFor: (key: string) => import("@/lib/ai/types").EmbeddingProvider,
): Promise<number> {
  const modelKey = z.object({ modelKey: z.string() }).parse(job.payload).modelKey;
  const ctx = workerContext(job.organization_id);
  const provider = embedderFor(modelKey);
  const rows = await withTenant(
    "worker",
    ctx,
    async ({ client }) =>
      (
        await client.query<{ id: string; content: string; heading_path: string; title: string }>(
          `SELECT c.id, c.content, c.heading_path, d.title FROM document_chunks c
         JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.document_version_id
         WHERE c.document_id = $1 AND c.kind <> 'parent'
           AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.chunk_id = c.id AND e.model_key = $2)`,
          [job.document_id, modelKey],
        )
      ).rows,
  );
  if (rows.length === 0) return 0;
  await setJobStage(job, "embedding", { chunks: rows.length, modelKey });
  const inputs = rows.map((r) =>
    buildEmbeddingInput({
      documentTitle: r.title,
      headingPath: r.heading_path ? r.heading_path.split(" > ") : [],
      content: r.content,
    }),
  );
  const { vectors } = await embedInBatches(provider, inputs);
  await withTenant("worker", ctx, ({ client }) =>
    client.query(
      `INSERT INTO embeddings (chunk_id, model_key, organization_id, document_id, embedding, input_sha256)
       SELECT e.chunk_id, $1, $2, $3, e.v::vector, e.h FROM unnest($4::uuid[], $5::text[], $6::text[]) AS e(chunk_id, v, h)
       ON CONFLICT (chunk_id, model_key) DO NOTHING`,
      [
        modelKey,
        job.organization_id,
        job.document_id,
        rows.map((r) => r.id),
        vectors.map(toVectorLiteral),
        inputs.map((t) => sha256(t)),
      ],
    ),
  );
  return rows.length;
}
