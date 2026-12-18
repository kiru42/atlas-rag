/**
 * Retrieval orchestration: query embedding → vector search + keyword search →
 * Reciprocal Rank Fusion → optional rerank → parent expansion.
 *
 * Similarity scores are NOT confidence: cosine similarity depends on the
 * model, the corpus and the chunking; an absolute threshold must be tuned
 * with the evaluation set, never assumed (see minSimilarity).
 */
import { getPool } from "@/lib/db/pool";
import { getQueryEmbedder } from "@/lib/ingestion/embedding-models";
import type { Principal } from "@/lib/auth/principal";
import { tenantContextFor } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";
import { withSpan } from "@/lib/telemetry/tracing";
import { PassThroughReranker, type Reranker } from "./rerank";
import { reciprocalRankFusion } from "./rrf";
import { keywordSearch, loadParents, vectorSearch, type RetrievedChunk, type SearchFilters } from "./sql";

export type RetrievalStrategy = "vector" | "keyword" | "hybrid";

export interface RetrievalOptions {
  strategy: RetrievalStrategy;
  /** Candidates kept after fusion (before the token budget). */
  topK: number;
  /** Candidates fetched from each list before fusion. */
  candidatesPerList: number;
  rrfK: number;
  /** Drop vector hits below this cosine similarity (model-specific!). */
  minSimilarity?: number;
  filters?: SearchFilters;
  expandParents: boolean;
  reranker?: Reranker;
}

export const DEFAULT_RETRIEVAL: RetrievalOptions = {
  strategy: "hybrid",
  topK: 8,
  candidatesPerList: 30,
  rrfK: 60,
  expandParents: true,
};

export interface RankedChunk extends RetrievedChunk {
  rank: number;
  rrfScore: number | null;
  vectorRank: number | null;
  vectorScore: number | null;
  keywordRank: number | null;
  keywordScore: number | null;
  rerankScore: number | null;
  /** Text given to the LLM: the parent section for child chunks. */
  contextContent: string;
  contextTokenCount: number;
  contextHash: string;
}

export interface RetrievalResult {
  chunks: RankedChunk[];
  modelKey: string;
  embeddingTokens: number;
  timings: { embedMs: number; vectorMs: number; keywordMs: number; totalMs: number };
}

export async function retrieve(
  principal: Principal,
  query: string,
  options: Partial<RetrievalOptions> = {},
): Promise<RetrievalResult> {
  const o = { ...DEFAULT_RETRIEVAL, ...options };
  const started = performance.now();
  const timings = { embedMs: 0, vectorMs: 0, keywordMs: 0, totalMs: 0 };

  return withSpan(
    "atlas.retrieve",
    { "atlas.retrieval.strategy": o.strategy, "atlas.retrieval.top_k": o.topK, "atlas.org.id": principal.organizationId },
    async (span) => {
      let embedding: number[] | null = null;
      let embeddingTokens = 0;
      // The active model is read from the database (embedding_models), so a
      // model cutover switches queries and stored vectors together.
      const embedder = await getQueryEmbedder(getPool("app"));
      if (o.strategy !== "keyword") {
        const t = performance.now();
        const r = await withSpan("atlas.embed_query", { "atlas.embedding.model": embedder.modelKey }, () =>
          embedder.embed([query]),
        );
        embedding = r.vectors[0]!;
        embeddingTokens = r.tokens;
        timings.embedMs = Math.round(performance.now() - t);
      }

      const result = await withTenant("app", tenantContextFor(principal), async (tx) => {
        let vector: RetrievedChunk[] = [];
        let keyword: RetrievedChunk[] = [];
        if (embedding) {
          const t = performance.now();
          vector = await withSpan("atlas.vector_search", {}, () =>
            vectorSearch(tx, {
              embedding: embedding!,
              modelKey: embedder.modelKey,
              dimensions: embedder.dimensions,
              k: o.candidatesPerList,
              organizationId: principal.organizationId,
              principals: principal.principals,
              filters: o.filters,
            }),
          );
          if (o.minSimilarity !== undefined) vector = vector.filter((c) => c.score >= o.minSimilarity!);
          timings.vectorMs = Math.round(performance.now() - t);
        }
        if (o.strategy !== "vector") {
          const t = performance.now();
          keyword = await withSpan("atlas.keyword_search", {}, () =>
            keywordSearch(tx, {
              query,
              k: o.candidatesPerList,
              organizationId: principal.organizationId,
              principals: principal.principals,
              filters: o.filters,
            }),
          );
          timings.keywordMs = Math.round(performance.now() - t);
        }

        const byId = new Map<string, RetrievedChunk>([...keyword, ...vector].map((c) => [c.chunkId, c]));
        const fused = reciprocalRankFusion(
          {
            ...(o.strategy !== "keyword" ? { vector: vector.map((c) => ({ id: c.chunkId, score: c.score })) } : {}),
            ...(o.strategy !== "vector" ? { keyword: keyword.map((c) => ({ id: c.chunkId, score: c.score })) } : {}),
          },
          { k: o.rrfK },
        );
        const reranker = o.reranker ?? new PassThroughReranker();
        const reranked = await reranker.rerank(
          query,
          fused.map((f) => ({ ...f, content: byId.get(f.id)!.content })),
          o.topK,
        );

        const parents = o.expandParents
          ? await loadParents(tx, [
              ...new Set(reranked.map((f) => byId.get(f.id)!.parentChunkId).filter((x): x is string => !!x)),
            ])
          : new Map();
        return reranked.map((f, i): RankedChunk => {
          const c = byId.get(f.id)!;
          const parent = c.parentChunkId ? parents.get(c.parentChunkId) : undefined;
          return {
            ...c,
            rank: i + 1,
            rrfScore: f.rrfScore,
            vectorRank: f.ranks.vector ?? null,
            vectorScore: f.scores.vector ?? null,
            keywordRank: f.ranks.keyword ?? null,
            keywordScore: f.scores.keyword ?? null,
            rerankScore: f.rerankScore,
            contextContent: parent?.content ?? c.content,
            contextTokenCount: parent?.tokenCount ?? c.tokenCount,
            contextHash: parent?.contentHash ?? c.contentHash,
          };
        });
      });

      timings.totalMs = Math.round(performance.now() - started);
      span.setAttributes({
        "atlas.retrieval.results": result.length,
        "atlas.retrieval.document_ids": [...new Set(result.map((c) => c.documentId))].join(","),
      });
      return { chunks: result, modelKey: embedder.modelKey, embeddingTokens, timings };
    },
  );
}
