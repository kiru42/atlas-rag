/**
 * Embedding model migration — the operations behind a zero-downtime cutover.
 * Used by scripts/embedding-migration.ts and the integration tests.
 */
import pg from "pg";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { insertJob, notifyJobs, type InsertedJob } from "@/lib/queue/jobs";
import { createIndexSql, resetEmbedderCache, type EmbeddingModelRow } from "./embedding-models";

/** Step 1 (owner connection: DDL). Registers the model as "building" and builds its index. */
export async function registerModel(ownerUrl: string, model: Omit<EmbeddingModelRow, "status">): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO embedding_models (key, provider, deployment, dimensions, status) VALUES ($1, $2, $3, $4, 'building')
       ON CONFLICT (key) DO NOTHING`,
      [model.key, model.provider, model.deployment, model.dimensions],
    );
    // CONCURRENTLY: no write lock on `embeddings` while the index builds.
    await client.query(createIndexSql(model));
  } finally {
    await client.end();
  }
}

/** Step 2: enqueue re-embedding of every live document of an organization. */
export async function enqueueReembedding(organizationId: string, modelKey: string): Promise<number> {
  const jobs = await withTenant("worker", workerContext(organizationId), async (tx) => {
    const docs = await tx.client.query<{ id: string; current_version_id: string }>(
      "SELECT id, current_version_id FROM documents WHERE status = 'active' AND current_version_id IS NOT NULL",
    );
    const out: InsertedJob[] = [];
    for (const d of docs.rows) {
      out.push(
        await insertJob(tx, {
          organizationId,
          type: "reembed_document",
          documentId: d.id,
          idempotencyKey: `reembed:${d.id}:${d.current_version_id}:${modelKey}`,
          payload: { modelKey },
        }),
      );
    }
    return out;
  });
  await notifyJobs(jobs);
  return jobs.filter((j) => j.created).length;
}

/** Step 3: share of live, embeddable chunks that have a vector for `modelKey`. */
export async function coverage(
  organizationId: string,
  modelKey: string,
): Promise<{ total: number; covered: number; ratio: number }> {
  return withTenant("worker", workerContext(organizationId), async ({ client }) => {
    const r = await client.query<{ total: string; covered: string }>(
      `SELECT count(*) AS total, count(e.chunk_id) AS covered
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.document_version_id AND d.status = 'active'
       LEFT JOIN embeddings e ON e.chunk_id = c.id AND e.model_key = $1
       WHERE c.kind <> 'parent'`,
      [modelKey],
    );
    const total = Number(r.rows[0]!.total);
    const covered = Number(r.rows[0]!.covered);
    return { total, covered, ratio: total === 0 ? 1 : covered / total };
  });
}

/** Step 4 (owner connection): atomic switch. Queries use the new model immediately. */
export async function activateModel(ownerUrl: string, modelKey: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const m = await client.query<{ provider: string }>("SELECT provider FROM embedding_models WHERE key = $1 FOR UPDATE", [
      modelKey,
    ]);
    if (!m.rows[0]) throw new Error(`unknown model ${modelKey}`);
    await client.query("UPDATE embedding_models SET status = 'retired' WHERE provider = $1 AND status = 'active'", [
      m.rows[0].provider,
    ]);
    await client.query("UPDATE embedding_models SET status = 'active', activated_at = now() WHERE key = $1", [modelKey]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
  resetEmbedderCache();
}
