import { describe, expect, it } from "vitest";
import pg from "pg";
import { createIndexSql } from "@/lib/ingestion/embedding-models";
import { vectorCast } from "@/lib/retrieval/sql";
import { ownerQuery } from "./helpers";

describe("pgvector operators", () => {
  it("computes L2 (<->), cosine distance (<=>) and negative inner product (<#>)", async () => {
    const [r] = await ownerQuery<{ l2: number; cos: number; nip: number }>(
      "SELECT '[1,0]'::vector <-> '[0,1]'::vector AS l2, '[1,0]'::vector <=> '[0,1]'::vector AS cos, '[1,2]'::vector <#> '[3,4]'::vector AS nip",
    );
    expect(Number(r!.l2)).toBeCloseTo(Math.SQRT2, 6);
    expect(Number(r!.cos)).toBeCloseTo(1, 6); // orthogonal → cosine distance 1 (similarity 0)
    expect(Number(r!.nip)).toBeCloseTo(-11, 6); // <#> returns the NEGATIVE inner product
  });

  it("converts cosine distance to similarity with 1 - distance", async () => {
    const [r] = await ownerQuery<{ sim: number }>("SELECT 1 - ('[1,1]'::vector <=> '[2,2]'::vector) AS sim");
    expect(Number(r!.sim)).toBeCloseTo(1, 6); // same direction, different length
  });

  it("uses the partial HNSW index when the query repeats the cast and the model predicate", async () => {
    const vec = `[${Array.from({ length: 384 }, (_, i) => (i === 3 ? 1 : 0)).join(",")}]`;
    const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      // The seed corpus is tiny: the planner would rightly prefer a btree +
      // sort. Hide the alternatives (inside a rolled-back transaction) so the
      // plan shows whether the HNSW index is *applicable*.
      await client.query("DROP INDEX embeddings_input_hash_idx");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = async (sql: string) =>
        (await client.query(`EXPLAIN ${sql}`, [vec])).rows.map((x) => x["QUERY PLAN"]).join("\n");
      const withIndex = await plan(
        `SELECT chunk_id FROM embeddings WHERE model_key = 'demo/hash-ngram-v1/384'
         ORDER BY embedding::vector(384) <=> $1::vector(384) LIMIT 5`,
      );
      // Without the model predicate the partial index is not applicable.
      const withoutPredicate = await plan(
        `SELECT chunk_id FROM embeddings ORDER BY embedding::vector(384) <=> $1::vector(384) LIMIT 5`,
      );
      expect(withIndex).toContain("Index Scan using embeddings_hnsw_demo_hash_ngram_v1_384");
      expect(withoutPredicate).not.toContain("embeddings_hnsw_demo_hash_ngram_v1_384");
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });

  it("stores vectors of the model's dimension in a dimension-less column", async () => {
    const rows = await ownerQuery<{ model_key: string; dims: number }>(
      "SELECT model_key, vector_dims(embedding) AS dims FROM embeddings GROUP BY 1, 2",
    );
    expect(rows).toContainEqual({ model_key: "demo/hash-ngram-v1/384", dims: 384 });
  });

  it("switches to halfvec above 2,000 dimensions", () => {
    expect(vectorCast(1536)).toBe("vector(1536)");
    expect(vectorCast(3072)).toBe("halfvec(3072)");
    expect(createIndexSql({ key: "azure/text-embedding-3-large/3072", dimensions: 3072 })).toContain("halfvec_cosine_ops");
    expect(() => vectorCast(5000)).toThrow();
  });
});
