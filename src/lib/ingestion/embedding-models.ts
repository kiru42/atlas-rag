/**
 * Embedding model registry (table embedding_models).
 *
 * The database — not the deployment configuration — decides which model
 * answers queries. That is what makes a zero-downtime embedding migration
 * possible:
 *   1. register model B as "building" and create its partial HNSW index;
 *   2. the worker dual-writes A and B for new content, and re-embeds the
 *      existing corpus with B in the background (reembed_document jobs);
 *   3. when B covers 100% of live chunks (and evaluation says B is better),
 *      flip B to "active" and A to "retired" in one transaction;
 *   4. delete A's vectors and index later.
 * Queries and stored vectors can never mix models: every vector search filters
 * on model_key and uses that model's index.
 */
import type pg from "pg";
import { getAi } from "@/lib/ai";
import type { EmbeddingProvider } from "@/lib/ai/types";
import { vectorCast } from "@/lib/retrieval/sql";
import { embedderForModel } from "./embedders";

export interface EmbeddingModelRow {
  key: string;
  provider: "demo" | "azure";
  deployment: string;
  dimensions: number;
  status: "building" | "active" | "retired";
}

type Queryable = Pick<pg.PoolClient, "query">;

export async function listModels(db: Queryable): Promise<EmbeddingModelRow[]> {
  return (
    await db.query<EmbeddingModelRow>(
      "SELECT key, provider, deployment, dimensions, status FROM embedding_models ORDER BY created_at",
    )
  ).rows;
}

/** Models the worker must write for new chunks: the active one + any being built. */
export async function writeModels(db: Queryable): Promise<EmbeddingModelRow[]> {
  const mode = getAi().mode;
  return (await listModels(db))
    .filter((m) => m.provider === mode && m.status !== "retired")
    .sort((a, b) => (a.status === "active" ? -1 : b.status === "active" ? 1 : 0));
}

let cache: { at: number; key: string } | undefined;

/** The embedder for queries: the single active model of the current AI mode. */
export async function getQueryEmbedder(db: Queryable): Promise<EmbeddingProvider> {
  if (!cache || Date.now() - cache.at > 30_000) {
    const mode = getAi().mode;
    const r = await db.query<{ key: string }>("SELECT key FROM embedding_models WHERE provider = $1 AND status = 'active'", [
      mode,
    ]);
    if (!r.rows[0]) throw new Error(`no active embedding model for provider ${mode}`);
    cache = { at: Date.now(), key: r.rows[0].key };
  }
  return embedderForModel(cache.key);
}

export function resetEmbedderCache(): void {
  cache = undefined;
}

/** Index name derived from the model key (stable, valid identifier). */
export function indexNameFor(key: string): string {
  return `embeddings_hnsw_${key.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`.slice(0, 63);
}

/** DDL for a model's partial HNSW index (halfvec above 2,000 dimensions). */
export function createIndexSql(model: Pick<EmbeddingModelRow, "key" | "dimensions">): string {
  const cast = vectorCast(model.dimensions);
  const ops = cast.startsWith("halfvec") ? "halfvec_cosine_ops" : "vector_cosine_ops";
  if (!/^[a-z0-9._/-]+$/.test(model.key)) throw new Error("invalid model key");
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${indexNameFor(model.key)}
    ON embeddings USING hnsw ((embedding::${cast}) ${ops}) WITH (m = 16, ef_construction = 64)
    WHERE model_key = '${model.key}'`;
}
