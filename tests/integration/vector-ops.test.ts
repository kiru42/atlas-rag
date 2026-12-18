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
      // The seed corpus is tiny: the planner would rightly prefer a btree (or
      // the primary key) + sort. Hide the alternatives (inside a rolled-back transaction) so the
      // plan shows whether the HNSW index is *applicable*.
      await client.query("DROP INDEX embeddings_input_hash_idx");
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      await client.query("SET LOCAL enable_sort = off");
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

  it("returns k rows for a selective filter only with iterative HNSW scans (pgvector 0.8.x: off by default)", async () => {
    // A query vector close to the English corpus, a filter that keeps only the
    // French minority, and a small candidate list: a plain HNSW scan returns
    // ef_search candidates, the filter discards most of them, and the query
    // silently returns fewer than k rows. Iterative scans keep walking the graph.
    const { hashEmbed } = await import("@/lib/ai/demo/hash-embedder");
    const vec = `[${hashEmbed("deployment runbook rollback error release pipeline", 384).join(",")}]`;
    const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("DROP INDEX embeddings_input_hash_idx");
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      await client.query("SET LOCAL enable_sort = off");
      await client.query("SET LOCAL hnsw.ef_search = 10");
      const [{ eligible }] = (
        await client.query<{ eligible: number }>(
          `SELECT count(*)::int AS eligible FROM embeddings e JOIN document_chunks c ON c.id = e.chunk_id
           WHERE e.model_key = 'demo/hash-ngram-v1/384' AND c.language = 'fr'`,
        )
      ).rows as [{ eligible: number }];
      expect(eligible).toBeGreaterThanOrEqual(10);
      const filtered = `
        SELECT e.chunk_id FROM embeddings e JOIN document_chunks c ON c.id = e.chunk_id
        WHERE e.model_key = 'demo/hash-ngram-v1/384' AND c.language = 'fr'
        ORDER BY e.embedding::vector(384) <=> $1::vector(384) LIMIT 10`;
      const plan = (await client.query(`EXPLAIN ${filtered}`, [vec])).rows.map((x) => x["QUERY PLAN"]).join("\n");
      expect(plan).toContain("embeddings_hnsw_demo_hash_ngram_v1_384");

      await client.query("SET LOCAL hnsw.iterative_scan = off"); // pgvector 0.8.x default
      const plain = (await client.query(filtered, [vec])).rows.length;
      await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order"); // what vectorSearch() sets
      const iterative = (await client.query(filtered, [vec])).rows.length;

      expect(plain).toBeLessThan(10);
      expect(iterative).toBe(10);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });

  it("vectorSearch() sets the iterative scan explicitly (does not rely on the server default)", async () => {
    const { vectorSearch } = await import("@/lib/retrieval/sql");
    const seen: string[] = [];
    const fakeTx = {
      client: {
        query: async (sql: string) => {
          seen.push(sql.trim());
          return { rows: [] };
        },
      },
    } as unknown as Parameters<typeof vectorSearch>[0];
    await vectorSearch(fakeTx, {
      embedding: [1, 0],
      modelKey: "m",
      dimensions: 2,
      k: 5,
      organizationId: "00000000-0000-4000-8000-000000000000",
      principals: ["org:x"],
    });
    expect(seen).toContain("SET LOCAL hnsw.iterative_scan = relaxed_order");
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
