/**
 * Reciprocal Rank Fusion (Cormack, Clarke & Büttcher, SIGIR 2009).
 *
 *   rrf(d) = Σ_lists  weight_list / (k + rank_list(d))
 *
 * RRF only looks at *ranks*, so a cosine similarity (0..1) and a ts_rank_cd
 * score (unbounded) can be fused without any score normalization. k dampens
 * the advantage of top ranks; 60 is the value used in the original paper and
 * our default (docs/adr/0005-hybrid-search-rrf.md).
 */
export interface RankedItem {
  id: string;
  score: number;
}

export interface FusedItem {
  id: string;
  rrfScore: number;
  /** 1-based rank per list, null when the list did not return the item. */
  ranks: Record<string, number | null>;
  scores: Record<string, number | null>;
}

export interface RrfOptions {
  k?: number;
  weights?: Record<string, number>;
  limit?: number;
}

export function reciprocalRankFusion(lists: Record<string, RankedItem[]>, options: RrfOptions = {}): FusedItem[] {
  const k = options.k ?? 60;
  if (!(k > 0)) throw new Error("RRF k must be > 0");
  const names = Object.keys(lists);
  const fused = new Map<string, FusedItem>();

  for (const name of names) {
    const weight = options.weights?.[name] ?? 1;
    let rank = 0;
    const seen = new Set<string>();
    for (const item of lists[name]!) {
      if (seen.has(item.id)) continue; // keep the first (best) occurrence
      seen.add(item.id);
      rank += 1;
      let entry = fused.get(item.id);
      if (!entry) {
        entry = {
          id: item.id,
          rrfScore: 0,
          ranks: Object.fromEntries(names.map((n) => [n, null])),
          scores: Object.fromEntries(names.map((n) => [n, null])),
        };
        fused.set(item.id, entry);
      }
      entry.rrfScore += weight / (k + rank);
      entry.ranks[name] = rank;
      entry.scores[name] = item.score;
    }
  }

  const bestRank = (f: FusedItem) => Math.min(...Object.values(f.ranks).map((r) => r ?? Infinity));
  const sorted = [...fused.values()].sort(
    (a, b) => b.rrfScore - a.rrfScore || bestRank(a) - bestRank(b) || a.id.localeCompare(b.id),
  );
  return options.limit === undefined ? sorted : sorted.slice(0, options.limit);
}
