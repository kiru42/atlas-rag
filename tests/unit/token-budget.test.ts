import { describe, expect, it } from "vitest";
import { computeContextBudget, selectContext, type ContextCandidate } from "@/lib/retrieval/token-budget";

const cand = (id: string, documentId: string, tokenCount: number, extra: Partial<ContextCandidate> = {}): ContextCandidate => ({
  id,
  documentId,
  content: `content of ${id}`,
  contentHash: `hash-${id}`,
  tokenCount,
  score: 1,
  parentId: null,
  ...extra,
});

describe("computeContextBudget", () => {
  it("reserves output, prompt, history, question and a safety margin", () => {
    expect(
      computeContextBudget({
        contextWindow: 128_000,
        maxOutputTokens: 1_000,
        systemTokens: 500,
        historyTokens: 1_500,
        questionTokens: 50,
        safetyMarginTokens: 950,
        maxContextTokens: 200_000,
      }),
    ).toBe(124_000);
  });

  it("is capped by the configured context ceiling (cost/latency control)", () => {
    expect(
      computeContextBudget({
        contextWindow: 128_000,
        maxOutputTokens: 1_000,
        systemTokens: 500,
        historyTokens: 0,
        questionTokens: 50,
        safetyMarginTokens: 0,
        maxContextTokens: 6_000,
      }),
    ).toBe(6_000);
  });

  it("never goes negative", () => {
    expect(
      computeContextBudget({
        contextWindow: 1_000,
        maxOutputTokens: 900,
        systemTokens: 500,
        historyTokens: 0,
        questionTokens: 10,
        safetyMarginTokens: 0,
        maxContextTokens: 10_000,
      }),
    ).toBe(0);
  });
});

describe("selectContext", () => {
  it("keeps ranking order and stops adding when the budget is exhausted", () => {
    const r = selectContext([cand("a", "d1", 400), cand("b", "d2", 400), cand("c", "d3", 400)], {
      maxTokens: 900,
      maxChunks: 10,
      maxPerDocument: 5,
      perChunkOverheadTokens: 0,
    });
    expect(r.selected.map((s) => s.id)).toEqual(["a", "b"]);
    expect(r.dropped).toContainEqual({ id: "c", reason: "over_budget" });
    expect(r.usedTokens).toBe(800);
  });

  it("skips a chunk that does not fit but keeps a smaller one further down", () => {
    const r = selectContext([cand("a", "d1", 500), cand("big", "d2", 600), cand("small", "d3", 100)], {
      maxTokens: 700,
      maxChunks: 10,
      maxPerDocument: 5,
      perChunkOverheadTokens: 0,
    });
    expect(r.selected.map((s) => s.id)).toEqual(["a", "small"]);
  });

  it("counts per-chunk formatting overhead", () => {
    const r = selectContext([cand("a", "d1", 100), cand("b", "d2", 100)], {
      maxTokens: 230,
      maxChunks: 10,
      maxPerDocument: 5,
      perChunkOverheadTokens: 20,
    });
    // 100 + 20 overhead = 120 per chunk; two chunks (240) exceed 230.
    expect(r.selected.map((s) => s.id)).toEqual(["a"]);
    expect(r.usedTokens).toBe(120);
  });

  it("removes exact duplicates (same content hash)", () => {
    const r = selectContext([cand("a", "d1", 10), cand("a-copy", "d2", 10, { contentHash: "hash-a" })], {
      maxTokens: 1000,
      maxChunks: 10,
      maxPerDocument: 5,
      perChunkOverheadTokens: 0,
    });
    expect(r.selected.map((s) => s.id)).toEqual(["a"]);
    expect(r.dropped).toContainEqual({ id: "a-copy", reason: "duplicate" });
  });

  it("collapses children of the same parent (parent-document retrieval)", () => {
    const r = selectContext(
      [
        cand("c1", "d1", 10, { parentId: "p1" }),
        cand("c2", "d1", 10, { parentId: "p1" }),
        cand("c3", "d1", 10, { parentId: "p2" }),
      ],
      { maxTokens: 1000, maxChunks: 10, maxPerDocument: 5, perChunkOverheadTokens: 0 },
    );
    expect(r.selected.map((s) => s.id)).toEqual(["c1", "c3"]);
    expect(r.dropped).toContainEqual({ id: "c2", reason: "duplicate" });
  });

  it("limits chunks per document to keep source diversity", () => {
    const r = selectContext([cand("a", "d1", 10), cand("b", "d1", 10), cand("c", "d1", 10), cand("d", "d2", 10)], {
      maxTokens: 1000,
      maxChunks: 10,
      maxPerDocument: 2,
      perChunkOverheadTokens: 0,
    });
    expect(r.selected.map((s) => s.id)).toEqual(["a", "b", "d"]);
    expect(r.dropped).toContainEqual({ id: "c", reason: "per_document_limit" });
  });

  it("limits the total number of chunks", () => {
    const r = selectContext([cand("a", "d1", 1), cand("b", "d2", 1), cand("c", "d3", 1)], {
      maxTokens: 1000,
      maxChunks: 2,
      maxPerDocument: 5,
      perChunkOverheadTokens: 0,
    });
    expect(r.selected).toHaveLength(2);
    expect(r.dropped).toContainEqual({ id: "c", reason: "max_chunks" });
  });
});
