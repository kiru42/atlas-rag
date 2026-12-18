/**
 * Optional reranking stage.
 *
 * A cross-encoder reranker scores (question, chunk) pairs jointly and is
 * usually more precise than bi-encoder similarity, at the cost of one more
 * model call per question. Atlas ships the interface and a pass-through
 * implementation; a Foundry-hosted reranker can be plugged in as an optional
 * extension (docs/STATUS.md). Add it only once evaluation shows a ranking
 * problem that RRF does not solve.
 */
export interface RerankCandidate {
  id: string;
  content: string;
}

export interface Reranker {
  readonly name: string;
  rerank<T extends RerankCandidate>(
    query: string,
    candidates: T[],
    topN: number,
  ): Promise<(T & { rerankScore: number | null })[]>;
}

export class PassThroughReranker implements Reranker {
  readonly name = "none";
  async rerank<T extends RerankCandidate>(_query: string, candidates: T[], topN: number) {
    return candidates.slice(0, topN).map((c) => ({ ...c, rerankScore: null }));
  }
}
