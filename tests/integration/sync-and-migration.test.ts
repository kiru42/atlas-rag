/**
 * Connector synchronization (filesystem connector on a temporary folder) and
 * embedding-model migration with a controlled cutover.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { activateModel, coverage, enqueueReembedding, registerModel } from "@/lib/ingestion/embedding-migration";
import { insertJob } from "@/lib/queue/jobs";
import { retrieve } from "@/lib/retrieval/retrieve";
import { createRunner } from "@/worker/handlers";
import { drainJobs } from "@/worker/drain";
import { ownerQuery, principal } from "./helpers";

const root = path.resolve("seed/documents");
let tmpName = "";
let dataSourceId = "";
let orgId = "";

async function sync() {
  await withTenant("worker", workerContext(orgId), (tx) =>
    insertJob(tx, {
      organizationId: orgId,
      type: "sync_source",
      dataSourceId,
      idempotencyKey: `test-sync:${Date.now()}:${Math.random()}`,
    }),
  );
  return drainJobs(createRunner());
}

beforeAll(async () => {
  const bob = await principal("bob@contoso.example");
  orgId = bob.organizationId;
  const dir = await mkdtemp(path.join(root, "tmp-sync-"));
  tmpName = path.basename(dir);
  const [ds] = await ownerQuery<{ id: string }>(
    `INSERT INTO data_sources (organization_id, kind, name, scope, default_principals) VALUES ($1, 'filesystem', $2, $3, '{org:all}') RETURNING id`,
    [orgId, `test ${tmpName}`, JSON.stringify({ root: tmpName })],
  );
  dataSourceId = ds!.id;
});

afterAll(async () => {
  await rm(path.join(root, tmpName), { recursive: true, force: true });
  await ownerQuery("DELETE FROM data_sources WHERE id = $1", [dataSourceId]);
});

describe("connector synchronization", () => {
  it("ingests new files with their source ACL, then only processes changes", async () => {
    await mkdir(path.join(root, tmpName, "hr"), { recursive: true });
    await writeFile(
      path.join(root, tmpName, "hr", "bonus.md"),
      "---\ntitle: Bonus scheme\nacl: [group:hr]\n---\n# Bonus scheme\n\nThe BONUS-2027 scheme pays up to 8% of base salary.\n",
    );
    await writeFile(
      path.join(root, tmpName, "faq.md"),
      "---\ntitle: Office FAQ\nacl: [org:all]\n---\n# Office FAQ\n\nThe office opens at 8:00 with badge FAQ-1100.\n",
    );
    const first = await sync();
    expect(first.filter((o) => o.status === "completed")).toHaveLength(3); // 1 sync + 2 ingests

    const second = await sync();
    expect(second).toHaveLength(1); // nothing changed: only the sync job ran
    const [cursor] = await ownerQuery<{ stats: { seen: number } }>(
      "SELECT stats FROM synchronization_cursors WHERE data_source_id = $1",
      [dataSourceId],
    );
    expect(cursor!.stats.seen).toBe(0);

    const hana = await principal("hana@contoso.example");
    const bob = await principal("bob@contoso.example");
    expect((await retrieve(hana, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBeGreaterThan(0);
    expect((await retrieve(bob, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBe(0);
  });

  it("propagates an ACL change from the source (revocation and grant)", async () => {
    await writeFile(
      path.join(root, tmpName, "hr", "bonus.md"),
      "---\ntitle: Bonus scheme\nacl: [group:engineering]\n---\n# Bonus scheme\n\nThe BONUS-2027 scheme pays up to 8% of base salary.\n",
    );
    await sync();
    const hana = await principal("hana@contoso.example");
    const bob = await principal("bob@contoso.example");
    expect((await retrieve(hana, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBe(0);
    expect((await retrieve(bob, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBeGreaterThan(0);
  });

  it("propagates deletions from the source", async () => {
    await rm(path.join(root, tmpName, "faq.md"));
    await sync();
    const [doc] = await ownerQuery<{ status: string }>(
      "SELECT status FROM documents WHERE data_source_id = $1 AND source_item_id = 'faq.md'",
      [dataSourceId],
    );
    expect(doc!.status).toBe("deleted");
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "FAQ-1100 office", { strategy: "keyword", topK: 20 });
    expect(r.chunks.some((c) => c.content.includes("FAQ-1100"))).toBe(false);
  });
});

describe("embedding model migration (versioned embeddings, controlled cutover)", () => {
  const NEW = "demo/hash-ngram-v2/256";

  it("dual-indexes, backfills, then switches queries atomically", async () => {
    await registerModel(process.env.MIGRATION_DATABASE_URL!, {
      key: NEW,
      provider: "demo",
      deployment: "hash-ngram-v2",
      dimensions: 256,
    });
    const [idx] = await ownerQuery("SELECT indexname FROM pg_indexes WHERE indexname = 'embeddings_hnsw_demo_hash_ngram_v2_256'");
    expect(idx).toBeDefined();

    expect((await coverage(orgId, NEW)).ratio).toBe(0);
    // Queries still use the active (v1) model while v2 is building.
    const bob = await principal("bob@contoso.example");
    expect((await retrieve(bob, "deployment runbook", { strategy: "vector" })).modelKey).toBe("demo/hash-ngram-v1/384");

    expect(await enqueueReembedding(orgId, NEW)).toBeGreaterThan(0);
    await drainJobs(createRunner());
    expect((await coverage(orgId, NEW)).ratio).toBe(1);

    await activateModel(process.env.MIGRATION_DATABASE_URL!, NEW);
    const after = await retrieve(bob, "How do I fix ERR-DEPLOY-4012?", { strategy: "vector", topK: 5 });
    expect(after.modelKey).toBe(NEW);
    expect(after.chunks.length).toBeGreaterThan(0);
  });

  it("dual-writes new content for every non-retired model", async () => {
    const [m] = await ownerQuery<{ n: string }>(
      "SELECT count(DISTINCT model_key) AS n FROM embeddings WHERE model_key IN ('demo/hash-ngram-v1/384', $1)",
      [NEW],
    );
    expect(Number(m!.n)).toBe(2);
    // restore the original active model for the other test files
    await activateModel(process.env.MIGRATION_DATABASE_URL!, "demo/hash-ngram-v1/384");
    await ownerQuery("UPDATE embedding_models SET status = 'retired' WHERE key = $1", [NEW]);
  });
});
