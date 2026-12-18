/**
 * Retrieval metrics with binary relevance, computed at the DOCUMENT level:
 * a hit is a retrieved chunk whose document is one of the expected sources.
 * Ranked lists are de-duplicated (first occurrence wins) so that five chunks
 * of the same document do not inflate precision.
 *
 * Definitions follow the usual IR conventions:
 *   P@k   = |relevant ∩ top-k| / k
 *   R@k   = |relevant ∩ top-k| / |relevant|
 *   MRR   = 1 / rank of the first relevant item (0 if none)
 *   nDCG@k = DCG@k / IDCG@k with gain 1 and discount 1/log2(rank + 1)
 */

function dedupe(ranked: readonly string[]): string[] {
  return [...new Set(ranked)];
}

export function precisionAtK(ranked: readonly string[], relevant: readonly string[], k: number): number {
  const rel = new Set(relevant);
  return (
    dedupe(ranked)
      .slice(0, k)
      .filter((id) => rel.has(id)).length / k
  );
}

export function recallAtK(ranked: readonly string[], relevant: readonly string[], k: number): number {
  if (relevant.length === 0) return 0;
  const rel = new Set(relevant);
  return (
    dedupe(ranked)
      .slice(0, k)
      .filter((id) => rel.has(id)).length / rel.size
  );
}

export function mrr(ranked: readonly string[], relevant: readonly string[]): number {
  const rel = new Set(relevant);
  const index = dedupe(ranked).findIndex((id) => rel.has(id));
  return index === -1 ? 0 : 1 / (index + 1);
}

export function ndcgAtK(ranked: readonly string[], relevant: readonly string[], k: number): number {
  const rel = new Set(relevant);
  const dcg = dedupe(ranked)
    .slice(0, k)
    .reduce((sum, id, i) => sum + (rel.has(id) ? 1 / Math.log2(i + 2) : 0), 0);
  let idcg = 0;
  for (let i = 0; i < Math.min(rel.size, k); i++) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

export interface RetrievalMetrics {
  k: number;
  precisionAtK: number;
  recallAtK: number;
  mrr: number;
  ndcgAtK: number;
}

/** Null when the question has no expected sources (e.g. unanswerable). */
export function retrievalMetrics(ranked: readonly string[], relevant: readonly string[], k: number): RetrievalMetrics | null {
  if (relevant.length === 0) return null;
  return {
    k,
    precisionAtK: precisionAtK(ranked, relevant, k),
    recallAtK: recallAtK(ranked, relevant, k),
    mrr: mrr(ranked, relevant),
    ndcgAtK: ndcgAtK(ranked, relevant, k),
  };
}

export function averageMetrics(
  list: readonly (RetrievalMetrics | null)[],
): (Omit<RetrievalMetrics, "k"> & { count: number }) | null {
  const xs = list.filter((m): m is RetrievalMetrics => m !== null);
  if (xs.length === 0) return null;
  const avg = (f: (m: RetrievalMetrics) => number) => xs.reduce((s, m) => s + f(m), 0) / xs.length;
  return {
    count: xs.length,
    precisionAtK: avg((m) => m.precisionAtK),
    recallAtK: avg((m) => m.recallAtK),
    mrr: avg((m) => m.mrr),
    ndcgAtK: avg((m) => m.ndcgAtK),
  };
}
