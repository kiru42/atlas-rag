import { describe, expect, it } from "vitest";
import { averageMetrics, mrr, ndcgAtK, precisionAtK, recallAtK, retrievalMetrics } from "@/lib/eval/metrics";

// Ranked document ids returned by retrieval, relevance = expected source ids.
const ranked = ["a", "x", "b", "y", "z"];
const relevant = ["a", "b", "c"];

describe("retrieval metrics", () => {
  it("precision@k counts relevant items in the first k", () => {
    expect(precisionAtK(ranked, relevant, 1)).toBe(1);
    expect(precisionAtK(ranked, relevant, 3)).toBeCloseTo(2 / 3);
    expect(precisionAtK(ranked, relevant, 5)).toBeCloseTo(2 / 5);
  });

  it("precision@k divides by k even when fewer results are returned", () => {
    expect(precisionAtK(["a"], relevant, 5)).toBeCloseTo(1 / 5);
  });

  it("recall@k divides by the number of relevant items", () => {
    expect(recallAtK(ranked, relevant, 1)).toBeCloseTo(1 / 3);
    expect(recallAtK(ranked, relevant, 5)).toBeCloseTo(2 / 3);
  });

  it("MRR is the reciprocal rank of the first relevant item", () => {
    expect(mrr(ranked, relevant)).toBe(1);
    expect(mrr(["x", "y", "b"], relevant)).toBeCloseTo(1 / 3);
    expect(mrr(["x", "y"], relevant)).toBe(0);
  });

  it("nDCG@k uses binary gains and log2 discounts, normalized by the ideal ranking", () => {
    // DCG = 1/log2(2) + 1/log2(4) = 1 + 0.5 ; IDCG(3 relevant, k=5) = 1 + 1/log2(3) + 1/log2(4)
    const expected = (1 + 0.5) / (1 + 1 / Math.log2(3) + 0.5);
    expect(ndcgAtK(ranked, relevant, 5)).toBeCloseTo(expected, 10);
    expect(ndcgAtK(["a", "b", "c"], relevant, 3)).toBeCloseTo(1, 10);
  });

  it("counts a duplicated relevant document only once", () => {
    expect(precisionAtK(["a", "a", "x"], relevant, 3)).toBeCloseTo(1 / 3);
    expect(ndcgAtK(["a", "a"], ["a"], 2)).toBeCloseTo(1, 10);
  });

  it("returns null metrics for questions without relevant sources (unanswerable)", () => {
    expect(retrievalMetrics(ranked, [], 5)).toBeNull();
  });

  it("averages only the questions that have metrics", () => {
    const m1 = retrievalMetrics(["a"], ["a"], 1)!;
    const m2 = retrievalMetrics(["x"], ["a"], 1)!;
    const avg = averageMetrics([m1, m2, null]);
    expect(avg).toMatchObject({ count: 2, precisionAtK: 0.5, recallAtK: 0.5, mrr: 0.5 });
  });
});
