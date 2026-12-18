import { describe, expect, it } from "vitest";
import { reciprocalRankFusion } from "@/lib/retrieval/rrf";

describe("reciprocal rank fusion", () => {
  it("scores items by sum of 1/(k + rank)", () => {
    const fused = reciprocalRankFusion(
      {
        vector: [
          { id: "a", score: 0.9 },
          { id: "b", score: 0.8 },
        ],
        keyword: [
          { id: "b", score: 3.1 },
          { id: "c", score: 1.2 },
        ],
      },
      { k: 60 },
    );
    const byId = Object.fromEntries(fused.map((f) => [f.id, f]));
    expect(byId.b!.rrfScore).toBeCloseTo(1 / 62 + 1 / 61, 10);
    expect(byId.a!.rrfScore).toBeCloseTo(1 / 61, 10);
    expect(byId.c!.rrfScore).toBeCloseTo(1 / 62, 10);
    expect(fused[0]!.id).toBe("b");
  });

  it("keeps per-list ranks and raw scores for explainability", () => {
    const fused = reciprocalRankFusion({ vector: [{ id: "a", score: 0.5 }], keyword: [] });
    expect(fused[0]).toMatchObject({ id: "a", ranks: { vector: 1, keyword: null }, scores: { vector: 0.5, keyword: null } });
  });

  it("ignores raw score scales (only ranks matter)", () => {
    const small = reciprocalRankFusion({
      v: [
        { id: "x", score: 0.0001 },
        { id: "y", score: 0.00005 },
      ],
    });
    const big = reciprocalRankFusion({
      v: [
        { id: "x", score: 9999 },
        { id: "y", score: 1 },
      ],
    });
    expect(small.map((f) => f.rrfScore)).toEqual(big.map((f) => f.rrfScore));
  });

  it("supports per-list weights", () => {
    const fused = reciprocalRankFusion(
      { vector: [{ id: "a", score: 1 }], keyword: [{ id: "b", score: 1 }] },
      { k: 60, weights: { keyword: 2 } },
    );
    expect(fused[0]!.id).toBe("b");
    expect(fused[0]!.rrfScore).toBeCloseTo(2 / 61, 10);
  });

  it("breaks ties deterministically (best single rank, then id)", () => {
    const fused = reciprocalRankFusion({ l1: [{ id: "z", score: 1 }], l2: [{ id: "m", score: 1 }] });
    expect(fused.map((f) => f.id)).toEqual(["m", "z"]);
  });

  it("deduplicates repeated ids inside one list using the first (best) rank", () => {
    const fused = reciprocalRankFusion({
      v: [
        { id: "a", score: 1 },
        { id: "a", score: 0.5 },
        { id: "b", score: 0.4 },
      ],
    });
    expect(fused.find((f) => f.id === "a")!.rrfScore).toBeCloseTo(1 / 61, 10);
    expect(fused.find((f) => f.id === "b")!.ranks.v).toBe(2);
  });

  it("applies the limit after fusion", () => {
    const fused = reciprocalRankFusion(
      {
        v: [
          { id: "a", score: 1 },
          { id: "b", score: 1 },
          { id: "c", score: 1 },
        ],
      },
      { limit: 2 },
    );
    expect(fused).toHaveLength(2);
  });

  it("rejects a non-positive k", () => {
    expect(() => reciprocalRankFusion({ v: [] }, { k: 0 })).toThrow();
  });
});
